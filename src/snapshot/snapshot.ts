/**
 * Snapshots: the same files an export takes, stored in a repository (see repo.ts) so that each
 * snapshot adds only what changed. A snapshot holds exactly what a bundle would, vault included
 * (locked with the repository password), so restoring one goes through the normal import.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import * as tar from 'tar';
import { exportBundle, type BundleSink } from '../export.js';
import { importBundle, UNPACK_OWNER, type BundleSource, type ImportOptions, type ImportResult } from '../import.js';
import type { Locations } from '../locations.js';
import type { Manifest } from '../manifest.js';
import { throttle, type ProgressFn } from '../progress.js';
import { windowsNameProblem } from '../rules.js';
import { currentStyle } from '../rewrite.js';
import { decryptVault, encryptVault, VAULT_FILE } from '../vault.js';
import { VERSION } from '../version.js';
import { Chunker } from './chunker.js';
import { mapLimit } from '../fsutil.js';
import { dropPart, manifestEntry, packEntries, startPart, storageError } from '../archive.js';
import { openRepo, REPO_HEADER, writeAtomic, type LoadedIndex, type PieceLocation, type PieceReader, type Repo } from './repo.js';

export interface SnapshotEntry {
  /** Bundle path, e.g. "claude/config/settings.json". */
  path: string;
  size: number;
  mode: number;
  sha256: string;
  pieces: string[];
  /** Where it was read from and its modified time then, so an unchanged file isn't read again. */
  src?: string;
  srcMtimeMs?: number;
}

export interface SnapshotDoc {
  id: string;
  createdAt: string;
  host: string;
  hostId: string;
  toolVersion: string;
  manifest: Manifest;
  entries: SnapshotEntry[];
  stats: SnapshotStats;
}

export interface SnapshotStats {
  files: number;
  bytes: number;
  /** Files taken from the previous snapshot without reading them. */
  unchangedFiles: number;
  newPieces: number;
  /** Bytes added to the backup folder (after compression and encryption). */
  newBytes: number;
}

export interface SnapshotSummary {
  id: string;
  createdAt: string;
  host: string;
  hostId: string;
  stats: SnapshotStats;
}

// ---------- machine settings ----------

interface LocalConfig {
  hostId?: string;
  repo?: string;
}

function configPath(home: string): string {
  return path.join(home, '.agent-move', 'config.json');
}

async function readConfig(home: string): Promise<LocalConfig> {
  try {
    return JSON.parse(await fsp.readFile(configPath(home), 'utf8')) as LocalConfig;
  } catch {
    return {};
  }
}

async function updateConfig(home: string, patch: LocalConfig): Promise<LocalConfig> {
  const c = { ...(await readConfig(home)), ...patch };
  await writeAtomic(configPath(home), JSON.stringify(c, null, 2));
  return c;
}

/** This computer's id: snapshots record it so each computer's snapshots are kept apart. */
export async function hostId(home: string): Promise<string> {
  const c = await readConfig(home);
  if (c.hostId) return c.hostId;
  return (await updateConfig(home, { hostId: crypto.randomBytes(8).toString('hex') })).hostId!;
}

/** The backup folder remembered on this computer, if any. */
export async function rememberedRepo(home: string): Promise<string | undefined> {
  return (await readConfig(home)).repo;
}

export async function rememberRepo(home: string, dir: string): Promise<void> {
  await updateConfig(home, { repo: path.resolve(dir) });
}

// ---------- reading snapshots ----------

/** Time (UTC, to the millisecond) and a random part: ids sort in the order snapshots were taken. */
const SNAP_ID = /^\d{8}-\d{9}-[0-9a-f]{8}$/;

async function snapshotIds(repo: Repo): Promise<string[]> {
  return (await fsp.readdir(path.join(repo.dir, 'snapshots')).catch(() => [] as string[]))
    .filter((n) => n.endsWith('.snap') && SNAP_ID.test(n.slice(0, -5)))
    .map((n) => n.slice(0, -5))
    .sort();
}

export async function readSnapshot(repo: Repo, id: string): Promise<SnapshotDoc> {
  if (!SNAP_ID.test(id)) throw new Error(`No snapshot "${id}".`);
  let buf: Buffer;
  try {
    buf = await fsp.readFile(path.join(repo.dir, 'snapshots', `${id}.snap`));
  } catch {
    throw new Error(`No snapshot "${id}" in ${repo.dir}.`);
  }
  return repo.openDoc<SnapshotDoc>(`snapshot:${id}`, buf);
}

/** All snapshots, oldest first. Unreadable ones are reported, not fatal. */
export async function loadSnapshots(repo: Repo): Promise<{ docs: SnapshotDoc[]; unreadable: string[] }> {
  const ids = await snapshotIds(repo);
  const read = await mapLimit(ids, 4, (id) => readSnapshot(repo, id).catch(() => null));
  return { docs: read.filter((d): d is SnapshotDoc => !!d), unreadable: ids.filter((_, i) => !read[i]) };
}

/**
 * Summaries already read in this run. Each snapshot holds its whole file list, so reading them all
 * again after every action in the app is slow, and a snapshot file never changes once written.
 */
const summaries = new Map<string, SnapshotSummary>();

export async function listSnapshots(repo: Repo): Promise<SnapshotSummary[]> {
  const out = await mapLimit(await snapshotIds(repo), 4, async (id) => {
    const st = await fsp.stat(path.join(repo.dir, 'snapshots', `${id}.snap`)).catch(() => null);
    const key = `${repo.header.repoId}/${id}/${st?.size}/${st?.mtimeMs}`;
    const known = summaries.get(key);
    if (known) return known;
    const d = await readSnapshot(repo, id).catch(() => null);
    if (!d) return null;
    const s: SnapshotSummary = { id: d.id, createdAt: d.createdAt, host: d.host, hostId: d.hostId, stats: d.stats };
    summaries.set(key, s);
    return s;
  });
  return out.filter((s): s is SnapshotSummary => !!s);
}

