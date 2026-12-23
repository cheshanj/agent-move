import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import readline from 'node:readline';
import { pipeline } from 'node:stream/promises';

export interface Entry {
  rel: string; // '/'-separated, relative to root
  abs: string;
}

export interface WalkResult {
  files: Entry[];
  skipped: string[];
  symlinks: string[];
  /** Folders that could not be read (permission denied, locked). */
  errors: { rel: string; message: string }[];
}

export async function exists(p: string): Promise<boolean> {
  try {
    await fsp.lstat(p);
    return true;
  } catch {
    return false;
  }
}

/**
 * Run `fn` over `items`, at most `limit` at a time, keeping the results in order. On the first
 * failure no new items start, and it rejects only once the running ones have settled, so the
 * caller can clean up without anything still writing.
 */
export async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T, i: number) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  let failed = false;
  let error: unknown;
  const worker = async () => {
    while (!failed && next < items.length) {
      const i = next++;
      try {
        out[i] = await fn(items[i]!, i);
      } catch (e) {
        if (!failed) error = e;
        failed = true;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  if (failed) throw error;
  return out;
}

/** List regular files under root. `skip(rel, isDir)` prunes files and whole folders. */
export async function walk(root: string, skip: (rel: string, isDir: boolean) => boolean): Promise<WalkResult> {
  const out: WalkResult = { files: [], skipped: [], symlinks: [], errors: [] };
  async function rec(dirAbs: string, dirRel: string): Promise<void> {
    let entries: fs.Dirent[];
    try {
      entries = await fsp.readdir(dirAbs, { withFileTypes: true });
    } catch (e) {
      out.errors.push({ rel: dirRel || '.', message: (e as NodeJS.ErrnoException).code ?? (e as Error).message });
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const e of entries) {
      const rel = dirRel ? `${dirRel}/${e.name}` : e.name;
      const abs = path.join(dirAbs, e.name);
      if (e.isSymbolicLink()) {
        out.symlinks.push(rel);
        continue;
      }
      const isDir = e.isDirectory();
      if (skip(rel, isDir)) {
        out.skipped.push(rel + (isDir ? '/' : ''));
        continue;
      }
      if (isDir) await rec(abs, rel);
      else if (e.isFile()) out.files.push({ rel, abs });
    }
  }
  await rec(root, '');
  return out;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const BUSY = new Set(['EBUSY', 'EPERM', 'EACCES', 'ENOTEMPTY']);

/**
 * Run a file operation, retrying a few times (about 3 s in all) when Windows reports the file as
 * busy or locked. Antivirus, the search indexer and apps that just closed often hold a file for a
 * moment. On other systems these errors are not temporary, so it runs once.
 */
export async function retryBusy<T>(fn: () => Promise<T>, tries = process.platform === 'win32' ? 6 : 1): Promise<T> {
  for (let i = 0; ; i++) {
    try {
      return await fn();
    } catch (e) {
      if (i >= tries - 1 || !BUSY.has((e as NodeJS.ErrnoException).code ?? '')) throw e;
      await sleep(100 * 2 ** i);
    }
  }
}

/**
 * Make a read-only file writable so it can be replaced. Git keeps its object files read-only, and
 * Windows refuses to overwrite or rename over them (EPERM). Returns whether it changed anything.
 */
export async function clearReadOnly(p: string): Promise<boolean> {
  try {
    const st = await fsp.lstat(p);
    if (!st.isFile() || st.mode & 0o200) return false;
    await fsp.chmod(p, st.mode | 0o200);
    return true;
  } catch {
    return false;
  }
}

/** Retry once after clearing read-only on `dest` when the first try was refused. */
async function overReadOnly<T>(dest: string, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if ((code === 'EPERM' || code === 'EACCES') && (await clearReadOnly(dest))) return fn();
    throw e;
  }
}

/** Copy a file, replacing a read-only file at dest and riding out a briefly locked one. */
export async function copyFile(src: string, dest: string): Promise<void> {
  await fsp.mkdir(path.dirname(dest), { recursive: true });
  // Where the drive supports it (APFS, Btrfs, ReFS) this is an instant clone; elsewhere a normal copy.
  await retryBusy(() => overReadOnly(dest, () => fsp.copyFile(src, dest, fs.constants.COPYFILE_FICLONE)));
}

/** Rename a file into place, replacing a read-only file at dest and riding out a briefly locked one. */
export async function renameOver(src: string, dest: string): Promise<void> {
  await retryBusy(() => overReadOnly(dest, () => fsp.rename(src, dest)));
}

/**
 * Copy a file or folder tree, keeping links as links. Unlike fs.cp with verbatimSymlinks, a link
 * to a folder is recreated as a junction on Windows: creating a symbolic link there needs admin
 * rights or Developer Mode, so fs.cp fails with EPERM on a normal account (e.g. when backing up a
 * ~/.claude whose skills are junctions). A file link that can't be recreated is copied as a file.
 * `onFile` is told the size of each file before it is copied, and may throw to stop.
 */
export async function copyTree(src: string, dest: string, onFile?: (bytes: number, src: string) => void): Promise<void> {
  const st = await fsp.lstat(src);
  if (st.isSymbolicLink()) {
    const target = await fsp.readlink(src);
    const isDir = await fsp
      .stat(src)
      .then((s) => s.isDirectory())
      .catch(() => false);
    await fsp.mkdir(path.dirname(dest), { recursive: true });
    if (process.platform === 'win32' && isDir) {
      await fsp.symlink(path.resolve(path.dirname(src), target), dest, 'junction');
      return;
    }
    try {
      await fsp.symlink(target, dest, isDir ? 'dir' : 'file');
    } catch (e) {
      if (isDir || (e as NodeJS.ErrnoException).code !== 'EPERM') throw e;
      await fsp.copyFile(src, dest); // follows the link: the content survives, the link does not
    }
    return;
  }
  if (st.isDirectory()) {
    await fsp.mkdir(dest, { recursive: true });
    // Files a few at a time, folders one by one, so the number of open files stays small.
    const entries = await fsp.readdir(src, { withFileTypes: true });
    const copy = (e: fs.Dirent) => copyTree(path.join(src, e.name), path.join(dest, e.name), onFile);
    await mapLimit(entries.filter((e) => !e.isDirectory()), 8, copy);
    for (const e of entries) if (e.isDirectory()) await copy(e);
    return;
  }
  if (st.isFile()) {
    onFile?.(st.size, src);
    await copyFile(src, dest);
  }
}

/** Write a file, replacing a read-only one. With `mode`, the file ends up with exactly those permissions. */
export async function writeFile(dest: string, data: string | Buffer, mode?: number): Promise<void> {
  await fsp.mkdir(path.dirname(dest), { recursive: true });
  await retryBusy(() => overReadOnly(dest, () => fsp.writeFile(dest, data, mode === undefined ? {} : { mode })));
  if (mode !== undefined) await setMode(dest, mode);
}

/** Set permissions, where the system has them (Windows keeps its own access rules). */
export async function setMode(p: string, mode: number): Promise<void> {
  if (process.platform !== 'win32') await fsp.chmod(p, mode & 0o777);
}

/** A file's permission bits. Chats and configs are often readable by their owner only; a rewritten copy must be too. */
export async function modeOf(p: string): Promise<number> {
  return (await fsp.stat(p)).mode & 0o777;
}

/**
 * Copy a JSON Lines file, transforming each parsed line. Unparseable lines are copied as-is.
 * Writes to a temporary file and renames it, and any read or write error (locked file,
 * disk full) rejects the promise so the caller can roll back.
 */
export async function transformJsonl(src: string, dest: string, fn: (v: unknown) => unknown): Promise<void> {
  await fsp.mkdir(path.dirname(dest), { recursive: true });
  const tx = (raw: string): string => {
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    if (!line.trim()) return line;
    try {
      return JSON.stringify(fn(JSON.parse(line)));
    } catch {
      return line;
    }
  };
  const tmp = `${dest}.agent-move-tmp`;
  try {
    await pipeline(
      fs.createReadStream(src, { encoding: 'utf8' }),
      async function* (source: AsyncIterable<string>) {
        let carry: string[] = [];
        for await (const chunk of source) {
          const parts = chunk.split('\n');
          const out: string[] = [];
          for (let i = 0; i < parts.length - 1; i++) {
            carry.push(parts[i]!);
            out.push(tx(carry.join('')) + '\n');
            carry = [];
          }
          carry.push(parts[parts.length - 1]!);
          if (out.length) yield out.join('');
        }
        const last = carry.join('');
        if (last) yield tx(last) + '\n';
      },
      fs.createWriteStream(tmp, { encoding: 'utf8', mode: 0o600 }),
    );
    await setMode(tmp, await modeOf(src));
    await renameOver(tmp, dest);
  } catch (e) {
    await fsp.rm(tmp, { force: true }).catch(() => {});
    throw e;
  }
}

/** Return the first `cwd` field found in the first lines of a JSONL file. */
export async function findCwdInJsonl(file: string, maxLines = 200): Promise<string | null> {
  const input = fs.createReadStream(file, { encoding: 'utf8' });
  const rl = readline.createInterface({ input, crlfDelay: Infinity });
  // On some Node versions a read error reaches only the stream, and unhandled it would end the program.
  input.on('error', () => rl.close());
  let n = 0;
  try {
    for await (const line of rl) {
      if (++n > maxLines) break;
      if (!line.includes('"cwd"')) continue;
      try {
        const v = JSON.parse(line) as Record<string, unknown>;
        const payload = v.payload as Record<string, unknown> | undefined;
        const cwd = v.cwd ?? payload?.cwd;
        if (typeof cwd === 'string' && cwd) return cwd;
      } catch {
        /* ignore */
      }
    }
  } catch {
    /* unreadable: as if it had none */
  } finally {
    rl.close();
    input.destroy();
  }
  return null;
}

export function timestamp(d = new Date()): string {
  return d.toISOString().replace(/[:.]/g, '-').replace('T', '_').slice(0, 19);
}

/** The date here (not in UTC, which is already tomorrow in the evening in the Americas), as 2026-12-31. */
export function localDate(d = new Date()): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

export async function sha256File(file: string): Promise<string> {
  const { createHash } = await import('node:crypto');
  const h = createHash('sha256');
  await new Promise<void>((resolve, reject) => {
    fs.createReadStream(file)
      .on('data', (c) => h.update(c))
      .on('end', () => resolve())
      .on('error', reject);
  });
  return h.digest('hex');
}

/** Total size of regular files under a path (a file or folder). Missing paths are 0. */
export async function sizeOf(p: string): Promise<number> {
  let st: fs.Stats;
  try {
    st = await fsp.lstat(p);
  } catch {
    return 0;
  }
  if (st.isFile()) return st.size;
  if (!st.isDirectory()) return 0;
  let total = 0;
  const entries = await fsp.readdir(p, { withFileTypes: true }).catch(() => [] as fs.Dirent[]);
  for (const n of await mapLimit(entries.filter((e) => !e.isDirectory()), 16, (e) => sizeOf(path.join(p, e.name)))) total += n;
  for (const e of entries) if (e.isDirectory()) total += await sizeOf(path.join(p, e.name));
  return total;
}
