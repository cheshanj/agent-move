/**
 * The backup folder ("repository") that snapshots live in. Ideas from Kopia (Apache-2.0); our own code.
 *
 *   agentmove.repo        format, scrypt settings and the master key, encrypted with the password
 *   packs/xx/<id>.pack    encrypted pieces of files, many per pack
 *   index/<time>.idx      which piece is where (encrypted)
 *   snapshots/<id>.snap   one per snapshot: the file list and the pieces of each file (encrypted)
 *   locks/                who is using the folder now
 *   prune.json            packs marked by cleanup, deleted on a later run
 *
 * Every file is written once, under a temporary name, flushed and renamed into place, and never
 * changed after. A snapshot exists only once its .snap file does, so a crash leaves at most some
 * unused packs, which cleanup removes.
 *
 * Keys: the password and a random salt give a key (scrypt) that unlocks a random master key.
 * HKDF turns the master key into one key for encryption and one for piece ids. Piece ids are an
 * HMAC of the content, so equal pieces are stored once but ids say nothing about the content.
 * Pieces and documents are compressed, then encrypted with AES-256-GCM, with the id or document
 * name as associated data so nothing can be swapped around unnoticed.
 */
import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { promisify } from 'node:util';
import { checkChunkerParams, DEFAULT_CHUNKER, type ChunkerParams } from './chunker.js';
import { checkPassword } from '../vault.js';
import { isAlive } from '../import.js';

const scrypt = promisify(crypto.scrypt) as (pw: string, salt: Buffer, len: number, opts: crypto.ScryptOptions) => Promise<Buffer>;
const deflate = promisify(zlib.deflateRaw);
const inflate = promisify(zlib.inflateRaw);

export const REPO_FORMAT = 1;
export const REPO_HEADER = 'agentmove.repo';
const DEFAULT_KDF = { N: 1 << 17, r: 8, p: 1 };
const DEFAULT_PACK_SIZE = 64 * 1024 * 1024;

interface Header {
  tool: 'agent-move-repository';
  format: number;
  repoId: string;
  createdAt: string;
  kdf: { alg: 'scrypt'; N: number; r: number; p: number; salt: string };
  /** The master key, encrypted with the password's key. */
  key: { iv: string; tag: string; data: string };
  chunker: ChunkerParams;
  packSize: number;
}

export class RepoPasswordError extends Error {
  constructor() {
    super('Wrong password for this backup folder (or its key file was changed).');
    this.name = 'RepoPasswordError';
  }
}

export class RepoBusyError extends Error {
  constructor(what: string) {
    super(`The backup folder is in use: ${what}. Try again when it has finished.`);
    this.name = 'RepoBusyError';
  }
}

export interface PieceLocation {
  pack: string;
  offset: number;
  length: number;
}

export interface LoadedIndex {
  /** Piece id -> where it is. When a piece is in several packs, the newest index wins. */
  pieces: Map<string, PieceLocation>;
  /** Every location of every piece (cleanup needs the duplicates). */
  all: Map<string, PieceLocation[]>;
  files: string[];
  /** Index files that could not be read (damaged or from another repository). */
  unreadable: string[];
}

interface IndexDoc {
  /** Pack name -> [piece id, offset, length][] */
  packs: Record<string, [string, number, number][]>;
}