/**
 * When the newest snapshot in a backup folder was taken, and how many there are. Needs no
 * password (the time is in the file name). Null when the folder isn't there, e.g. a USB drive
 * that isn't plugged in.
 */
export async function latestSnapshot(dir: string): Promise<{ count: number; lastAt: string | null } | null> {
  try {
    await fsp.access(path.join(dir, REPO_HEADER));
    const ids = (await fsp.readdir(path.join(dir, 'snapshots'))).filter((n) => n.endsWith('.snap') && SNAP_ID.test(n.slice(0, -5))).sort();
    const m = /^(\d{4})(\d\d)(\d\d)-(\d\d)(\d\d)(\d\d)(\d{3})/.exec(ids[ids.length - 1] ?? '');
    return { count: ids.length, lastAt: m ? `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}.${m[7]}Z` : null };
  } catch {
    return null;
  }
}

/** "latest", a full id, or a unique start of one. */
export async function resolveSnapshotId(repo: Repo, ref: string | undefined): Promise<string> {
  const ids = await snapshotIds(repo);
  if (!ids.length) throw new Error('There are no snapshots in this backup folder yet.');
  if (!ref || ref === 'latest') return ids[ids.length - 1]!;
  const hits = ids.filter((i) => i.startsWith(ref));
  if (hits.length === 1) return hits[0]!;
  if (!hits.length) throw new Error(`No snapshot "${ref}". Run "agent-move snapshots" to list them.`);
  throw new Error(`"${ref}" matches ${hits.length} snapshots; give more of the id.`);
}

// ---------- taking a snapshot ----------

const MAX_SEALING = 8;

class SnapshotWriter implements BundleSink {
  readonly entries: SnapshotEntry[] = [];
  readonly stats: SnapshotStats = { files: 0, bytes: 0, unchangedFiles: 0, newPieces: 0, newBytes: 0 };
  private pack: Buffer[] = [];
  private packLen = 0;
  private packList: [string, number, number][] = [];
  private readonly newIndex: Record<string, [string, number, number][]> = {};
  /** Pieces added in this run (also counts as known). */
  private readonly added = new Set<string>();
  private readonly writtenPacks: string[] = [];
  private indexWritten = false;
  /** Pieces being compressed and encrypted, a few at a time so more than one core is used. */
  private readonly sealing = new Set<Promise<void>>();
  /** Pack writes, one after the other. */
  private writing: Promise<void> = Promise.resolve();
  private packsWaiting = 0;
  /** Set when a piece or pack couldn't be stored (backup drive full or gone): the snapshot can't go on. */
  private failure: { error: unknown } | null = null;
  doc: SnapshotDoc | null = null;

  constructor(
    private readonly repo: Repo,
    private readonly index: LoadedIndex,
    private readonly prev: Map<string, SnapshotEntry>,
    private readonly meta: { id: string; host: string; hostId: string },
  ) {}

  private check(): void {
    if (this.failure) throw this.failure.error;
  }

  /** Compress, encrypt and pack a piece in the background; waits only while too many are under way. */
  private async store(id: string, piece: Buffer): Promise<void> {
    this.added.add(id);
    const job: Promise<void> = this.repo
      .sealPiece(id, piece)
      .then((blob) => {
        this.packList.push([id, this.packLen, blob.length]);
        this.pack.push(blob);
        this.packLen += blob.length;
        this.stats.newPieces++;
        this.stats.newBytes += blob.length;
        if (this.packLen >= this.repo.packSize) this.queuePack();
      })
      .catch((error: unknown) => {
        this.failure ??= { error };
      })
      .finally(() => this.sealing.delete(job));
    this.sealing.add(job);
    while (this.sealing.size >= MAX_SEALING) await Promise.race(this.sealing);
    // A backup drive slower than this computer: don't pile up packs in memory.
    if (this.packsWaiting > 1) await this.writing;
    this.check();
  }

  /** Everything handed in so far is packed and written, or failed. */
  private async settle(): Promise<void> {
    while (this.sealing.size) await Promise.all(this.sealing);
    await this.writing;
  }

  private has(id: string): boolean {
    return this.added.has(id) || this.index.pieces.has(id);
  }

  async add(rel: string, abs: string, size: number, mtime: Date, mode: number, signal?: AbortSignal, staged = false, onBytes?: (n: number) => void) {
    const p = this.prev.get(rel);
    if (p && p.src === abs && p.size === size && p.srcMtimeMs === mtime.getTime() && p.pieces.every((id) => this.has(id))) {
      this.entries.push({ ...p, mode });
      this.stats.files++;
      this.stats.bytes += size;
      this.stats.unchangedFiles++;
      return { sha256: p.sha256 };
    }
    const hash = crypto.createHash('sha256');
    const chunker = new Chunker(this.repo.chunker);
    const pieces: string[] = [];
    let n = 0;
    const take = async (piece: Buffer) => {
      const id = this.repo.pieceId(piece);
      pieces.push(id);
      if (this.has(id)) return;
      await this.store(id, piece);
    };
    let error: string | undefined;
    if (size > 0) {
      try {
        const rs = fs.createReadStream(abs, { start: 0, end: size - 1, highWaterMark: 1 << 20 });
        for await (const c of rs) {
          signal?.throwIfAborted();
          const chunk = c as Buffer;
          hash.update(chunk);
          n += chunk.length;
          onBytes?.(n);
          for (const piece of chunker.push(chunk)) await take(piece);
        }
        const last = chunker.end();
        if (last) await take(last);
      } catch (e) {
        if (signal?.aborted) throw signal.reason;
        this.check(); // the backup folder failed, not this file
        error = (e as NodeJS.ErrnoException).code ?? (e as Error).message;
      }
      if (!error && n < size) error = 'file shrank while reading';
    }
    if (error) return { error };
    const sha256 = hash.digest('hex');
    // Copies export made (configs, database snapshots) are new each time: no unchanged-file shortcut.
    this.entries.push({ path: rel, size, mode, sha256, pieces, ...(staged ? {} : { src: abs, srcMtimeMs: mtime.getTime() }) });
    this.stats.files++;
    this.stats.bytes += size;
    return { sha256 };
  }

