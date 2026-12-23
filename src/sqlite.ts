/**
 * Codex keeps state in SQLite (state_*.sqlite, WAL mode). A plain file copy while
 * Codex runs can be torn, so we snapshot with `VACUUM INTO` through Node's built-in
 * SQLite (Node 22.13+), and rewrite paths stored in its tables on import.
 */
import fsp from 'node:fs/promises';
import type { PathRewriter } from './rewrite.js';

type SqliteModule = typeof import('node:sqlite');
let cached: Promise<SqliteModule | null> | undefined;

/** node:sqlite if this Node has it, else null. Hides its "experimental" warning. */
export function loadSqlite(): Promise<SqliteModule | null> {
  cached ??= (async () => {
    const original = process.emitWarning;
    process.emitWarning = ((w: string | Error, ...rest: unknown[]) => {
      const msg = typeof w === 'string' ? w : w.message;
      if (/SQLite/i.test(msg)) return;
      return (original as (...a: unknown[]) => void).call(process, w, ...rest);
    }) as typeof process.emitWarning;
    try {
      return (await import('node:sqlite')) as SqliteModule;
    } catch {
      return null;
    } finally {
      // Keep the filter briefly: the warning is emitted on first use too.
      setTimeout(() => (process.emitWarning = original), 0).unref?.();
    }
  })();
  return cached;
}

function quote(s: string): string {
  return `'${s.replace(/'/g, "''")}'`;
}
function ident(s: string): string {
  return `"${s.replace(/"/g, '""')}"`;
}

/** Write a consistent copy of `src` to `dest`. Returns false if it can't (no node:sqlite, not a DB). */
export async function snapshotDb(src: string, dest: string): Promise<boolean> {
  const sqlite = await loadSqlite();
  if (!sqlite) return false;
  await fsp.rm(dest, { force: true });
  let db: InstanceType<SqliteModule['DatabaseSync']> | undefined;
  try {
    db = new sqlite.DatabaseSync(src, { readOnly: true });
    db.exec(`VACUUM INTO ${quote(dest)}`);
  } catch {
    await fsp.rm(dest, { force: true });
    return false;
  } finally {
    db?.close();
  }
  return quickCheck(sqlite, dest);
}

function quickCheck(sqlite: SqliteModule, file: string): boolean {
  const db = new sqlite.DatabaseSync(file, { readOnly: true });
  try {
    const row = db.prepare('PRAGMA quick_check').get() as Record<string, unknown> | undefined;
    return !!row && Object.values(row)[0] === 'ok';
  } catch {
    return false;
  } finally {
    db.close();
  }
}

/** Column names that hold paths in Codex's tables (threads.cwd, rollout_path, projects.path, …). */
const PATH_COLUMN = /(^|_)(cwd|path|root|dir|directory|workspace)(_path)?$/i;

export interface RemapResult {
  ok: boolean;
  updated: number;
  reason?: string;
}

/** Rewrite path values stored in a SQLite file, in place, in one transaction. */
export async function remapDbPaths(file: string, rw: PathRewriter): Promise<RemapResult> {
  const sqlite = await loadSqlite();
  if (!sqlite) return { ok: false, updated: 0, reason: 'this Node.js has no built-in SQLite (needs 22.13 or later)' };
  let db: InstanceType<SqliteModule['DatabaseSync']>;
  try {
    db = new sqlite.DatabaseSync(file);
  } catch (e) {
    return { ok: false, updated: 0, reason: (e as Error).message };
  }
  let updated = 0;
  try {
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
      .all() as { name: string }[];
    db.exec('BEGIN');
    for (const { name } of tables) {
      const cols = (db.prepare(`PRAGMA table_info(${ident(name)})`).all() as { name: string; type: string }[])
        .filter((c) => PATH_COLUMN.test(c.name) && !/INT|REAL|BLOB/i.test(c.type))
        .map((c) => c.name);
      if (!cols.length) continue;
      let rows: Record<string, unknown>[];
      try {
        rows = db.prepare(`SELECT rowid AS __rid, ${cols.map(ident).join(', ')} FROM ${ident(name)}`).all() as Record<string, unknown>[];
      } catch {
        continue; // WITHOUT ROWID table
      }
      for (const c of cols) {
        const update = db.prepare(`UPDATE ${ident(name)} SET ${ident(c)} = ? WHERE rowid = ?`);
        for (const row of rows) {
          const v = row[c];
          if (typeof v !== 'string') continue;
          const r = rw.rewrite(v);
          if (r === v) continue;
          update.run(r, row.__rid as number);
          updated++;
        }
      }
    }
    db.exec('COMMIT');
  } catch (e) {
    try {
      db.exec('ROLLBACK');
    } catch {
      /* not in a transaction */
    }
    db.close();
    return { ok: false, updated: 0, reason: (e as Error).message };
  }
  db.close();
  return quickCheck(sqlite, file) ? { ok: true, updated } : { ok: false, updated, reason: 'integrity check failed after rewrite' };
}

export interface MergeDbResult {
  ok: boolean;
  /** Rows added from the bundle. */
  added: number;
  /** Rows replaced by a newer copy from the bundle. */
  updated: number;
  /** Tables that have no key to match rows by; this computer's rows were kept as they are. */
  skippedTables: string[];
  reason?: string;
}