/** Write a new file safely: temporary name, flush, rename. Never replaces a half-written file. */
export async function writeAtomic(file: string, data: Buffer | string, mode = 0o600): Promise<void> {
  await fsp.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}-${crypto.randomBytes(4).toString('hex')}.tmp`;
  const fh = await fsp.open(tmp, 'wx', mode);
  try {
    await fh.writeFile(data);
    await fh.sync();
  } catch (e) {
    await fh.close().catch(() => {});
    await fsp.rm(tmp, { force: true });
    throw e;
  }
  await fh.close();
  try {
    await fsp.rename(tmp, file);
  } catch (e) {
    await fsp.rm(tmp, { force: true });
    throw e;
  }
  if (process.platform !== 'win32') {
    // Make the rename itself durable.
    const d = await fsp.open(path.dirname(file), 'r').catch(() => null);
    await d?.sync().catch(() => {});
    await d?.close();
  }
}

function seal(key: Buffer, plain: Buffer, aad: string): Buffer {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key, iv);
  c.setAAD(Buffer.from(aad));
  const ct = Buffer.concat([c.update(plain), c.final()]);
  return Buffer.concat([iv, ct, c.getAuthTag()]);
}

function open(key: Buffer, blob: Buffer, aad: string): Buffer {
  if (blob.length < 28) throw new Error('too short');
  const d = crypto.createDecipheriv('aes-256-gcm', key, blob.subarray(0, 12));
  d.setAAD(Buffer.from(aad));
  d.setAuthTag(blob.subarray(blob.length - 16));
  return Buffer.concat([d.update(blob.subarray(12, blob.length - 16)), d.final()]);
}

async function passwordKey(password: string, kdf: Header['kdf']): Promise<Buffer> {
  return scrypt(password.normalize('NFC'), Buffer.from(kdf.salt, 'base64'), 32, { N: kdf.N, r: kdf.r, p: kdf.p, maxmem: 256 * 1024 * 1024 });
}

export interface InitOptions {
  /** For tests: smaller pieces and packs, faster key derivation. */
  chunker?: ChunkerParams;
  packSize?: number;
  kdf?: { N: number; r: number; p: number };
}

/** Create a repository in `dir` (which must be empty or not exist yet). */
export async function initRepo(dir: string, password: string, opts: InitOptions = {}): Promise<Repo> {
  checkPassword(password);
  dir = path.resolve(dir);
  const existing = await fsp.readdir(dir).catch(() => null);
  if (existing?.includes(REPO_HEADER)) throw new Error(`${dir} already holds a backup folder. Use it as it is, or choose another folder.`);
  if (existing?.length) throw new Error(`${dir} isn't empty. Choose a new or empty folder for backups.`);
  const chunker = opts.chunker ?? DEFAULT_CHUNKER;
  checkChunkerParams(chunker);
  const kdfParams = opts.kdf ?? DEFAULT_KDF;
  const kdf = { alg: 'scrypt' as const, ...kdfParams, salt: crypto.randomBytes(16).toString('base64') };
  const master = crypto.randomBytes(32);
  const header: Header = {
    tool: 'agent-move-repository',
    format: REPO_FORMAT,
    repoId: crypto.randomBytes(16).toString('hex'),
    createdAt: new Date().toISOString(),
    kdf,
    key: wrapKey(master, await passwordKey(password, kdf)),
    chunker,
    packSize: opts.packSize ?? DEFAULT_PACK_SIZE,
  };
  for (const sub of ['packs', 'index', 'snapshots', 'locks']) await fsp.mkdir(path.join(dir, sub), { recursive: true });
  await writeAtomic(path.join(dir, REPO_HEADER), JSON.stringify(header, null, 2), 0o644);
  return new Repo(dir, header, master, password);
}

function wrapKey(master: Buffer, kek: Buffer): Header['key'] {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', kek, iv);
  c.setAAD(Buffer.from('agent-move master key'));
  const data = Buffer.concat([c.update(master), c.final()]);
  return { iv: iv.toString('base64'), tag: c.getAuthTag().toString('base64'), data: data.toString('base64') };
}

async function readHeader(dir: string): Promise<Header> {
  let header: Header;
  try {
    header = JSON.parse(await fsp.readFile(path.join(dir, REPO_HEADER), 'utf8')) as Header;
  } catch {
    throw new Error(`${dir} isn't an agent-move backup folder (${REPO_HEADER} is missing or damaged).`);
  }
  if (header.tool !== 'agent-move-repository') throw new Error(`${dir} isn't an agent-move backup folder.`);
  if (!(header.format <= REPO_FORMAT)) throw new Error(`This backup folder uses format ${header.format}, newer than this agent-move supports. Update agent-move.`);
  checkChunkerParams(header.chunker);
  return header;
}