  /** Close the current pack and write it after the ones before it. */
  private queuePack(): void {
    if (!this.pack.length) return;
    const name = crypto.randomBytes(16).toString('hex');
    const { pack, packList } = this;
    this.pack = [];
    this.packLen = 0;
    this.packList = [];
    this.packsWaiting++;
    this.writing = this.writing.then(async () => {
      try {
        if (this.failure) return;
        this.writtenPacks.push(name);
        await this.repo.writePack(name, Buffer.concat(pack));
        this.newIndex[name] = packList;
      } catch (error) {
        this.failure ??= { error };
      } finally {
        this.packsWaiting--;
      }
    });
  }

  async finish(manifest: Manifest): Promise<void> {
    await this.settle();
    this.queuePack();
    await this.settle();
    this.check();
    // Index before the snapshot: a snapshot never points at pieces the index doesn't know.
    if (Object.keys(this.newIndex).length) await this.repo.writeIndex(this.newIndex);
    this.indexWritten = true;
    const doc: SnapshotDoc = {
      ...this.meta,
      createdAt: manifest.createdAt,
      toolVersion: VERSION,
      manifest,
      entries: this.entries,
      stats: this.stats,
    };
    // The commit point: the snapshot exists from here on.
    await writeAtomic(path.join(this.repo.dir, 'snapshots', `${this.meta.id}.snap`), await this.repo.sealDoc(`snapshot:${this.meta.id}`, doc));
    this.doc = doc;
  }

  async abort(): Promise<void> {
    // Packs nothing points to yet can go now (cleanup would remove them later anyway).
    this.failure ??= { error: new Error('stopped') }; // packs still waiting are not written
    await this.settle();
    if (this.indexWritten) return;
    for (const p of this.writtenPacks) await fsp.rm(this.repo.packPath(p), { force: true }).catch(() => {});
  }
}

function isInside(p: string, dir: string): boolean {
  const norm = (x: string) => (process.platform === 'win32' ? path.resolve(x).toLowerCase() : path.resolve(x));
  const r = path.relative(norm(dir), norm(p));
  return r === '' || (!r.startsWith('..') && !path.isAbsolute(r));
}

function newSnapshotId(d = new Date()): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}-${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}${String(d.getUTCMilliseconds()).padStart(3, '0')}-${crypto.randomBytes(4).toString('hex')}`;
}

export interface SnapshotOptions {
  password: string;
  claude?: boolean;
  codex?: boolean;
  /** Developer setup (git, SSH, VS Code...). Default true. */
  dev?: boolean;
  /** Claude Code and Codex sign-ins. Default true (the backup folder is encrypted). */
  logins?: boolean;
  log?: (msg: string) => void;
  onProgress?: ProgressFn;
  signal?: AbortSignal;
}

export interface SnapshotResult {
  id: string;
  stats: SnapshotStats;
  warnings: string[];
  skipped: string[];
}

/**
 * Forget pieces whose pack is gone or cut short, so this snapshot stores them again instead of
 * pointing at something that can't be restored. Older snapshots with the same pieces are repaired too.
 */
async function dropLostPieces(repo: Repo, index: LoadedIndex): Promise<void> {
  const sizes = new Map((await repo.listPacks()).map((p) => [p.name, p.size]));
  const there = (at: PieceLocation) => (sizes.get(at.pack) ?? 0) >= at.offset + at.length;
  for (const [id, at] of index.pieces) {
    if (there(at)) continue;
    const copy = index.all.get(id)?.find(there);
    if (copy) index.pieces.set(id, copy);
    else index.pieces.delete(id);
  }
}

/** Take a snapshot of this computer into the repository at `repoDir`. */
export async function takeSnapshot(repoDir: string, loc: Locations, opts: SnapshotOptions): Promise<SnapshotResult> {
  const repo = await openRepo(repoDir, opts.password);
  for (const d of [loc.claudeDir, loc.codexDir])
    if (isInside(repo.dir, d)) throw new Error(`The backup folder can't be inside ${d}, which is what it backs up. Choose a folder elsewhere.`);
  const release = await repo.lock('shared', 'a snapshot');
  try {
    const host = os.hostname();
    const hid = await hostId(loc.home);
    const index = await repo.loadIndex();
    await dropLostPieces(repo, index);
    // The latest snapshot from this computer tells which files are unchanged.
    const prev = new Map<string, SnapshotEntry>();
    const ids = await snapshotIds(repo);
    for (const id of [...ids].reverse()) {
      const doc = await readSnapshot(repo, id).catch(() => null);
      if (doc?.hostId !== hid) continue;
      for (const e of doc.entries) prev.set(e.path, e);
      break;
    }
    const writer = new SnapshotWriter(repo, index, prev, { id: newSnapshotId(), host, hostId: hid });
    const res = await exportBundle(loc, {
      out: path.join(repo.dir, '.unused'),
      claude: opts.claude ?? true,
      codex: opts.codex ?? true,
      history: true,
      dev: opts.dev ?? true,
      vault: { password: repo.vaultPassword, logins: opts.logins ?? true, secretFiles: true },
      sink: writer,
      ...(opts.log ? { log: opts.log } : {}),
      ...(opts.onProgress ? { onProgress: opts.onProgress } : {}),
      ...(opts.signal ? { signal: opts.signal } : {}),
    });
    const doc = writer.doc!;
    return { id: doc.id, stats: doc.stats, warnings: res.manifest.warnings, skipped: res.skipped };
  } finally {
    await release();
  }
}

