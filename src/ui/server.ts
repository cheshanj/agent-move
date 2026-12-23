/**
 * Local web app for agent-move. `agent-move` (no command) or `agent-move ui` starts this server on
 * 127.0.0.1, opens the browser, and drives the same engine the CLI uses.
 *
 * Safety: the server only listens on loopback, checks the Host header (DNS rebinding), and every API
 * call must carry the per-run token that is only in the URL we open.
 */
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { detect } from '../detect.js';
import { DEV_LABELS, findDevSetup } from '../devsetup.js';
import { exportBundle } from '../export.js';
import { AgentsRunningError, NotEnoughSpaceError, checkVaultPassword, importBundle } from '../import.js';
import { VaultPasswordError, checkPassword, generatePassword } from '../vault.js';
import { findRunningAgents } from '../processes.js';
import type { Locations } from '../locations.js';
import type { ProgressEvent } from '../progress.js';
import { deleteBackup, listBackups, restoreBackup } from '../restore.js';
import { localDate, sizeOf } from '../fsutil.js';
import type { Mapping } from '../rewrite.js';
import { VERSION } from '../version.js';
import { changeRepoPassword, initRepo, openRepo, RepoBusyError, RepoPasswordError } from '../snapshot/repo.js';
import { exportFromSnapshot, latestSnapshot, listSnapshots, prune, rememberedRepo, rememberRepo, restorePaths, restoreSnapshot, snapshotFiles, takeSnapshot, verify } from '../snapshot/snapshot.js';

const here = path.dirname(fileURLToPath(import.meta.url));
/** Static files live in <package>/ui; this file compiles to <package>/dist/src/ui/server.js. */
const STATIC_DIR = path.resolve(here, '..', '..', '..', 'ui');
const BUNDLE_EXT = '.agentmove.tgz';

export interface UiOptions {
  loc: Locations;
  port?: number;
  /** Open the browser (default true). */
  open?: boolean;
  /** Stop on its own once the page has been closed for this long. 0 keeps running. Default 60 s. */
  idleExitMs?: number;
  log?: (msg: string) => void;
}

export interface UiServer {
  url: string;
  token: string;
  port: number;
  close(): Promise<void>;
  /** Resolves when the server stops (closed, or the page went away). */
  done: Promise<void>;
}

type Job = {
  id: string;
  kind: string;
  detail?: string;
  startedAt: number;
  lastAt: number;
  events: ProgressEvent[];
  result?: unknown;
  error?: string;
  finished: boolean;
  listeners: Set<http.ServerResponse>;
  abort: AbortController;
  /** Settles once the job has finished, including any rollback after a cancel. */
  promise?: Promise<void>;
  failure?: { message: string; name: string; running?: unknown; needed?: number; free?: number };
};

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
};

export function defaultBundleName(d = new Date()): string {
  return `agent-move-${os.hostname().replace(/[^A-Za-z0-9_-]/g, '')}-${localDate(d)}${BUNDLE_EXT}`;
}

/** `name.agentmove.tgz`, or `name-2.agentmove.tgz` and so on if that is taken. Never overwrites. */
export async function uniquePath(p: string): Promise<string> {
  const base = p.endsWith(BUNDLE_EXT) ? p.slice(0, -BUNDLE_EXT.length) : p;
  const ext = p.endsWith(BUNDLE_EXT) ? BUNDLE_EXT : '';
  for (let i = 1; ; i++) {
    const candidate = i === 1 ? p : `${base}-${i}${ext}`;
    try {
      await fsp.access(candidate);
    } catch {
      return candidate;
    }
  }
}

/** Free bytes on the drive that holds `p` (or its nearest existing parent). Null if unknown. */
export async function freeBytes(p: string): Promise<number | null> {
  const statfs = (fsp as unknown as { statfs?: (p: string) => Promise<{ bavail: number; bsize: number }> }).statfs;
  if (!statfs) return null;
  let dir = p;
  for (;;) {
    try {
      const s = await statfs(dir);
      return Number(s.bavail) * Number(s.bsize);
    } catch {
      const up = path.dirname(dir);
      if (up === dir) return null;
      dir = up;
    }
  }
}

async function sizeOfPacks(dir: string): Promise<number> {
  let total = 0;
  for (const d of await fsp.readdir(path.join(dir, 'packs')).catch(() => [] as string[]))
    for (const f of await fsp.readdir(path.join(dir, 'packs', d)).catch(() => [] as string[]))
      total += (await fsp.stat(path.join(dir, 'packs', d, f)).catch(() => ({ size: 0 }))).size;
  return total;
}