/** Open an existing repository; RepoPasswordError when the password is wrong. */
export async function openRepo(dir: string, password: string): Promise<Repo> {
  dir = path.resolve(dir);
  const header = await readHeader(dir);
  const kek = await passwordKey(password, header.kdf);
  let master: Buffer;
  try {
    const d = crypto.createDecipheriv('aes-256-gcm', kek, Buffer.from(header.key.iv, 'base64'), { authTagLength: 16 });
    d.setAAD(Buffer.from('agent-move master key'));
    d.setAuthTag(Buffer.from(header.key.tag, 'base64'));
    master = Buffer.concat([d.update(Buffer.from(header.key.data, 'base64')), d.final()]);
  } catch {
    throw new RepoPasswordError();
  }
  return new Repo(dir, header, master, password);
}

/** Change the password: only the key file changes; the backups are not rewritten. */
export async function changeRepoPassword(dir: string, oldPassword: string, newPassword: string): Promise<void> {
  checkPassword(newPassword);
  const repo = await openRepo(dir, oldPassword);
  const header = await readHeader(repo.dir);
  const kdf = { ...header.kdf, salt: crypto.randomBytes(16).toString('base64') };
  const next: Header = { ...header, kdf, key: wrapKey(repo.masterKey, await passwordKey(newPassword, kdf)) };
  await writeAtomic(path.join(repo.dir, REPO_HEADER), JSON.stringify(next, null, 2), 0o644);
}

/**
 * Reads many pieces without opening and closing a pack for each one: a restore of 30,000 small
 * files reads them from a few hundred packs.
 */
export class PieceReader {
  private readonly packs = new Map<string, { fh: Promise<fsp.FileHandle>; users: number }>();

  constructor(
    private readonly repo: Repo,
    private readonly keepOpen = 32,
  ) {}

  async read(id: string, at: PieceLocation): Promise<Buffer> {
    let p = this.packs.get(at.pack);
    if (p) this.packs.delete(at.pack); // set again below, so the map stays in order of last use
    else {
      p = { fh: fsp.open(this.repo.packPath(at.pack), 'r'), users: 0 };
      p.fh.catch(() => {}); // reported to whoever awaits it below
    }
    this.packs.set(at.pack, p);
    p.users++;
    try {
      const blob = Buffer.alloc(at.length);
      const { bytesRead } = await (await p.fh).read(blob, 0, at.length, at.offset);
      if (bytesRead !== at.length) throw new Error('pack is shorter than expected');
      return await this.repo.openPiece(id, blob);
    } finally {
      p.users--;
      await this.closeIdle(this.keepOpen);
    }
  }

  /** Several pieces in order, reading and decrypting a few ahead. */
  async *readAll(items: readonly { id: string; at: PieceLocation }[], ahead = 4): AsyncGenerator<Buffer> {
    const queue: Promise<Buffer>[] = [];
    let next = 0;
    try {
      while (next < items.length || queue.length) {
        while (next < items.length && queue.length < ahead) {
          const it = items[next++]!;
          const p = this.read(it.id, it.at);
          p.catch(() => {}); // reported when its turn comes
          queue.push(p);
        }
        yield await queue.shift()!;
      }
    } finally {
      await Promise.allSettled(queue);
    }
  }

  private async closeIdle(keep: number): Promise<void> {
    for (const [name, p] of this.packs) {
      if (this.packs.size <= keep) return;
      if (p.users) continue;
      this.packs.delete(name);
      await p.fh.then((fh) => fh.close()).catch(() => {});
    }
  }

  async close(): Promise<void> {
    await this.closeIdle(0);
  }
}

export interface LockInfo {
  pid: number;
  host: string;
  kind: 'shared' | 'exclusive';
  what: string;
  startedAt: string;
}

export class Repo {
  readonly encKey: Buffer;
  readonly idKey: Buffer;

  constructor(
    readonly dir: string,
    readonly header: Header,
    /** @internal */ readonly masterKey: Buffer,
    /** The password the folder was opened with. @internal */ readonly password: string,
  ) {
    const salt = Buffer.from(header.repoId, 'hex');
    this.encKey = Buffer.from(crypto.hkdfSync('sha256', masterKey, salt, 'agent-move encryption', 32));
    this.idKey = Buffer.from(crypto.hkdfSync('sha256', masterKey, salt, 'agent-move piece id', 32));
  }