// ---------- restoring ----------

/** Where each piece of a file is, in order. */
function placesOf(index: LoadedIndex, e: SnapshotEntry): { id: string; at: PieceLocation }[] {
  return e.pieces.map((id) => {
    const at = index.pieces.get(id);
    if (!at) throw new Error(`${e.path}: a piece is missing from the backup folder`);
    return { id, at };
  });
}

/** A file's content, piece by piece, with errors that name the file. */
async function* contentOf(reader: PieceReader, index: LoadedIndex, e: SnapshotEntry, signal?: AbortSignal): AsyncGenerator<Buffer> {
  const pieces = reader.readAll(placesOf(index, e));
  try {
    for (;;) {
      signal?.throwIfAborted();
      let r: IteratorResult<Buffer>;
      try {
        r = await pieces.next();
      } catch (err) {
        throw new Error(`${e.path}: a piece is damaged (${(err as Error).message})`);
      }
      if (r.done) return;
      yield r.value;
    }
  } finally {
    await pieces.return(undefined);
  }
}

async function writeEntry(reader: PieceReader, index: LoadedIndex, e: SnapshotEntry, dest: string, signal?: AbortSignal, onBytes?: (n: number) => void): Promise<void> {
  await fsp.mkdir(path.dirname(dest), { recursive: true });
  const fh = await fsp.open(dest, 'wx', 0o600);
  const hash = crypto.createHash('sha256');
  let n = 0;
  try {
    for await (const data of contentOf(reader, index, e, signal)) {
      hash.update(data);
      n += data.length;
      await fh.writeFile(data); // appends, and unlike write() never stops short
      onBytes?.(data.length);
    }
  } finally {
    await fh.close();
  }
  if (n !== e.size || hash.digest('hex') !== e.sha256) throw new Error(`${e.path}: restored content doesn't match the snapshot`);
  // Keep executable hooks and scripts executable, as a bundle's tar entries do.
  if (process.platform !== 'win32' && e.mode) await fsp.chmod(dest, e.mode & 0o777);
}

/** A snapshot as something import can read, like a bundle file. */
export function snapshotSource(repo: Repo, doc: SnapshotDoc): BundleSource {
  let index: LoadedIndex | null = null;
  const getIndex = async () => (index ??= await repo.loadIndex());
  return {
    readManifest: async () => doc.manifest,
    checkVaultPassword: async (pw, signal) => {
      const e = doc.entries.find((x) => x.path === VAULT_FILE);
      if (!e) throw new Error('This snapshot has no vault.');
      await decryptVault(await readEntry(repo, await getIndex(), e, signal), pw);
    },
    unpackedSize: async () => doc.entries.reduce((a, e) => a + e.size, 0),
    unpack: async (parentDir, o) => {
      const progress = throttle(o.onProgress);
      const ix = await getIndex();
      await fsp.mkdir(parentDir, { recursive: true });
      const dir = await fsp.mkdtemp(path.join(parentDir, '.agent-move-unpack-'));
      try {
        await fsp.writeFile(path.join(dir, UNPACK_OWNER), JSON.stringify({ pid: process.pid, host: os.hostname(), startedAt: new Date().toISOString() }));
        const onWindows = currentStyle() === 'win32';
        const bytesTotal = doc.entries.reduce((a, e) => a + e.size, 0);
        let bytesDone = 0;
        progress({ phase: 'unpack', done: 0, total: bytesTotal, bytesDone, bytesTotal });
        const reader = repo.reader();
        try {
          await mapLimit(doc.entries, 8, async (e) => {
            o.signal?.throwIfAborted();
            if (!isSafeEntryPath(e.path) || (onWindows && windowsNameProblem(e.path))) return;
            await writeEntry(reader, ix, e, path.join(dir, ...e.path.split('/')), o.signal, (n) => {
              bytesDone += n;
              progress({ phase: 'unpack', done: bytesDone, total: bytesTotal, bytesDone, bytesTotal });
            });
          });
        } finally {
          await reader.close();
        }
        await fsp.writeFile(path.join(dir, 'manifest.json'), JSON.stringify(doc.manifest, null, 2));
        return { dir, manifest: doc.manifest };
      } catch (e) {
        await fsp.rm(dir, { recursive: true, force: true });
        throw e;
      }
    },
  };
}

function isSafeEntryPath(p: string): boolean {
  return !!p && p !== 'manifest.json' && p.split('/').every((x) => x && x !== '.' && x !== '..' && !/[\\:]/.test(x));
}

async function readEntry(repo: Repo, index: LoadedIndex, e: SnapshotEntry, signal?: AbortSignal): Promise<Buffer> {
  const parts: Buffer[] = [];
  for (const id of e.pieces) {
    signal?.throwIfAborted();
    const at = index.pieces.get(id);
    if (!at) throw new Error(`${e.path}: a piece is missing from the backup folder`);
    parts.push(await repo.readPiece(id, at));
  }
  return Buffer.concat(parts);
}

/**
 * The files of a snapshot that can be copied out on their own (see restorePaths), as home-relative
 * paths and sizes. Files that live only in the vault, such as sign-ins, are listed with size null.
 * `keys` are the ones that come back with keys or sign-ins in them.
 */