/** The remembered backup folder's newest snapshot; a drive that doesn't answer counts as not connected. */
async function repoStatus(dir: string | undefined) {
  if (!dir) return null;
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<null>((r) => (timer = setTimeout(() => r(null), 2000)));
  const s = await Promise.race([latestSnapshot(dir), late]);
  clearTimeout(timer);
  return { dir, connected: !!s, count: s?.count ?? 0, lastAt: s?.lastAt ?? null };
}

async function findBundles(dirs: string[]): Promise<{ path: string; size: number; mtime: string }[]> {
  const out: { path: string; size: number; mtime: string }[] = [];
  for (const dir of new Set(dirs)) {
    let names: string[] = [];
    try {
      names = await fsp.readdir(dir);
    } catch {
      continue;
    }
    for (const n of names) {
      if (!n.endsWith(BUNDLE_EXT)) continue;
      try {
        const st = await fsp.stat(path.join(dir, n));
        if (st.isFile()) out.push({ path: path.join(dir, n), size: st.size, mtime: st.mtime.toISOString() });
      } catch {
        /* gone */
      }
    }
  }
  return out.sort((a, b) => b.mtime.localeCompare(a.mtime)).slice(0, 5);
}

function expandHome(p: string, home: string): string {
  return p === '~' || p.startsWith('~/') || p.startsWith('~\\') ? path.join(home, p.slice(1)) : p;
}

export function openInBrowser(url: string): void {
  const [cmd, args] =
    process.platform === 'darwin'
      ? ['open', [url]]
      : process.platform === 'win32'
        ? ['cmd', ['/c', 'start', '""', url.replace(/&/g, '^&')]]
        : ['xdg-open', [url]];
  try {
    spawn(cmd, args as string[], { stdio: 'ignore', detached: true }).on('error', () => {}).unref();
  } catch {
    /* the URL is printed too */
  }
}

function reveal(p: string): void {
  const [cmd, args] =
    process.platform === 'darwin'
      ? ['open', ['-R', p]]
      : process.platform === 'win32'
        ? ['explorer', [`/select,${p}`]]
        : ['xdg-open', [path.dirname(p)]];
  try {
    spawn(cmd, args as string[], { stdio: 'ignore', detached: true }).on('error', () => {}).unref();
  } catch {
    /* ignore */
  }
}

class HttpError extends Error {
  constructor(
    public status: number,
    message: string,
    public extra?: Record<string, unknown>,
  ) {
    super(message);
  }
}

/** What the page shows for a job it did not start, e.g. after a refresh. */
const JOB_LABELS: Record<string, string> = {
  export: 'Saving the file',
  import: 'Importing',
  snapshot: 'Taking a snapshot',
  verify: 'Checking the backups',
  prune: 'Cleaning up old snapshots',
  restore: 'Restoring a snapshot',
  files: 'Copying files out of a snapshot',
  save: 'Saving a snapshot as a move file',
};

async function readJson(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > 1_000_000) throw new HttpError(413, 'Request too large.');
    chunks.push(c as Buffer);
  }
  if (!size) return {};
  try {
    const v = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    return v && typeof v === 'object' ? (v as Record<string, unknown>) : {};
  } catch {
    throw new HttpError(400, 'Request body is not JSON.');
  }
}

const str = (v: unknown, name: string): string => {
  if (typeof v !== 'string' || !v.trim()) throw new HttpError(400, `Missing ${name}.`);
  return v.trim();
};
/** A password, exactly as typed: spaces at its ends are part of it. */
const secret = (v: unknown, name = 'password'): string => {
  if (typeof v !== 'string' || !v) throw new HttpError(400, `Missing ${name}.`);
  return v;
};
const bool = (v: unknown, dflt: boolean) => (typeof v === 'boolean' ? v : dflt);