  get chunker(): ChunkerParams {
    return this.header.chunker;
  }
  /**
   * The password for the bundle vault inside each snapshot. It comes from the master key, not
   * your password, so snapshots stay readable after the password is changed.
   */
  get vaultPassword(): string {
    return Buffer.from(crypto.hkdfSync('sha256', this.masterKey, Buffer.from(this.header.repoId, 'hex'), 'agent-move snapshot vault', 32)).toString('hex');
  }

  get packSize(): number {
    return this.header.packSize;
  }

  pieceId(data: Buffer): string {
    return crypto.createHmac('sha256', this.idKey).update(data).digest('hex');
  }

  /** Compress (when it helps) and encrypt a piece. First byte of the plain text: 0 stored, 1 deflate. */
  async sealPiece(id: string, data: Buffer): Promise<Buffer> {
    const z = data.length > 64 ? await deflate(data, { level: 3 }) : null;
    const plain = z && z.length < data.length * 0.97 ? Buffer.concat([Buffer.from([1]), z]) : Buffer.concat([Buffer.from([0]), data]);
    return seal(this.encKey, plain, `piece:${id}`);
  }

  /** Decrypt a piece and check that it is what its id says. Throws when it isn't. */
  async openPiece(id: string, blob: Buffer): Promise<Buffer> {
    const plain = open(this.encKey, blob, `piece:${id}`);
    const data = plain[0] === 1 ? await inflate(plain.subarray(1)) : plain.subarray(1);
    if (this.pieceId(data) !== id) throw new Error('piece content does not match its id');
    return data;
  }

  async sealDoc(name: string, value: unknown): Promise<Buffer> {
    return seal(this.encKey, await deflate(Buffer.from(JSON.stringify(value)), { level: 6 }), `doc:${name}`);
  }

  async openDoc<T>(name: string, blob: Buffer): Promise<T> {
    return JSON.parse((await inflate(open(this.encKey, blob, `doc:${name}`))).toString('utf8')) as T;
  }

  packPath(pack: string): string {
    return path.join(this.dir, 'packs', pack.slice(0, 2), `${pack}.pack`);
  }

  /** All pack names on disk, with sizes and times. */
  async listPacks(): Promise<{ name: string; size: number; mtimeMs: number }[]> {
    const out: { name: string; size: number; mtimeMs: number }[] = [];
    const top = await fsp.readdir(path.join(this.dir, 'packs')).catch(() => [] as string[]);
    for (const d of top) {
      const names = await fsp.readdir(path.join(this.dir, 'packs', d)).catch(() => [] as string[]);
      for (const n of names) {
        if (!/^[0-9a-f]{32}\.pack$/.test(n)) continue;
        const st = await fsp.stat(path.join(this.dir, 'packs', d, n)).catch(() => null);
        if (st) out.push({ name: n.slice(0, -5), size: st.size, mtimeMs: st.mtimeMs });
      }
    }
    return out;
  }

  /** Leftover temporary files from writes that never finished. */
  async listTempFiles(): Promise<{ file: string; mtimeMs: number }[]> {
    const out: { file: string; mtimeMs: number }[] = [];
    const dirs = [this.dir, path.join(this.dir, 'index'), path.join(this.dir, 'snapshots')];
    for (const d of await fsp.readdir(path.join(this.dir, 'packs')).catch(() => [] as string[])) dirs.push(path.join(this.dir, 'packs', d));
    for (const d of dirs) {
      for (const n of await fsp.readdir(d).catch(() => [] as string[])) {
        if (!n.endsWith('.tmp')) continue;
        const st = await fsp.stat(path.join(d, n)).catch(() => null);
        if (st?.isFile()) out.push({ file: path.join(d, n), mtimeMs: st.mtimeMs });
      }
    }
    return out;
  }

  async writePack(pack: string, data: Buffer): Promise<void> {
    await writeAtomic(this.packPath(pack), data);
  }