export async function snapshotFiles(repo: Repo, id: string): Promise<{ createdAt: string; host: string; files: [string, number | null][]; keys: string[] }> {
  const doc = await readSnapshot(repo, id);
  const files = new Map<string, number | null>();
  for (const bp of doc.manifest.vault?.files ?? []) {
    const hp = homePathOf(bp, doc.manifest);
    if (hp && isSafeEntryPath(hp)) files.set(hp, null);
  }
  const keys = [...files.keys()];
  for (const e of doc.entries) {
    const hp = homePathOf(e.path, doc.manifest);
    if (hp && isSafeEntryPath(hp)) files.set(hp, e.size);
  }
  return { createdAt: doc.createdAt, host: doc.host, files: [...files].sort(([a], [b]) => (a < b ? -1 : 1)), keys };
}

export type RestoreSnapshotOptions = Omit<ImportOptions, 'vaultPassword'> & { password: string };

/**
 * Restore a snapshot onto this computer through the normal import: the running-app check, a
 * backup of what is there now (undo works), link guard, rollback on failure and path rewriting.
 */
export async function restoreSnapshot(repoDir: string, ref: string | undefined, loc: Locations, opts: RestoreSnapshotOptions): Promise<ImportResult & { snapshot: SnapshotSummary }> {
  const { password, ...importOpts } = opts;
  const repo = await openRepo(repoDir, password);
  const release = await repo.lock('shared', 'a restore');
  try {
    const doc = await readSnapshot(repo, await resolveSnapshotId(repo, ref));
    const r = await importBundle(snapshotSource(repo, doc), loc, { ...importOpts, vaultPassword: repo.vaultPassword });
    return { ...r, snapshot: { id: doc.id, createdAt: doc.createdAt, host: doc.host, hostId: doc.hostId, stats: doc.stats } };
  } finally {
    await release();
  }
}

/**
 * Where a bundle path lives under a home folder, as people know it ("~/.claude/settings.json").
 * Developer setup (git, SSH, shell...) needs the snapshot's manifest, which says where it was.
 */
export function homePathOf(bundlePath: string, manifest?: Manifest): string | null {
  const [top, sub, ...rest] = bundlePath.split('/');
  if (top === 'claude' && sub === 'config') return ['.claude', ...rest].join('/');
  if (top === 'claude' && sub === 'claude.json' && !rest.length) return '.claude.json';
  if (top === 'codex' && sub) return ['.codex', sub, ...rest].join('/');
  if (top === 'home' && sub) return [sub, ...rest].join('/');
  if (top === 'dev' && sub && rest.length) {
    const item = manifest?.dev?.items.find((i) => i.id === sub);
    if (!item) return null;
    const slashes = (p: string) => p.replace(/\\/g, '/').replace(/\/+$/, '');
    const home = slashes(manifest!.source.home);
    const root = slashes(item.root);
    // Outside the home folder, e.g. PowerShell profiles in Documents on a network share.
    if (root !== home && !root.startsWith(home + '/')) return [item.label, ...rest].join('/');
    const at = root.slice(home.length + 1);
    // Off Windows these are stored under "PowerShell/", which isn't part of their real place.
    const file = sub === 'powershell' && manifest!.source.style === 'posix' ? rest.slice(1) : rest;
    return [...(at ? [at] : []), ...file].join('/');
  }
  return null;
}

/**
 * Copy files from a snapshot into a separate folder, without touching your current files. `paths`
 * are home-relative ("~/.claude/projects/x" or ".codex/config.toml"); a folder brings everything
 * under it. Files whose keys were blanked come back with the keys, from the snapshot's vault.
 */