/** Columns that say when a row last changed. */
const TIME_COLUMN = /^(updated_at|updated_at_ms|updatedat|updated|last_updated_at|last_modified|modified_at|mtime)$/i;
const SKIP_TABLE = /^(sqlite_|_sqlx_migrations$|.*migrations?$)/i;

/**
 * Merge the rows of `incoming` into the database `local`, in one transaction:
 * - rows whose key isn't in `local` are added;
 * - rows in both are replaced by the incoming copy only when its updated-at column is newer;
 * - rows only in `local` are kept; local-only columns keep their values.
 * Tables are matched by their primary key (text or composite) or, for tables keyed by a plain row
 * number, by a unique index. Full-text tables are rebuilt from their content afterwards.
 * On any error nothing changes.
 */
export async function mergeDb(local: string, incoming: string): Promise<MergeDbResult> {
  const sqlite = await loadSqlite();
  const res: MergeDbResult = { ok: false, added: 0, updated: 0, skippedTables: [] };
  if (!sqlite) return { ...res, reason: 'this Node.js has no built-in SQLite (needs 22.13 or later)' };
  let db: InstanceType<SqliteModule['DatabaseSync']>;
  try {
    db = new sqlite.DatabaseSync(local);
  } catch (e) {
    return { ...res, reason: (e as Error).message };
  }
  type Col = { name: string; type: string; pk: number };
  try {
    db.exec('PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = OFF;');
    db.exec(`ATTACH DATABASE ${quote(incoming)} AS inc`);
    const tablesOf = (schema: string) =>
      db.prepare(`SELECT name, sql FROM ${schema}.sqlite_master WHERE type = 'table'`).all() as { name: string; sql: string | null }[];
    const mainTables = tablesOf('main');
    const virtual = mainTables.filter((t) => /^CREATE\s+VIRTUAL\s+TABLE/i.test(t.sql ?? '')).map((t) => t.name);
    const isShadow = (n: string) => virtual.some((v) => n === v || n.startsWith(`${v}_`));
    const incNames = new Set(tablesOf('inc').map((t) => t.name));
    db.exec('BEGIN');
    for (const { name } of mainTables) {
      if (SKIP_TABLE.test(name) || isShadow(name) || !incNames.has(name)) continue;
      const t = ident(name);
      const mcols = db.prepare(`PRAGMA main.table_info(${t})`).all() as Col[];
      const icols = new Set((db.prepare(`PRAGMA inc.table_info(${t})`).all() as Col[]).map((c) => c.name));
      const cols = mcols.filter((c) => icols.has(c.name));
      const pk = mcols.filter((c) => c.pk > 0).sort((a, b) => a.pk - b.pk);
      const rowNumberKey = pk.length === 1 && pk[0]!.type.toUpperCase() === 'INTEGER';
      if (pk.length && !rowNumberKey && pk.every((c) => icols.has(c.name))) {
        const list = cols.map((c) => ident(c.name)).join(', ');
        const match = pk.map((c) => `m.${ident(c.name)} IS i.${ident(c.name)}`).join(' AND ');
        res.added += Number(
          db.prepare(`INSERT OR IGNORE INTO main.${t} (${list}) SELECT ${list} FROM inc.${t} AS i WHERE NOT EXISTS (SELECT 1 FROM main.${t} AS m WHERE ${match})`).run().changes,
        );
        const time = cols.find((c) => TIME_COLUMN.test(c.name));
        const rest = cols.filter((c) => c.pk === 0);
        if (time && rest.length) {
          const set = rest.map((c) => `${ident(c.name)} = i.${ident(c.name)}`).join(', ');
          const where = pk.map((c) => `main.${t}.${ident(c.name)} IS i.${ident(c.name)}`).join(' AND ');
          res.updated += Number(
            db.prepare(`UPDATE OR IGNORE main.${t} SET ${set} FROM inc.${t} AS i WHERE ${where} AND i.${ident(time.name)} > main.${t}.${ident(time.name)}`).run().changes,
          );
        }
        continue;
      }
      // Keyed by a row number (or not at all): the numbers mean nothing across computers, so only
      // a unique index can tell whether a row is already here.
      const unique = (db.prepare(`PRAGMA main.index_list(${t})`).all() as { unique: number; origin: string }[]).some(
        (ix) => ix.unique && ix.origin !== 'pk',
      );
      if (!unique) {
        res.skippedTables.push(name);
        continue;
      }
      const list = cols.filter((c) => !(rowNumberKey && c.pk)).map((c) => ident(c.name)).join(', ');
      res.added += Number(db.prepare(`INSERT OR IGNORE INTO main.${t} (${list}) SELECT ${list} FROM inc.${t}`).run().changes);
    }
    db.exec('COMMIT');
    for (const v of virtual) {
      try {
        db.exec(`INSERT INTO ${ident(v)}(${ident(v)}) VALUES('rebuild')`);
      } catch {
        /* not an FTS table with a content table */
      }
    }
    db.exec('DETACH DATABASE inc');
    try {
      db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    } catch {
      /* not in WAL mode */
    }
  } catch (e) {
    try {
      db.exec('ROLLBACK');
    } catch {
      /* not in a transaction */
    }
    db.close();
    return { ...res, added: 0, updated: 0, reason: (e as Error).message };
  }
  db.close();
  return quickCheck(sqlite, local) ? { ...res, ok: true } : { ...res, reason: 'integrity check failed after merge' };
}
