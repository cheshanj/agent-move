/**
 * Codex keeps state in SQLite (state_*.sqlite, WAL mode). A plain file copy while
 * Codex runs can be torn, so we snapshot with `VACUUM INTO` through Node's built-in
 * SQLite (Node 22.5+), and rewrite paths stored in its tables on import.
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
  if (!sqlite) return { ok: false, updated: 0, reason: 'this Node.js has no built-in SQLite (needs 22.5 or later)' };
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
      for (const row of rows) {
        for (const c of cols) {
          const v = row[c];
          if (typeof v !== 'string') continue;
          const r = rw.rewrite(v);
          if (r === v) continue;
          db.prepare(`UPDATE ${ident(name)} SET ${ident(c)} = ? WHERE rowid = ?`).run(r, row.__rid as number);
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