export async function restorePaths(
  repoDir: string,
  ref: string | undefined,
  paths: string[],
  toDir: string,
  opts: { password: string; signal?: AbortSignal; onProgress?: ProgressFn },
): Promise<{ snapshot: string; written: string[] }> {
  const repo = await openRepo(repoDir, opts.password);
  const release = await repo.lock('shared', 'a restore');
  try {
    const doc = await readSnapshot(repo, await resolveSnapshotId(repo, ref));
    const index = await repo.loadIndex();
    const want = paths.map((p) => p.replace(/\\/g, '/').replace(/^~\//, '').replace(/^\/+|\/+$/g, ''));
    const matches = (hp: string) => want.some((w) => w === '' || hp === w || hp.startsWith(w + '/'));
    const vaultEntry = doc.entries.find((e) => e.path === VAULT_FILE);
    const originals = new Map<string, Buffer>();
    const progress = throttle(opts.onProgress);
    const bytesTotal = doc.entries.reduce((a, e) => a + (matches(homePathOf(e.path, doc.manifest) ?? '\0') ? e.size : 0), 0);
    let bytesDone = 0;
    if (vaultEntry) {
      const v = await decryptVault(await readEntry(repo, index, vaultEntry, opts.signal), repo.vaultPassword);
      for (const [bp, b64] of Object.entries(v.files)) originals.set(bp, Buffer.from(b64, 'base64'));
    }
    const written: string[] = [];
    const out = path.resolve(toDir);
    const seen = new Set<string>();
    const put = async (hp: string, data: Buffer | null, e?: SnapshotEntry) => {
      if (!isSafeEntryPath(hp) || seen.has(hp)) return;
      seen.add(hp);
      const dest = path.join(out, ...hp.split('/'));
      await makeDirsNoLinks(out, path.dirname(dest));
      if (data) {
        await fsp.writeFile(dest, data, { flag: 'wx', mode: 0o600 });
      } else await writeEntry(reader, index, e!, dest, opts.signal);
      written.push(hp);
    };
    const reader = repo.reader();
    try {
      for (const [bp, data] of originals) {
        const hp = homePathOf(bp, doc.manifest);
        if (hp && matches(hp)) await put(hp, data);
      }
      for (const e of doc.entries) {
        const hp = homePathOf(e.path, doc.manifest);
        if (!hp || !matches(hp)) continue;
        opts.signal?.throwIfAborted();
        progress({ phase: 'unpack', done: 0, total: 1, path: hp, bytesDone, bytesTotal });
        await put(hp, null, e);
        bytesDone += e.size;
      }
    } finally {
      await reader.close();
    }
    if (!written.length) throw new Error(`Nothing in snapshot ${doc.id} matches ${paths.join(', ')}.`);
    return { snapshot: doc.id, written: written.sort() };
  } finally {
    await release();
  }
}

/**
 * Create `dir` (inside `root`) one folder at a time, refusing any link or junction on the way, so
 * files never land somewhere else, such as your live ~/.claude, through a link in the output folder.
 */
async function makeDirsNoLinks(root: string, dir: string): Promise<void> {
  const parts = path.relative(root, dir).split(path.sep).filter(Boolean);
  let at = root;
  for (const p of ['', ...parts]) {
    at = p ? path.join(at, p) : at;
    const st = await fsp.lstat(at).catch(() => null);
    if (!st) await fsp.mkdir(at, { recursive: !p });
    else if (st.isSymbolicLink()) throw new Error(`${at} is a link to another place; choose an output folder without links.`);
    else if (!st.isDirectory()) throw new Error(`${at} isn't a folder.`);
  }
}

/** Write a classic bundle file from a snapshot, for handing over or importing elsewhere. */
export async function exportFromSnapshot(repoDir: string, ref: string | undefined, out: string, opts: { password: string; signal?: AbortSignal; onProgress?: ProgressFn }): Promise<{ out: string; snapshot: string }> {
  const repo = await openRepo(repoDir, opts.password);
  const release = await repo.lock('shared', 'an export');
  const outAbs = path.resolve(out);
  const part = path.join(path.dirname(outAbs), `.${path.basename(outAbs)}.${process.pid}-${crypto.randomBytes(4).toString('hex')}.partial`);
  try {
    const doc = await readSnapshot(repo, await resolveSnapshotId(repo, ref));
    const index = await repo.loadIndex();
    await startPart(part);
    const reader = repo.reader();
    const mtime = new Date(doc.createdAt);
    async function* entries() {
      const manifest: Manifest = JSON.parse(JSON.stringify(doc.manifest)) as Manifest;
      const progress = throttle(opts.onProgress);
      const bytesTotal = doc.entries.reduce((a, e) => a + e.size, 0);
      let bytesDone = 0;
      for (const e of doc.entries) {
        opts.signal?.throwIfAborted();
        progress({ phase: 'pack', done: bytesDone, total: bytesTotal, path: e.path, bytesDone, bytesTotal });
        if (e.path === VAULT_FILE) {
          // The bundle's vault opens with your password, not the snapshot's internal one.
          const v = await encryptVault(await decryptVault(await readEntry(repo, index, e, opts.signal), repo.vaultPassword), opts.password);
          const f = manifest.files?.find((x) => x.path === VAULT_FILE);
          if (f) Object.assign(f, { size: v.length, sha256: crypto.createHash('sha256').update(v).digest('hex') });
          yield new tar.WriteEntry({ path: e.path, mode: 0o600, mtime }, v);
        } else {
          yield new tar.WriteEntry({ path: e.path, mode: e.mode || 0o644, size: e.size, mtime }, e.size ? contentOf(reader, index, e, opts.signal) : new Uint8Array(0));
        }
        bytesDone += e.size;
      }
      progress({ phase: 'pack', done: bytesTotal, total: bytesTotal, bytesDone, bytesTotal });
      yield manifestEntry(manifest, mtime);
    }
    try {
      await pipeline(packEntries(entries()), fs.createWriteStream(part, { flags: 'r+' }));
    } catch (e) {
      throw storageError(e, path.dirname(outAbs));
    } finally {
      await reader.close();
    }
    await fsp.rename(part, outAbs);
    return { out: outAbs, snapshot: doc.id };
  } catch (e) {
    await dropPart(part);
    throw e;
  } finally {
    await release();
  }
}

function pushTo<K, V>(map: Map<K, V[]>, key: K, value: V): void {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}

// ---------- cleanup ----------

export interface KeepRule {
  daily: number;
  weekly: number;
  monthly: number;
}

export const DEFAULT_KEEP: KeepRule = { daily: 7, weekly: 4, monthly: 6 };

/** Which snapshots the rule keeps: per computer, the newest of each of the last N days, weeks and months. */
export function snapshotsToKeep(snaps: { id: string; createdAt: string; hostId: string }[], rule: KeepRule): Set<string> {
  const keep = new Set<string>();
  const byHost = new Map<string, typeof snaps>();
  for (const s of snaps) byHost.set(s.hostId, [...(byHost.get(s.hostId) ?? []), s]);
  const day = (d: Date) => d.toISOString().slice(0, 10);
  const week = (d: Date) => {
    // ISO week: the Thursday of the week decides the year.
    const t = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
    const dow = t.getUTCDay() || 7;
    t.setUTCDate(t.getUTCDate() + 4 - dow);
    const y = t.getUTCFullYear();
    const w = Math.ceil(((t.getTime() - Date.UTC(y, 0, 1)) / 86400000 + 1) / 7);
    return `${y}-W${w}`;
  };
  const month = (d: Date) => d.toISOString().slice(0, 7);
  for (const list of byHost.values()) {
    const sorted = [...list].sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : a.id < b.id ? 1 : -1));
    keep.add(sorted[0]!.id);
    for (const [n, key] of [[rule.daily, day], [rule.weekly, week], [rule.monthly, month]] as const) {
      const seen = new Set<string>();
      for (const s of sorted) {
        const k = key(new Date(s.createdAt));
        if (seen.has(k)) continue;
        if (seen.size >= n) break;
        seen.add(k);
        keep.add(s.id);
      }
    }
  }
  return keep;
}

