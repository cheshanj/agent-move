/**
 * Writing and reading the bundle's archive (a gzipped tar file), one entry at a time.
 */
import crypto from 'node:crypto';
import fs, { promises as fsp } from 'node:fs';
import path from 'node:path';
import * as tar from 'tar';
import type { Manifest } from './manifest.js';

export interface ArchiveFile {
  /** Path in the bundle. */
  rel: string;
  abs: string;
  size: number;
  mtime: Date;
  mode: number;
}

export type ArchivedFile = { sha256: string } | { error: string };

/** Bundles can hold highly compressible files (empty database pages), so tar's bomb guard is off. */
const NO_RATIO_LIMIT = { maxDecompressionRatio: Infinity };

/**
 * The bytes of a bundle: every file in order, then the manifest, which is made last because it lists
 * the checksums of what was written.
 */
export function bundleStream(
  files: readonly ArchiveFile[],
  o: { signal?: AbortSignal; onBytes: (i: number, n: number) => void; onFile: (i: number, r: ArchivedFile) => void; manifest: () => Manifest },
): AsyncIterable<Uint8Array> {
  async function* entries() {
    for (const [i, f] of files.entries()) {
      o.signal?.throwIfAborted();
      let result: ArchivedFile = { error: 'not read' };
      const body = fileBody(f.abs, f.size, (r) => (result = r), o.signal, (n) => o.onBytes(i, n));
      yield new tar.WriteEntry({ path: f.rel, mode: f.mode || 0o644, size: f.size, mtime: f.mtime }, f.size ? body : new Uint8Array(0));
      o.onFile(i, f.size ? result : { sha256: crypto.createHash('sha256').digest('hex') });
    }
    yield manifestEntry(o.manifest(), new Date());
  }
  return packEntries(entries());
}

export function manifestEntry(manifest: Manifest, mtime: Date): tar.WriteEntry {
  return new tar.WriteEntry({ path: 'manifest.json', mode: 0o644, mtime }, JSON.stringify(manifest, null, 2));
}

/** Entries as a gzipped archive. An entry is asked for only once the one before it is written. */
export function packEntries(entries: AsyncIterable<tar.WriteEntry>): AsyncIterable<Uint8Array> {
  return new tar.Pack({ gzip: true, portable: true }).add(entries).end();
}

/**
 * A file's content as exactly `size` bytes, hashing what is given out. A file that grows meanwhile
 * is cut at `size`; one that shrinks or can't be read is filled up with zeros, so the archive stays
 * valid, and reported as an error.
 */
async function* fileBody(abs: string, size: number, done: (r: ArchivedFile) => void, signal: AbortSignal | undefined, onBytes: (n: number) => void): AsyncGenerator<Uint8Array> {
  const hash = crypto.createHash('sha256');
  let n = 0;
  let error: string | undefined;
  const chunks = fs.createReadStream(abs, { start: 0, end: size - 1, highWaterMark: 1 << 20 })[Symbol.asyncIterator]() as AsyncIterator<Buffer>;
  try {
    for (;;) {
      signal?.throwIfAborted();
      let r: IteratorResult<Buffer>;
      try {
        r = await chunks.next();
      } catch (e) {
        error = (e as NodeJS.ErrnoException).code ?? (e as Error).message;
        break;
      }
      if (r.done) break;
      hash.update(r.value);
      n += r.value.length;
      onBytes(n);
      yield r.value;
    }
  } finally {
    await chunks.return?.();
  }
  if (n < size) {
    error ??= 'file shrank while reading';
    const zeros = Buffer.alloc(Math.min(size - n, 1 << 20));
    while (n < size) {
      signal?.throwIfAborted();
      const c = zeros.subarray(0, Math.min(size - n, zeros.length));
      n += c.length;
      yield c;
    }
  }
  done(error ? { error } : { sha256: hash.digest('hex') });
}

/** A bundle file's bytes, for reading it as an archive; stops with the signal's reason. */
async function* bytesOf(bundle: string, signal?: AbortSignal, onBytes?: (n: number) => void): AsyncGenerator<Uint8Array> {
  for await (const c of fs.createReadStream(bundle)) {
    signal?.throwIfAborted();
    onBytes?.((c as Buffer).length);
    yield c as Buffer;
  }
}

/** Unpack a bundle into an existing folder: plain files and folders only, and only those `keep` accepts. */
export async function extractBundle(bundle: string, dir: string, o: { signal?: AbortSignal; onBytes?: (n: number) => void; keep: (path: string) => boolean }): Promise<void> {
  await tar.extract({
    input: bytesOf(bundle, o.signal, o.onBytes),
    cwd: dir,
    strict: true,
    ...NO_RATIO_LIMIT,
    // No links, devices or other entry types from a crafted bundle.
    filter: (p, e) => (e.type === 'File' || e.type === 'OldFile' || e.type === 'ContiguousFile' || e.type === 'Directory') && o.keep(p),
  });
}

/**
 * Read named (small) entries from a bundle without unpacking it. Stops reading once all are found,
 * unless `all` is set: then it reads to the end, and the last entry of a name counts.
 */
export async function readBundleEntries(bundle: string, names: readonly string[], signal?: AbortSignal, all = false): Promise<Map<string, Buffer>> {
  const out = new Map<string, Buffer>();
  for await (const e of tar.entries(bytesOf(bundle, signal), NO_RATIO_LIMIT)) {
    if (!names.includes(e.path)) continue;
    out.set(e.path, Buffer.from(await e.bytes()));
    if (!all && out.size === names.length) break;
  }
  return out;
}

/** The drive (or the account's quota on it) has no room for what was being written. */
export function isDriveFull(e: unknown): boolean {
  return ['ENOSPC', 'EFBIG', 'EDQUOT'].includes((e as NodeJS.ErrnoException).code ?? '');
}

/** Start the half-written file a bundle is saved to; it gets its real name once complete. */
export async function startPart(part: string): Promise<void> {
  const dir = path.dirname(part);
  try {
    await fsp.mkdir(dir, { recursive: true });
    await fsp.writeFile(part, '', { flag: 'wx', mode: 0o600 });
  } catch (e) {
    throw storageError(e, dir);
  }
}

/** Remove a half-written file after a failure. Never throws: the failure itself is what matters. */
export async function dropPart(part: string): Promise<void> {
  await fsp.rm(part, { force: true, maxRetries: 10, retryDelay: 50 }).catch(() => {});
}

/** A write error in words that say what to do about it. */
export function storageError(e: unknown, dir: string): Error {
  if (isDriveFull(e))
    return new Error(
      `There isn't enough room for the file in ${dir}, so it was not saved. Free up space or save it somewhere else. ` +
        `A USB stick formatted as FAT32 can't hold a file over 4 GB, however empty it is: format it as exFAT, or use another drive.`,
      { cause: e },
    );
  const code = (e as NodeJS.ErrnoException)?.code;
  if (code === 'ENOTDIR' || code === 'EEXIST') return new Error(`${dir} is not a folder. Choose a folder to save in.`, { cause: e });
  if (code === 'EACCES' || code === 'EPERM' || code === 'EROFS') return new Error(`This account can't write to ${dir}. Save it somewhere else.`, { cause: e });
  return e instanceof Error ? e : new Error(String(e));
}