  async readRange(pack: string, offset: number, length: number): Promise<Buffer> {
    const fh = await fsp.open(this.packPath(pack), 'r');
    try {
      const buf = Buffer.alloc(length);
      const { bytesRead } = await fh.read(buf, 0, length, offset);
      if (bytesRead !== length) throw new Error('pack is shorter than expected');
      return buf;
    } finally {
      await fh.close();
    }
  }

  async readPiece(id: string, at: PieceLocation): Promise<Buffer> {
    return this.openPiece(id, await this.readRange(at.pack, at.offset, at.length));
  }

  /** Reads pieces while keeping recently used packs open. Close it when done. */
  reader(): PieceReader {
    return new PieceReader(this);
  }

  async writeIndex(packs: IndexDoc['packs']): Promise<string> {
    const name = `${Date.now().toString().padStart(15, '0')}-${crypto.randomBytes(6).toString('hex')}`;
    await writeAtomic(path.join(this.dir, 'index', `${name}.idx`), await this.sealDoc(`index:${name}`, { packs } satisfies IndexDoc));
    return name;
  }

  async loadIndex(): Promise<LoadedIndex> {
    const files = (await fsp.readdir(path.join(this.dir, 'index')).catch(() => [] as string[]))
      .filter((n) => n.endsWith('.idx'))
      .map((n) => n.slice(0, -4))
      .sort();
    const pieces = new Map<string, PieceLocation>();
    const all = new Map<string, PieceLocation[]>();
    const unreadable: string[] = [];
    for (const name of files) {
      let doc: IndexDoc;
      try {
        doc = await this.openDoc<IndexDoc>(`index:${name}`, await fsp.readFile(path.join(this.dir, 'index', `${name}.idx`)));
      } catch {
        unreadable.push(name);
        continue;
      }
      for (const [pack, list] of Object.entries(doc.packs ?? {})) {
        for (const [id, offset, length] of list) {
          const loc = { pack, offset, length };
          pieces.set(id, loc);
          const l = all.get(id);
          if (l) {
            if (!l.some((x) => x.pack === pack)) l.push(loc);
          } else all.set(id, [loc]);
        }
      }
    }
    return { pieces, all, files, unreadable };
  }

  /**
   * Take a lock: shared for snapshots, restores and checks, exclusive for cleanup. Throws
   * RepoBusyError when another live process holds a lock that conflicts. Returns the release.
   */
  async lock(kind: 'shared' | 'exclusive', what: string): Promise<() => Promise<void>> {
    const dir = path.join(this.dir, 'locks');
    await fsp.mkdir(dir, { recursive: true });
    const me = `${os.hostname().replace(/[^A-Za-z0-9_.-]/g, '_')}-${process.pid}-${crypto.randomBytes(4).toString('hex')}.lock`;
    const info: LockInfo = { pid: process.pid, host: os.hostname(), kind, what, startedAt: new Date().toISOString() };
    await writeAtomic(path.join(dir, me), JSON.stringify(info));
    const release = async () => void (await fsp.rm(path.join(dir, me), { force: true }));
    // Written first, checked second: of two processes starting together, at least one sees the other.
    for (const n of await fsp.readdir(dir)) {
      if (n === me || !n.endsWith('.lock')) continue;
      let other: LockInfo;
      let mtimeMs: number;
      try {
        other = JSON.parse(await fsp.readFile(path.join(dir, n), 'utf8')) as LockInfo;
        mtimeMs = (await fsp.stat(path.join(dir, n))).mtimeMs;
      } catch {
        continue;
      }
      const live =
        other.host === os.hostname() ? isAlive(other.pid) : Date.now() - mtimeMs < 12 * 3600_000; // another computer: trust it for 12 hours
      if (!live) {
        await fsp.rm(path.join(dir, n), { force: true });
        continue;
      }
      if (kind === 'exclusive' || other.kind === 'exclusive') {
        await release();
        throw new RepoBusyError(`${other.what} on ${other.host} (started ${other.startedAt})`);
      }
    }
    return release;
  }
}