interface PruneMarks {
  /** Pack name -> when cleanup marked it as no longer needed. */
  packs: Record<string, string>;
}

export interface PruneOptions {
  password: string;
  keep?: KeepRule;
  /** How long a marked pack waits before a later cleanup may delete it. Default 24 hours. */
  graceMs?: number;
  /** Rewrite packs with less than this share of their bytes still in use. Default 0.5. */
  repackBelow?: number;
  dryRun?: boolean;
  log?: (msg: string) => void;
  /** Stops before anything is deleted; once deleting starts, cleanup finishes. */
  signal?: AbortSignal;
}

export interface PruneResult {
  forgotten: string[];
  kept: string[];
  packsMarked: number;
  packsDeleted: number;
  packsRewritten: number;
  bytesFreed: number;
}

/**
 * Apply the keep rule, then free space in two phases: packs nothing needs are marked, and a later
 * cleanup at least `graceMs` after deletes those still unneeded. Partly used packs are first
 * rewritten into new ones. Takes the exclusive lock, so no snapshot runs meanwhile.
 */
export async function prune(repoDir: string, opts: PruneOptions): Promise<PruneResult> {
  const log = opts.log ?? (() => {});
  const grace = opts.graceMs ?? 24 * 3600_000;
  const repo = await openRepo(repoDir, opts.password);
  const release = await repo.lock('exclusive', 'a cleanup');
  try {
    const { docs, unreadable } = await loadSnapshots(repo);
    if (unreadable.length) throw new Error(`${unreadable.length} snapshot(s) can't be read (${unreadable[0]}). Run "agent-move verify" first; cleanup stops so nothing they need is deleted.`);
    const keep = snapshotsToKeep(docs, opts.keep ?? DEFAULT_KEEP);
    const forgotten = docs.filter((d) => !keep.has(d.id)).map((d) => d.id);
    const result: PruneResult = { forgotten, kept: [...keep].sort(), packsMarked: 0, packsDeleted: 0, packsRewritten: 0, bytesFreed: 0 };
    if (opts.dryRun) return result;
    // Check the index before removing anything, so a stop leaves the folder as it was.
    const index = await repo.loadIndex();
    if (index.unreadable.length) throw new Error(`${index.unreadable.length} index file(s) can't be read. Run "agent-move verify"; cleanup stops so nothing is deleted by mistake.`);
    opts.signal?.throwIfAborted();
    const used = new Set<string>();
    for (const d of docs) if (keep.has(d.id)) for (const e of d.entries) for (const id of e.pieces) used.add(id);

    const onDisk = new Map((await repo.listPacks()).map((p) => [p.name, p]));
    const marksFile = path.join(repo.dir, 'prune.json');
    const marks: PruneMarks = await fsp
      .readFile(marksFile, 'utf8')
      .then((t) => JSON.parse(t) as PruneMarks)
      .catch(() => ({ packs: {} }));
    const now = Date.now();

    // Per pack: its pieces, and the bytes still in use.
    const packPieces = new Map<string, { id: string; at: PieceLocation }[]>();
    for (const [id, locs] of index.all) for (const at of locs) pushTo(packPieces, at.pack, { id, at });
    const deleting = new Set<string>();
    /** A used piece that has a copy outside the packs being removed. */
    const hasOtherCopy = (id: string, pack: string) => (index.all.get(id) ?? []).some((l) => l.pack !== pack && !deleting.has(l.pack) && onDisk.has(l.pack));

    // Phase two: delete marked packs whose grace period is over and that are still unneeded.
    for (const [pack, at] of Object.entries(marks.packs)) {
      if (!onDisk.has(pack)) {
        delete marks.packs[pack];
        continue;
      }
      if (now - Date.parse(at) < grace) continue;
      const needed = (packPieces.get(pack) ?? []).some((p) => used.has(p.id) && !hasOtherCopy(p.id, pack));
      if (needed) {
        // A newer snapshot uses it again: keep it.
        delete marks.packs[pack];
        continue;
      }
      deleting.add(pack);
    }

    // Phase one: mark packs nothing needs; rewrite mostly unused ones first.
    const rewritten: Record<string, [string, number, number][]> = {};
    let buf: Buffer[] = [];
    let bufLen = 0;
    let list: [string, number, number][] = [];
    const flush = async () => {
      if (!buf.length) return;
      const name = crypto.randomBytes(16).toString('hex');
      await repo.writePack(name, Buffer.concat(buf));
      rewritten[name] = list;
      result.packsRewritten++;
      buf = [];
      bufLen = 0;
      list = [];
    };
    const copied = new Set<string>();
    for (const [pack, pieces] of packPieces) {
      // A stop here leaves only new packs no index lists yet; a later cleanup removes them.
      opts.signal?.throwIfAborted();
      if (deleting.has(pack) || marks.packs[pack] || !onDisk.has(pack)) continue;
      const total = pieces.reduce((a, p) => a + p.at.length, 0);
      const needed = pieces.filter((p) => used.has(p.id) && !hasOtherCopy(p.id, pack) && !copied.has(p.id));
      const neededBytes = needed.reduce((a, p) => a + p.at.length, 0);
      if (needed.length && neededBytes >= total * (opts.repackBelow ?? 0.5)) continue;
      for (const p of needed) {
        // Pieces are encrypted with their id, not their place, so they move without re-encrypting.
        const blob = await repo.readRange(pack, p.at.offset, p.at.length);
        await repo.openPiece(p.id, blob); // never copy a damaged piece over a good one
        list.push([p.id, bufLen, blob.length]);
        buf.push(blob);
        bufLen += blob.length;
        copied.add(p.id);
        if (bufLen >= repo.packSize) await flush();
      }
      marks.packs[pack] = new Date(now).toISOString();
      result.packsMarked++;
    }
    await flush();
    opts.signal?.throwIfAborted();
    // Past this point the cleanup is no longer stopped: old snapshots go, then the index catches up.
    for (const id of forgotten) {
      await fsp.rm(path.join(repo.dir, 'snapshots', `${id}.snap`), { force: true });
      log(`Removed snapshot ${id}`);
    }
    if (Object.keys(rewritten).length) await repo.writeIndex(rewritten);

    // Packs no index lists (from a snapshot that never finished) and leftover temporary files.
    const listed = new Set(packPieces.keys());
    for (const [name, p] of onDisk) if (!listed.has(name) && now - p.mtimeMs >= grace) deleting.add(name);
    for (const t of await repo.listTempFiles()) if (now - t.mtimeMs >= Math.max(grace, 3600_000)) await fsp.rm(t.file, { force: true });

    if (deleting.size) {
      // New index without the deleted packs, then the old index files, then the packs. A crash
      // anywhere here leaves either extra index entries for packs still there, or unlisted packs.
      const packs: Record<string, [string, number, number][]> = {};
      for (const [pack, pieces] of packPieces) if (!deleting.has(pack)) packs[pack] = pieces.map((p) => [p.id, p.at.offset, p.at.length]);
      for (const [pack, l] of Object.entries(rewritten)) packs[pack] = l;
      const fresh = await repo.writeIndex(packs);
      for (const f of (await repo.loadIndex()).files) if (f !== fresh) await fsp.rm(path.join(repo.dir, 'index', `${f}.idx`), { force: true });
      for (const pack of deleting) {
        result.bytesFreed += onDisk.get(pack)?.size ?? 0;
        await fsp.rm(repo.packPath(pack), { force: true });
        delete marks.packs[pack];
        result.packsDeleted++;
      }
    }
    await writeAtomic(marksFile, JSON.stringify(marks, null, 2));
    log(`Cleanup: ${forgotten.length} snapshot(s) removed, ${result.packsDeleted} pack(s) deleted, ${result.packsMarked} marked for a later cleanup.`);
    return result;
  } finally {
    await release();
  }
}