export async function startUi(opts: UiOptions): Promise<UiServer> {
  const { loc } = opts;
  const log = opts.log ?? (() => {});
  const token = crypto.randomBytes(18).toString('base64url');
  const jobs = new Map<string, Job>();
  const uploads = new Set<string>();
  const uploadDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'agent-move-ui-'));
  let busy = false;
  let port = 0;

  // Presence: the page keeps one event stream open. When none has been open for idleExitMs, stop.
  const idleExitMs = opts.idleExitMs ?? 60_000;
  const presence = new Set<http.ServerResponse>();
  let idleTimer: NodeJS.Timeout | undefined;
  let resolveDone!: () => void;
  const done = new Promise<void>((r) => (resolveDone = r));
  const armIdle = () => {
    clearTimeout(idleTimer);
    if (idleExitMs > 0 && presence.size === 0 && !busy)
      idleTimer = setTimeout(() => {
        log('The agent-move window was closed. Stopping.');
        void close();
      }, idleExitMs);
  };

  const downloads = path.join(loc.home, 'Downloads');
  const defaultOutDir = fs.existsSync(downloads) ? downloads : loc.home;

  /** The running job, as the page needs it to show it again. */
  function jobInfo(job: Job) {
    return { id: job.id, kind: job.kind, title: JOB_LABELS[job.kind] ?? 'Working', detail: job.detail, startedAt: job.startedAt, lastAt: job.lastAt, last: job.events[job.events.length - 1] ?? null };
  }
  function busyError(): HttpError {
    const a = active && !active.finished ? active : undefined;
    if (!a) return new HttpError(409, 'Another job is still running. Try again in a moment.');
    return new HttpError(409, `Something is already running (${(JOB_LABELS[a.kind] ?? 'a job').toLowerCase()}). Wait for it to finish or cancel it first.`, { job: jobInfo(a) });
  }
  let active: Job | undefined;

  function startJob(kind: string, run: (onProgress: (e: ProgressEvent) => void, signal: AbortSignal) => Promise<unknown>, detail?: string): string {
    if (busy) throw busyError();
    busy = true;
    const now = Date.now();
    const job: Job = { id: crypto.randomBytes(8).toString('hex'), kind, detail, startedAt: now, lastAt: now, events: [], finished: false, listeners: new Set(), abort: new AbortController() };
    jobs.set(job.id, job);
    active = job;
    const send = (type: string, data: unknown) => {
      for (const l of job.listeners) l.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);
    };
    job.promise = run((e) => {
      job.lastAt = Date.now();
      job.events.push(e);
      if (job.events.length > 50) job.events.splice(0, job.events.length - 50);
      send('progress', e);
    }, job.abort.signal).then(
      (result) => {
        job.result = result;
        job.finished = true;
        send('done', result);
      },
      (err: unknown) => {
        job.error = err instanceof Error ? err.message : String(err);
        job.failure = {
          message: job.error,
          name: job.abort.signal.aborted ? 'AbortError' : err instanceof Error ? err.name : 'Error',
          ...(err instanceof AgentsRunningError ? { running: err.running } : {}),
          ...(err instanceof NotEnoughSpaceError ? { needed: err.needed, free: err.free } : {}),
        };
        job.finished = true;
        send('failed', job.failure);
      },
    ).finally(() => {
      busy = false;
      for (const l of job.listeners) l.end();
      job.listeners.clear();
      armIdle();
    });
    return job.id;
  }

  function bundlePath(v: unknown): string {
    const p = path.resolve(expandHome(str(v, 'file'), loc.home));
    if (!uploads.has(p) && !p.endsWith(BUNDLE_EXT) && !p.endsWith('.tgz'))
      throw new HttpError(400, `That isn't an agent-move file. It should end in ${BUNDLE_EXT}.`);
    return p;
  }

  function repoDir(b: Record<string, unknown>): string {
    return path.resolve(expandHome(str(b.dir, 'backup folder'), loc.home));
  }

  /**
   * Opens the backup folder; use the returned `password` from there on. A password is taken as typed,
   * but folders made by versions up to 0.3.0 were given one without the spaces around it.
   */
  async function openRepoOr400(dir: string, b: Record<string, unknown>) {
    const typed = secret(b.password);
    try {
      return await openRepo(dir, typed).catch((e: unknown) => {
        if (e instanceof RepoPasswordError && typed.trim() !== typed) return openRepo(dir, typed.trim());
        throw e;
      });
    } catch (e) {
      if (e instanceof RepoPasswordError) throw new HttpError(400, "That password doesn't open this backup folder.");
      if (e instanceof RepoBusyError) throw new HttpError(409, e.message);
      throw new HttpError(400, (e as Error).message);
    }
  }

  function parseMaps(v: unknown): Mapping[] {
    if (!Array.isArray(v)) return [];
    return v
      .filter((m): m is { from: string; to: string } => !!m && typeof m.from === 'string' && typeof m.to === 'string')
      .filter((m) => m.from.trim() && m.to.trim())
      .map((m) => ({ from: m.from.trim(), to: path.resolve(expandHome(m.to.trim(), loc.home)) }));
  }

  const api: Record<string, (body: Record<string, unknown>) => Promise<unknown>> = {
    'GET /api/state': async () => {
      // Side by side: on Windows the process list alone can take a second or more.
      const repo = await rememberedRepo(loc.home);
      const [detected, devSetup, defaultOut, free, bundles, backups, running, lastSnapshot] = await Promise.all([
        detect(loc),
        findDevSetup(loc.home),
        uniquePath(path.join(defaultOutDir, defaultBundleName())),
        freeBytes(defaultOutDir),
        findBundles([downloads, process.cwd(), loc.home, path.join(loc.home, 'Desktop')]),
        listBackups(loc),
        findRunningAgents(),
        repoStatus(repo),
      ]);
      return {
        version: VERSION,
        platform: process.platform,
        sep: path.sep,
        home: loc.home,
        locations: loc,
        detect: detected,
        devSetup: devSetup.map((d) => ({
          id: d.id,
          label: DEV_LABELS[d.id],
          files: d.files.filter((f) => !f.vaultOnly).length,
          keys: d.files.filter((f) => f.vaultOnly).length,
          extensions: d.extensions?.length ?? 0,
        })),
        defaultOut,
        freeBytes: free,
        bundles,
        backups: backups.slice(0, 5),
        running,
        activeJob: active && !active.finished ? jobInfo(active) : null,
        repo: repo ?? null,
        lastSnapshot,
        repoSuggestion: process.platform === 'win32' && fs.existsSync('E:\\') ? 'E:\\agent-move-repo' : path.join(loc.home, 'agent-move-repo'),
      };
    },

    // ---- Snapshots (backup folder) ----
    'POST /api/repo/init': async (b) => {
      const dir = repoDir(b);
      const password = secret(b.password);
      try {
        checkPassword(password);
        await initRepo(dir, password);
      } catch (e) {
        throw new HttpError(400, (e as Error).message);
      }
      await rememberRepo(loc.home, dir);
      return { dir, snapshots: [] };
    },
    'POST /api/repo/open': async (b) => {
      const dir = repoDir(b);
      const repo = await openRepoOr400(dir, b);
      await rememberRepo(loc.home, dir);
      return { dir, snapshots: (await listSnapshots(repo)).reverse(), packBytes: await sizeOfPacks(repo.dir), running: await findRunningAgents() };
    },
    'POST /api/repo/snapshot': async (b) => {
      const dir = repoDir(b);
      const { password } = await openRepoOr400(dir, b);
      return {
        job: startJob('snapshot', async (onProgress, signal) => {
          const r = await takeSnapshot(dir, loc, { password, logins: bool(b.logins, true), dev: bool(b.dev, true), onProgress, signal, log });
          return { id: r.id, stats: r.stats, warnings: r.warnings };
        }),
      };
    },
    'POST /api/repo/verify': async (b) => {
      const dir = repoDir(b);
      const { password } = await openRepoOr400(dir, b);
      return { job: startJob('verify', (onProgress, signal) => verify(dir, { password, full: bool(b.full, true), onProgress, signal })) };
    },
    'POST /api/repo/prune': async (b) => {
      const dir = repoDir(b);
      const { password } = await openRepoOr400(dir, b);
      return { job: startJob('prune', async (_p, signal) => prune(dir, { password, log, signal })) };
    },
    /** Where a snapshot's projects would go on this computer. Writes nothing. */
    'POST /api/repo/plan': async (b) => {
      const dir = repoDir(b);
      const id = str(b.id, 'snapshot');
      const { password } = await openRepoOr400(dir, b);
      const r = await restoreSnapshot(dir, id, loc, { password, maps: parseMaps(b.maps), dryRun: true, backup: true, claude: true, codex: true });
      const [free, running] = await Promise.all([freeBytes(loc.home), findRunningAgents()]);
      return { snapshot: r.snapshot, plan: r.plan, freeBytes: free, running };
    },
    /** The files in a snapshot, for picking a few to copy out. */
    'POST /api/repo/files': async (b) => snapshotFiles(await openRepoOr400(repoDir(b), b), str(b.id, 'snapshot')),
    /** Copy some files of a snapshot into a new folder. Nothing in use is touched. */
    'POST /api/repo/restore-files': async (b) => {
      const dir = repoDir(b);
      const id = str(b.id, 'snapshot');
      const paths = Array.isArray(b.paths) ? b.paths.filter((p): p is string => typeof p === 'string' && !!p.trim()) : [];
      if (!paths.length) throw new HttpError(400, 'Pick at least one file or folder.');
      const parent = path.resolve(expandHome(str(b.to, 'folder'), loc.home));
      const { password } = await openRepoOr400(dir, b);
      const to = await uniquePath(path.join(parent, `agent-move-restored-${id.slice(0, 8)}`));
      return {
        to,
        job: startJob('files', async (onProgress, signal) => {
          await fsp.mkdir(parent, { recursive: true });
          await fsp.mkdir(to); // new, so a copy that stops half-way can be removed whole
          try {
            const r = await restorePaths(dir, id, paths, to, { password, onProgress, signal });
            return { to, count: r.written.length };
          } catch (e) {
            await fsp.rm(to, { recursive: true, force: true }).catch(() => {});
            throw e;
          }
        }, to),
      };
    },
    /** Change the backup folder's password. Only its key file changes, not the backups. */
    'POST /api/repo/password': async (b) => {
      if (busy) throw busyError();
      const dir = repoDir(b);
      const next = secret(b.newPassword, 'new password');
      const { password } = await openRepoOr400(dir, b);
      try {
        await changeRepoPassword(dir, password, next);
      } catch (e) {
        throw new HttpError(400, (e as Error).message);
      }
      return { ok: true };
    },
    /** A snapshot as one move file, like the one "Move from this computer" makes. */
    'POST /api/repo/save': async (b) => {
      const dir = repoDir(b);
      const id = str(b.id, 'snapshot');
      const parent = path.resolve(expandHome(str(b.to, 'folder'), loc.home));
      const { password } = await openRepoOr400(dir, b);
      const out = await uniquePath(path.join(parent, `agent-move-snapshot-${id.slice(0, 8)}${BUNDLE_EXT}`));
      return {
        out,
        job: startJob('save', async (onProgress, signal) => {
          const r = await exportFromSnapshot(dir, id, out, { password, onProgress, signal });
          return { out: r.out, bytes: (await fsp.stat(r.out)).size };
        }, out),
      };
    },
    'POST /api/repo/restore': async (b) => {
      const dir = repoDir(b);
      const id = str(b.id, 'snapshot');
      const maps = parseMaps(b.maps);
      const { password } = await openRepoOr400(dir, b);
      return {
        job: startJob('restore', async (onProgress, signal) => {
          const r = await restoreSnapshot(dir, id, loc, {
            password, maps, dryRun: false, backup: true, claude: true, codex: true, dev: bool(b.dev, true),
            replace: bool(b.replace, false), installExtensions: bool(b.installExtensions, false),
            allowRunning: bool(b.allowRunning, false), onProgress, signal, log,
          });
          return { snapshot: r.snapshot, backupDir: r.backupDir, backedUp: r.backedUp, filesWritten: r.filesWritten, warnings: r.warnings, fromVault: r.fromVault };
        }),
      };
    },

    'POST /api/export': async (b) => {
      let out = path.resolve(expandHome(str(b.out, 'save location'), loc.home));
      // A folder (e.g. a USB drive root) gets the usual file name inside it.
      if ((await fsp.stat(out).catch(() => null))?.isDirectory()) out = path.join(out, defaultBundleName());
      if (!out.endsWith(BUNDLE_EXT)) out += BUNDLE_EXT;
      out = await uniquePath(out);
      const claude = bool(b.claude, true);
      const codex = bool(b.codex, true);
      if (!claude && !codex) throw new HttpError(400, 'Pick Claude Code, Codex or both.');
      const history = bool(b.history, true);
      const dev = bool(b.dev, true);
      // Keys and sign-ins: left out (default), locked in a password vault, or copied as plain text.
      const secrets = b.secrets === 'vault' || b.secrets === 'plain' ? b.secrets : bool(b.keepSecrets, false) ? 'plain' : 'leave';
      const keepSecrets = secrets === 'plain';
      let vault: { password: string; logins: boolean; secretFiles: boolean } | undefined;
      if (secrets === 'vault') {
        const password = typeof b.password === 'string' ? b.password : '';
        try {
          checkPassword(password);
        } catch (e) {
          throw new HttpError(400, (e as Error).message);
        }
        vault = { password, logins: bool(b.logins, true), secretFiles: bool(b.secretFiles, false) };
      }
      return {
        out,
        job: startJob('export', async (onProgress, signal) => {
          await fsp.mkdir(path.dirname(out), { recursive: true });
          const res = await exportBundle(loc, { out, claude, codex, history, keepSecrets, dev, ...(vault ? { vault } : {}), onProgress, signal, log });
          const st = await fsp.stat(res.out);
          return { out: res.out, bytes: st.size, manifest: res.manifest, skipped: res.skipped };
        }, out),
      };
    },

    /** Read a bundle and work out where everything would go. Writes nothing. */
    'POST /api/plan': async (b) => {
      const file = bundlePath(b.file);
      const res = await importBundle(file, loc, {
        maps: parseMaps(b.maps),
        dryRun: true,
        backup: true,
        claude: bool(b.claude, true),
        codex: bool(b.codex, true),
      });
      const st = await fsp.stat(file);
      return { file, bytes: st.size, plan: res.plan, freeBytes: await freeBytes(loc.home), running: await findRunningAgents() };
    },

    'POST /api/generate-password': async () => ({ password: generatePassword() }),

    'POST /api/import': async (b) => {
      const file = bundlePath(b.file);
      const maps = parseMaps(b.maps);
      const claude = bool(b.claude, true);
      const codex = bool(b.codex, true);
      const allowRunning = bool(b.allowRunning, false);
      const dev = bool(b.dev, true);
      const installExtensions = bool(b.installExtensions, false);
      const replace = bool(b.replace, false);
      const vaultPassword = typeof b.vaultPassword === 'string' && b.vaultPassword ? b.vaultPassword : undefined;
      // Check the password up front (the vault is stored first, so this is quick).
      if (vaultPassword) {
        try {
          await checkVaultPassword(file, vaultPassword);
        } catch (e) {
          throw new HttpError(400, e instanceof VaultPasswordError ? "That password doesn't open the vault. Check it and try again, or leave it empty to import without your keys." : (e as Error).message);
        }
      }
      return {
        job: startJob('import', async (onProgress, signal) => {
          const res = await importBundle(file, loc, { maps, dryRun: false, backup: true, claude, codex, dev, installExtensions, replace, allowRunning, onProgress, signal, log, ...(vaultPassword ? { vaultPassword } : {}) });
          return { backupDir: res.backupDir, backedUp: res.backedUp, filesWritten: res.filesWritten, plan: res.plan, file, warnings: res.warnings, fromVault: res.fromVault, extensionsInstalled: res.extensionsInstalled ?? [] };
        }),
      };
    },

    // Folder picker: the browser can't show a native folder dialog for a local path, so the page
    // browses folders through this. Read-only, loopback and token-checked like the rest.
    'POST /api/dirs': async (b) => {
      const want = typeof b.path === 'string' && b.path.trim() ? path.resolve(expandHome(b.path.trim(), loc.home)) : loc.home;
      // Start from the nearest folder that exists (e.g. a save path that isn't made yet).
      let dir = want;
      while (!(await fsp.stat(dir).then((st) => st.isDirectory(), () => false))) {
        const up = path.dirname(dir);
        if (up === dir) {
          dir = loc.home;
          break;
        }
        dir = up;
      }
      let names: fs.Dirent[];
      try {
        names = await fsp.readdir(dir, { withFileTypes: true });
      } catch (e) {
        throw new HttpError(400, `Can't open ${dir}: ${(e as NodeJS.ErrnoException).code ?? (e as Error).message}`);
      }
      const dirs = names
        .filter((d) => (d.isDirectory() || d.isSymbolicLink()) && !d.name.startsWith('.') && !d.name.startsWith('$'))
        .map((d) => d.name)
        .sort((x, y) => x.localeCompare(y, undefined, { sensitivity: 'base', numeric: true }))
        .slice(0, 2000)
        .map((name) => ({ name, path: path.join(dir, name) }));
      const roots =
        process.platform === 'win32'
          ? 'CDEFGHIJKLMNOPQRSTUVWXYZ'.split('').map((l) => `${l}:\\`).filter((r) => fs.existsSync(r))
          : ['/'];
      const places = [
        { name: 'Home', path: loc.home },
        ...['Desktop', 'Documents', 'Downloads'].map((n) => ({ name: n, path: path.join(loc.home, n) })).filter((p) => fs.existsSync(p.path)),
        ...roots.map((r) => ({ name: r, path: r })),
      ];
      const parent = path.dirname(dir) === dir ? null : path.dirname(dir);
      return { path: dir, parent, dirs, places, sep: path.sep };
    },

    'POST /api/exists': async (b) => {
      const p = path.resolve(expandHome(str(b.path, 'path'), loc.home));
      try {
        return { path: p, exists: (await fsp.stat(p)).isDirectory() };
      } catch {
        return { path: p, exists: false };
      }
    },

    /** Every copy made before an import or restore, with the space it takes. */
    'GET /api/backups': async () => {
      const out = [];
      for (const b of await listBackups(loc)) out.push({ ...b, bytes: await sizeOf(b.dir) });
      return { backups: out };
    },
    'POST /api/backups/delete': async (b) => {
      if (busy) throw busyError();
      const dir = path.resolve(str(b.dir, 'backup'));
      busy = true;
      try {
        await deleteBackup(loc, dir);
      } catch (e) {
        throw new HttpError(400, (e as Error).message);
      } finally {
        busy = false;
        armIdle();
      }
      return { deleted: dir };
    },

    'POST /api/undo': async (b) => {
      if (busy) throw busyError();
      const dir = path.resolve(str(b.dir, 'backup'));
      busy = true; // before the checks below, which take a moment: a second click must not start a second undo
      try {
        const known = (await listBackups(loc)).some((e) => path.resolve(e.dir) === dir);
        if (!known) throw new HttpError(400, 'That backup is not in ~/.agent-move-backups.');
        if (!bool(b.allowRunning, false)) {
          const running = await findRunningAgents({ strict: true });
          if (running.length) throw new HttpError(409, 'Close Claude Code and Codex before undoing, so none of their files are in use.');
        }
        return await restoreBackup(dir);
      } finally {
        busy = false;
        armIdle();
      }
    },

    'POST /api/reveal': async (b) => {
      reveal(path.resolve(str(b.path, 'path')));
      return { ok: true };
    },

    'POST /api/delete-bundle': async (b) => {
      const p = bundlePath(b.file);
      if (!p.endsWith(BUNDLE_EXT) && !uploads.has(p)) throw new HttpError(400, 'Only agent-move files can be deleted here.');
      await fsp.rm(p, { force: true });
      return { deleted: p };
    },

    'POST /api/quit': async () => {
      // Quitting mid-import would leave a half-written profile; cancel first (which rolls back).
      if (busy) throw busyError();
      setTimeout(() => void close(), 50);
      return { ok: true };
    },
  };

  async function handleUpload(req: http.IncomingMessage, url: URL): Promise<unknown> {
    const name = path.basename(url.searchParams.get('name') || 'bundle.tgz').replace(/[^\w.-]/g, '_');
    const dest = path.join(uploadDir, `${crypto.randomBytes(4).toString('hex')}-${name}`);
    // Stop before an upload fills the drive (bundles with history can be many GB).
    const free = await freeBytes(uploadDir);
    const limit = free === null ? Infinity : free - 512 * 1024 * 1024;
    const declared = Number(req.headers['content-length'] ?? 0);
    if (declared > limit) throw new HttpError(413, `Not enough free space for this file (${Math.round(Math.max(free ?? 0, 0) / 1048576)} MB free). Pick it from its folder instead of uploading.`);
    let received = 0;
    try {
      await new Promise<void>((resolve, reject) => {
        const ws = fs.createWriteStream(dest);
        req.on('data', (c: Buffer) => {
          received += c.length;
          if (received > limit) {
            req.unpipe(ws);
            ws.destroy();
            reject(new HttpError(413, 'Not enough free space for this file. Pick it from its folder instead of uploading.'));
          }
        });
        req.pipe(ws);
        ws.on('finish', resolve);
        ws.on('error', reject);
        req.on('error', reject);
        req.on('aborted', () => reject(new HttpError(400, 'The upload was interrupted.')));
      });
    } catch (e) {
      await fsp.rm(dest, { force: true }).catch(() => {});
      throw e;
    }
    uploads.add(dest);
    return { file: dest, name };
  }

  function sendJson(res: http.ServerResponse, status: number, data: unknown) {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    res.end(JSON.stringify(data));
  }

  async function serveStatic(res: http.ServerResponse, pathname: string) {
    let rel = 'index.html';
    try {
      if (pathname !== '/') rel = decodeURIComponent(pathname.slice(1));
    } catch {
      return sendJson(res, 404, { error: 'Not found.' }); // a stray "%"
    }
    const file = path.resolve(STATIC_DIR, rel);
    if (!file.startsWith(STATIC_DIR + path.sep)) return sendJson(res, 404, { error: 'Not found.' });
    try {
      const data = await fsp.readFile(file);
      res.writeHead(200, {
        'content-type': MIME[path.extname(file)] ?? 'application/octet-stream',
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
        ...(file.endsWith('.html')
          ? {
              'content-security-policy':
                "default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self'; font-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'",
              'referrer-policy': 'no-referrer',
            }
          : {}),
      });
      res.end(data);
    } catch {
      sendJson(res, 404, { error: 'Not found.' });
    }
  }

  const server = http.createServer(async (req, res) => {
    try {
      const host = req.headers.host ?? '';
      if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) {
        res.writeHead(421).end();
        return;
      }
      const url = new URL(req.url ?? '/', `http://${host}`);
      if (!url.pathname.startsWith('/api/')) {
        if (req.method !== 'GET') return sendJson(res, 405, { error: 'Method not allowed.' });
        return await serveStatic(res, url.pathname);
      }
      const given = req.headers['x-agent-move-token'] ?? url.searchParams.get('t');
      if (given !== token) return sendJson(res, 403, { error: 'This page was opened by an older agent-move run. Run agent-move again.' });

      if (req.method === 'GET' && url.pathname === '/api/presence') {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
        res.write(': hi\n\n');
        presence.add(res);
        clearTimeout(idleTimer);
        const ping = setInterval(() => res.write(': ping\n\n'), 15_000);
        req.on('close', () => {
          clearInterval(ping);
          presence.delete(res);
          armIdle();
        });
        return;
      }
      const jm = /^\/api\/jobs\/([0-9a-f]+)$/.exec(url.pathname);
      if (req.method === 'GET' && jm) {
        const job = jobs.get(jm[1]!);
        if (!job) return sendJson(res, 404, { error: 'No such job.' });
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
        const last = job.events[job.events.length - 1];
        if (last) res.write(`event: progress\ndata: ${JSON.stringify(last)}\n\n`);
        if (job.finished) {
          res.write(job.error ? `event: failed\ndata: ${JSON.stringify(job.failure)}\n\n` : `event: done\ndata: ${JSON.stringify(job.result)}\n\n`);
          res.end();
          return;
        }
        job.listeners.add(res);
        req.on('close', () => job.listeners.delete(res));
        return;
      }
      const cm = /^\/api\/jobs\/([0-9a-f]+)\/cancel$/.exec(url.pathname);
      if (req.method === 'POST' && cm) {
        const job = jobs.get(cm[1]!);
        if (!job) return sendJson(res, 404, { error: 'No such job.' });
        if (!job.finished) job.abort.abort();
        return sendJson(res, 200, { ok: true });
      }
      if (req.method === 'POST' && url.pathname === '/api/upload') return sendJson(res, 200, await handleUpload(req, url));

      const handler = api[`${req.method} ${url.pathname}`];
      if (!handler) return sendJson(res, 404, { error: 'Not found.' });
      const body = req.method === 'POST' ? await readJson(req) : {};
      sendJson(res, 200, await handler(body));
    } catch (err) {
      if (res.headersSent) return void res.end();
      const status = err instanceof HttpError ? err.status : 500;
      sendJson(res, status, { error: err instanceof Error ? err.message : String(err), ...(err instanceof HttpError ? err.extra : {}) });
    }
  });

  await new Promise<void>((resolve, reject) => {
    const tryListen = (p: number, fallback: boolean) => {
      server.once('error', (e: NodeJS.ErrnoException) => {
        if (fallback && e.code === 'EADDRINUSE') tryListen(0, false);
        else reject(e);
      });
      server.listen(p, '127.0.0.1', () => resolve());
    };
    tryListen(opts.port ?? 4317, opts.port === undefined);
  });
  port = (server.address() as { port: number }).port;
  const url = `http://127.0.0.1:${port}/#t=${token}`;

  let closed = false;
  async function close() {
    if (closed) return;
    closed = true;
    clearTimeout(idleTimer);
    // A running import is cancelled and allowed to roll back (and an export to remove its partial
    // file) before the process can exit; otherwise a half-written profile would be left behind.
    const running = [...jobs.values()].filter((j) => !j.finished);
    for (const j of running) j.abort.abort();
    await Promise.all(running.map((j) => j.promise?.catch(() => {})));
    for (const r of presence) r.end();
    for (const j of jobs.values()) for (const l of j.listeners) l.end();
    server.closeAllConnections?.();
    await new Promise<void>((r) => server.close(() => r()));
    await fsp.rm(uploadDir, { recursive: true, force: true });
    resolveDone();
  }

  if (opts.open !== false) openInBrowser(url);
  // If the browser never connects (e.g. no browser on this machine), keep running: the URL is printed.
  return { url, token, port, close, done };
}
