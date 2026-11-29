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

export async function copyFile(src: string, dest: string): Promise<void> {
  await fsp.mkdir(path.dirname(dest), { recursive: true });
  await fsp.copyFile(src, dest);
}

export async function writeFile(dest: string, data: string): Promise<void> {
  await fsp.mkdir(path.dirname(dest), { recursive: true });
  await fsp.writeFile(dest, data);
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
      fs.createWriteStream(tmp, { encoding: 'utf8' }),
    );
    await fsp.rename(tmp, dest);
  } catch (e) {
    await fsp.rm(tmp, { force: true }).catch(() => {});
    throw e;
  }
}

/** Return the first `cwd` field found in the first lines of a JSONL file. */
export async function findCwdInJsonl(file: string, maxLines = 200): Promise<string | null> {
  const input = fs.createReadStream(file, { encoding: 'utf8' });
  const rl = readline.createInterface({ input, crlfDelay: Infinity });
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
  } finally {
    rl.close();
    input.destroy();
  }
  return null;
}

export function timestamp(d = new Date()): string {
  return d.toISOString().replace(/[:.]/g, '-').replace('T', '_').slice(0, 19);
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
  for (const e of await fsp.readdir(p).catch(() => [] as string[])) total += await sizeOf(path.join(p, e));
  return total;
}