// ---------- verify ----------

export interface VerifyProblem {
  snapshot: string;
  /** Home-relative paths (or bundle paths) of the files that can't be restored. */
  files: string[];
}

export interface VerifyResult {
  ok: boolean;
  snapshots: number;
  piecesChecked: number;
  /** Snapshots whose file list can't be read at all. */
  unreadableSnapshots: string[];
  unreadableIndexes: string[];
  missingPacks: string[];
  damagedPieces: number;
  problems: VerifyProblem[];
}

/**
 * Check that every snapshot can be restored. Quick: every piece is listed and its pack is there and
 * long enough. Full: also reads, decrypts and checks every piece the snapshots use. Damage is
 * reported per snapshot and file; it never stops the check.
 */
export async function verify(repoDir: string, opts: { password: string; full?: boolean; onProgress?: ProgressFn; signal?: AbortSignal }): Promise<VerifyResult> {
  const repo = await openRepo(repoDir, opts.password);
  const release = await repo.lock('shared', 'a check');
  const progress = throttle(opts.onProgress);
  try {
    const { docs, unreadable } = await loadSnapshots(repo);
    const index = await repo.loadIndex();
    const sizes = new Map((await repo.listPacks()).map((p) => [p.name, p.size]));
    const bad = new Set<string>();
    const missingPacks = new Set<string>();
    const used = new Set<string>();
    for (const d of docs) for (const e of d.entries) for (const id of e.pieces) used.add(id);
    let damagedPieces = 0;
    for (const id of used) {
      const at = index.pieces.get(id);
      if (!at) {
        bad.add(id);
        continue;
      }
      const size = sizes.get(at.pack);
      if (size === undefined) missingPacks.add(at.pack);
      if (size === undefined || size < at.offset + at.length) bad.add(id);
    }
    let checked = 0;
    if (opts.full) {
      const byPack = new Map<string, { id: string; at: PieceLocation }[]>();
      for (const id of used) {
        if (bad.has(id)) continue;
        const at = index.pieces.get(id)!;
        pushTo(byPack, at.pack, { id, at });
      }
      const total = used.size;
      for (const [pack, pieces] of byPack) {
        let data: Buffer | null = null;
        try {
          data = await fsp.readFile(repo.packPath(pack));
        } catch {
          missingPacks.add(pack);
        }
        await mapLimit(pieces, 8, async (p) => {
          opts.signal?.throwIfAborted();
          checked++;
          progress({ phase: 'unpack', done: checked, total });
          try {
            if (!data) throw new Error('missing');
            await repo.openPiece(p.id, data.subarray(p.at.offset, p.at.offset + p.at.length));
          } catch {
            bad.add(p.id);
            damagedPieces++;
          }
        });
      }
    } else checked = used.size;
    const problems: VerifyProblem[] = [];
    for (const d of docs) {
      const files = d.entries.filter((e) => e.pieces.some((id) => bad.has(id))).map((e) => homePathOf(e.path, d.manifest) ?? e.path);
      if (files.length) problems.push({ snapshot: d.id, files });
    }
    return {
      ok: !problems.length && !unreadable.length && !index.unreadable.length,
      snapshots: docs.length + unreadable.length,
      piecesChecked: checked,
      unreadableSnapshots: unreadable,
      unreadableIndexes: index.unreadable,
      missingPacks: [...missingPacks].sort(),
      damagedPieces,
      problems,
    };
  } finally {
    await release();
  }
}

