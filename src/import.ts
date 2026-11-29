import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import * as tar from 'tar';
import fs from 'node:fs';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { parse as parseToml } from 'smol-toml';
import { copyFile, exists, sha256File, sizeOf, transformJsonl, walk, writeFile, timestamp } from './fsutil.js';
import { remapDbPaths } from './sqlite.js';
import { findRunningAgents, type RunningAgent } from './processes.js';
import { restoreBackup } from './restore.js';
import type { Locations } from './locations.js';
import { FORMAT_VERSION, type Manifest } from './manifest.js';
import { PathRewriter, currentStyle, type Mapping } from './rewrite.js';
import {
  CLAUDE_EXCLUDE_TOP,
  CODEX_EXCLUDE_TOP,
  encodeClaudeProjectDir,
  isMachineLocalClaudeKey,
  isSqliteFile,
  shouldSkip,
  windowsNameProblem,
} from './rules.js';
import { throttle, type ProgressFn } from './progress.js';

export interface ImportOptions {
  maps: Mapping[];
  dryRun: boolean;
  backup: boolean;
  claude: boolean;
  codex: boolean;
  log?: (msg: string) => void;
  onProgress?: ProgressFn;
  /** Abort to stop. Once writing has started, the backup is restored before rejecting. */
  signal?: AbortSignal;
  /** Import even if Claude Code or Codex is running (they may overwrite or lock files). */
  allowRunning?: boolean;
}

export class AgentsRunningError extends Error {
  constructor(public readonly running: RunningAgent[]) {
    const names = [...new Set(running.map((r) => (r.tool === 'claude' ? 'Claude Code' : 'Codex')))].join(' and ');
    super(`${names} ${running.length > 1 ? 'are' : 'is'} running. Close ${running.length > 1 ? 'them' : 'it'} first, then import again.`);
    this.name = 'AgentsRunningError';
  }
}

export interface ProjectPlan {
  tool: 'claude' | 'codex';
  from: string;
  to: string;
  existsOnThisMachine: boolean;
}

export interface ImportPlan {
  manifest: Manifest;
  mappings: Mapping[];
  projects: ProjectPlan[];
  /** Claude history folders whose original path is unknown; copied under their old name. */
  unknownClaudeProjects: string[];
  targets: { claudeDir?: string; claudeJson?: string; codexDir?: string };
  /** Bundle files that can't be created on this OS (e.g. CON, trailing dot on Windows); they are skipped. */
  invalidNames: { path: string; problem: string }[];
  /** Up-front sizes for a free-space check. */
  estimate: { writeBytes: number; backupBytes: number };
}

export interface ImportResult {
  plan: ImportPlan;
  backupDir: string | null;
  filesWritten: number;
  /** Things that didn't fully work, e.g. a database whose paths could not be rewritten. */
  warnings: string[];
  /** Which targets had files that were backed up (empty when this computer had nothing yet). */
  backedUp: string[];
}

/** Unpack a bundle into a temporary folder and verify its checksums. Caller removes the folder. */
export async function unpack(
  bundle: string,
  opts: { onProgress?: ProgressFn; signal?: AbortSignal; /** Where to unpack; defaults to the OS temp folder. */ parentDir?: string } = {},
): Promise<{ dir: string; manifest: Manifest }> {
  const progress = throttle(opts.onProgress);
  const onWindows = currentStyle() === 'win32';
  const parent = opts.parentDir ?? os.tmpdir();
  // mkdir returns the first folder it created, so a failed unpack can remove only what it made.
  const createdParent = await fsp.mkdir(parent, { recursive: true });
  const dir = await fsp.mkdtemp(path.join(parent, opts.parentDir ? '.agent-move-unpack-' : 'agent-move-in-'));
  try {
    const bytesTotal = (await fsp.stat(bundle)).size;
    let bytesDone = 0;
    let entries = 0;
    progress({ phase: 'unpack', done: 0, total: bytesTotal, bytesDone, bytesTotal });
    const counter = new Transform({
      transform(chunk: Buffer, _enc, cb) {
        bytesDone += chunk.length;
        progress({ phase: 'unpack', done: bytesDone, total: bytesTotal, bytesDone, bytesTotal });
        cb(null, chunk);
      },
    });
    await pipeline(
      fs.createReadStream(bundle),
      counter,
      // Bundles can hold highly compressible files (empty DB pages), so lift tar's bomb guard.
      tar.x({
        cwd: dir,
        strict: true,
        maxDecompressionRatio: 1e9,
        onReadEntry: () => void entries++,
        // Names Windows can't create are left out here (and reported by planImport), not mangled.
        filter: (p) => !(onWindows && windowsNameProblem(p)),
      }),
      ...(opts.signal ? [{ signal: opts.signal }] : []),
    );
    let manifest: Manifest;
    try {
      manifest = JSON.parse(await fsp.readFile(path.join(dir, 'manifest.json'), 'utf8')) as Manifest;
    } catch {
      throw new Error('Not an agent-move bundle (manifest.json missing).');
    }
    if (manifest.tool !== 'agent-move') throw new Error('Not an agent-move bundle (manifest.json missing or wrong).');
    if (manifest.format > FORMAT_VERSION)
      throw new Error(`Bundle format ${manifest.format} is newer than this agent-move supports. Update agent-move.`);
    if (!manifest.files) throw new Error('This bundle has no file list to check it against. Export it again with this version of agent-move.');
    {
      const bad: string[] = [];
      for (const f of manifest.files) {
        opts.signal?.throwIfAborted();
        if (onWindows && windowsNameProblem(f.path)) continue;
        const abs = path.join(dir, ...f.path.split('/'));
        try {
          const st = await fsp.stat(abs);
          if (st.size !== f.size || (await sha256File(abs)) !== f.sha256) bad.push(f.path);
        } catch {
          bad.push(f.path);
        }
      }
      if (bad.length)
        throw new Error(`The bundle is damaged: ${bad.length} file(s) are missing or changed (first: ${bad[0]}). Copy it again from the old computer.`);
    }
    progress({ phase: 'unpack', done: bytesTotal, total: bytesTotal, bytesDone: bytesTotal, bytesTotal });
    return { dir, manifest };
  } catch (e) {
    await fsp.rm(dir, { recursive: true, force: true });
    if (createdParent) await fsp.rm(createdParent, { recursive: true, force: true });
    throw e;
  }
}

export function buildMappings(manifest: Manifest, loc: Locations, userMaps: Mapping[]): Mapping[] {
  // User maps come first so they win ties; PathRewriter sorts by length anyway.
  return [
    ...userMaps,
    { from: manifest.source.claudeDir, to: loc.claudeDir },
    { from: manifest.source.codexDir, to: loc.codexDir },
    { from: manifest.source.home, to: loc.home },
  ];
}

export async function planImport(manifest: Manifest, loc: Locations, opts: Pick<ImportOptions, 'maps' | 'claude' | 'codex'>): Promise<ImportPlan> {
  const mappings = buildMappings(manifest, loc, opts.maps);
  const rw = new PathRewriter(mappings, currentStyle());
  const projects: ProjectPlan[] = [];
  const unknownClaudeProjects: string[] = [];
  const seen = new Set<string>();
  const add = async (tool: 'claude' | 'codex', from: string) => {
    const key = `${tool}:${from}`;
    if (seen.has(key)) return;
    seen.add(key);
    const to = rw.rewrite(from);
    projects.push({ tool, from, to, existsOnThisMachine: await exists(to) });
  };
  if (opts.claude && manifest.claude) {
    for (const p of manifest.claude.projects) {
      if (p.path) await add('claude', p.path);
      else unknownClaudeProjects.push(p.dir);
    }
  }
  if (opts.codex && manifest.codex) for (const p of manifest.codex.projects) await add('codex', p);
  const invalidNames: ImportPlan['invalidNames'] = [];
  if (currentStyle() === 'win32') {
    for (const f of manifest.files ?? []) {
      const problem = windowsNameProblem(f.path);
      if (problem) invalidNames.push({ path: f.path, problem });
    }
  }
  const files = (manifest.files ?? []).filter(
    (f) => (opts.claude && f.path.startsWith('claude/')) || (opts.codex && f.path.startsWith('codex/')),
  );
  const writeBytes = files.reduce((a, f) => a + f.size, 0);
  let backupBytes = 0;
  if (opts.claude && manifest.claude) backupBytes += (await sizeOf(loc.claudeDir)) + (await sizeOf(loc.claudeJson));
  if (opts.codex && manifest.codex) backupBytes += await sizeOf(loc.codexDir);
  return {
    manifest,
    mappings,
    projects,
    unknownClaudeProjects,
    invalidNames,
    estimate: { writeBytes, backupBytes },
    targets: {
      ...(opts.claude && manifest.claude ? { claudeDir: loc.claudeDir } : {}),
      ...(opts.claude && manifest.claude?.hasClaudeJson ? { claudeJson: loc.claudeJson } : {}),
      ...(opts.codex && manifest.codex ? { codexDir: loc.codexDir } : {}),
    },
  };
}

export async function importBundle(bundle: string, loc: Locations, opts: ImportOptions): Promise<ImportResult> {
  const log = opts.log ?? (() => {});
  const progress = throttle(opts.onProgress);
  const signal = opts.signal;
  signal?.throwIfAborted();
  if (opts.dryRun) {
    // A preview needs only the manifest: read it without unpacking everything.
    const manifest = await readManifest(bundle, signal);
    const plan = await planImport(manifest, loc, opts);
    return { plan, backupDir: null, filesWritten: 0, warnings: [], backedUp: [] };
  }
  // Check what can be checked before the long unpack.
  if (!opts.allowRunning) {
    const running = await findRunningAgents();
    if (running.length) throw new AgentsRunningError(running);
  }
  await sweepStaleUnpacks(loc.home);
  // The unpacked files are at least as large as the compressed bundle.
  await requireFreeSpace(loc.home, (await fsp.stat(bundle)).size, 'unpack the bundle');
  // Unpack next to the destination (same drive), so files can be moved into place instead of copied.
  const { dir, manifest } = await unpack(bundle, { onProgress: opts.onProgress, signal, parentDir: loc.home });
  const warnings: string[] = [];
  let backupDir: string | null = null;
  const backedUp: string[] = [];
  let writing = false;
  try {
    const plan = await planImport(manifest, loc, opts);
    if (opts.dryRun) return { plan, backupDir: null, filesWritten: 0, warnings, backedUp: [] };

    signal?.throwIfAborted();

    const rw = new PathRewriter(plan.mappings, currentStyle());
    // The backup is a full copy of what is there now; make sure it fits before touching anything.
    if (opts.backup) await requireFreeSpace(loc.home, plan.estimate.backupBytes, 'back up your current files');
    if (opts.backup) {
      progress({ phase: 'backup', done: 0, total: 1 });
      backupDir = await backupTargets(loc, plan);
      progress({ phase: 'backup', done: 1, total: 1 });
      const info = JSON.parse(await fsp.readFile(path.join(backupDir, BACKUP_INFO), 'utf8')) as BackupInfo;
      backedUp.push(...info.targets.filter((t) => t.existed).map((t) => t.path));
      if (backedUp.length) log(`Backed up existing files to ${backupDir}`);
    }
    signal?.throwIfAborted();
    writing = true;

    const invalid = new Set(plan.invalidNames.map((n) => n.path));
    for (const n of plan.invalidNames) warnings.push(`Skipped ${n.path}: ${n.problem}.`);
    const sizes = new Map((manifest.files ?? []).map((f) => [f.path, f.size]));
    let filesWritten = 0;

    const writeAll = async (tool: 'claude' | 'codex', bundleRoot: string, destRoot: string, mapRel: (rel: string) => string | null) => {
      const { files } = await walk(path.join(dir, ...bundleRoot.split('/')), () => false);
      const bytesTotal = files.reduce((a, f) => a + (sizes.get(`${bundleRoot}/${f.rel}`) ?? 0), 0);
      let bytesDone = 0;
      log(`Writing ${files.length} ${tool === 'claude' ? 'Claude Code' : 'Codex'} files to ${destRoot}`);
      for (const [i, f] of files.entries()) {
        signal?.throwIfAborted();
        progress({ phase: 'write', tool, done: i, total: files.length, path: f.rel, bytesDone, bytesTotal });
        bytesDone += sizes.get(`${bundleRoot}/${f.rel}`) ?? 0;
        if (invalid.has(`${bundleRoot}/${f.rel}`)) continue;
        // A file that failed to read during export is in the archive (padded) but not in the manifest.
        if (manifest.files && !sizes.has(`${bundleRoot}/${f.rel}`)) {
          warnings.push(`Skipped ${bundleRoot}/${f.rel}: it could not be read completely on the old computer.`);
          continue;
        }
        // Never write login files or other excluded content, even if a bundle carries them.
        if (shouldSkip(f.rel, tool === 'claude' ? CLAUDE_EXCLUDE_TOP : CODEX_EXCLUDE_TOP, false)) {
          warnings.push(`Skipped ${bundleRoot}/${f.rel}: agent-move never imports this kind of file.`);
          continue;
        }
        const rel = mapRel(f.rel);
        if (rel === null) continue;
        const w = await writeTransformed(f.abs, path.join(destRoot, ...rel.split('/')), rw, true);
        if (w) warnings.push(`${tool === 'claude' ? '~/.claude' : '~/.codex'}/${rel}: ${w}`);
        filesWritten++;
      }
      progress({ phase: 'write', tool, done: files.length, total: files.length, bytesDone: bytesTotal, bytesTotal });
    };

    // ---- Claude Code ----
    if (plan.targets.claudeDir) {
      const dirMap = new Map<string, string>();
      for (const p of manifest.claude!.projects) {
        if (p.path) dirMap.set(p.dir, encodeClaudeProjectDir(rw.rewrite(p.path)));
      }
      await writeAll('claude', 'claude/config', loc.claudeDir, (rel) => {
        // The state file is merged separately below so this machine's login is kept.
        if (path.resolve(loc.claudeDir, ...rel.split('/')) === path.resolve(loc.claudeJson)) return null;
        const m = /^projects\/([^/]+)(\/.*)$/.exec(rel);
        return m && dirMap.has(m[1]!) ? `projects/${dirMap.get(m[1]!)}${m[2]}` : rel;
      });
    }
    if (plan.targets.claudeJson) {
      const incoming = JSON.parse(await fsp.readFile(path.join(dir, 'claude', 'claude.json'), 'utf8')) as Record<string, unknown>;
      const rewritten = rw.rewriteJson(incoming, true) as Record<string, unknown>;
      // Claude Code on Windows keys projects as "C:/Users/x/app"; keep that form whatever the source was.
      if (currentStyle() === 'win32' && rewritten.projects && typeof rewritten.projects === 'object') {
        rewritten.projects = Object.fromEntries(
          Object.entries(rewritten.projects as Record<string, unknown>).map(([k, v]) => [/^[A-Za-z]:[\\/]/.test(k) ? k.replace(/\\/g, '/') : k, v]),
        );
      }
      let existing: Record<string, unknown> = {};
      if (await exists(loc.claudeJson)) {
        try {
          existing = JSON.parse(await fsp.readFile(loc.claudeJson, 'utf8')) as Record<string, unknown>;
        } catch {
          existing = {};
        }
      }
      await writeFile(loc.claudeJson, JSON.stringify(mergeClaudeJson(existing, rewritten), null, 2));
      filesWritten++;
    }

    // ---- Codex ----
    if (plan.targets.codexDir) await writeAll('codex', 'codex', loc.codexDir, (rel) => rel);

    // Nothing existed before, so the backup only served the rollback; don't leave an empty one behind.
    if (backupDir && !backedUp.length) {
      await fsp.rm(backupDir, { recursive: true, force: true });
      await fsp.rmdir(path.dirname(backupDir)).catch(() => {});
      backupDir = null;
    }
    return { plan, backupDir, filesWritten, warnings, backedUp };
  } catch (e) {
    // A failed or cancelled import must not leave a half-written profile behind.
    // Free the unpacked copy first: the failure may be a full disk.
    await removeQuietly(dir);
    if (writing && backupDir) {
      try {
        const r = await restoreBackup(backupDir, { move: true });
        log(`Import stopped; restored the previous files (the partial import is kept in ${r.setAsideDir}).`);
      } catch (re) {
        throw new Error(
          `Import failed (${(e as Error).message}) and the automatic restore also failed (${(re as Error).message}). ` +
            `Your previous files are in ${backupDir}; run "agent-move undo ${backupDir}".`,
        );
      }
    }
    throw e;
  } finally {
    // Best effort: a file held by antivirus must not turn a finished import into a failure.
    await removeQuietly(dir);
  }
}

async function removeQuietly(p: string): Promise<void> {
  await fsp.rm(p, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }).catch(() => {});
}

/** Remove unpack folders left by an import that was killed (older than 5 minutes). */
async function sweepStaleUnpacks(home: string): Promise<void> {
  for (const name of await fsp.readdir(home).catch(() => [] as string[])) {
    if (!name.startsWith('.agent-move-unpack-')) continue;
    const p = path.join(home, name);
    const st = await fsp.stat(p).catch(() => null);
    if (st?.isDirectory() && Date.now() - st.mtimeMs > 5 * 60_000) await removeQuietly(p);
  }
}

export class NotEnoughSpaceError extends Error {
  constructor(
    public readonly needed: number,
    public readonly free: number,
    what: string,
  ) {
    const gb = (n: number) => `${(n / 1e9).toFixed(1)} GB`;
    super(`Not enough free disk space to ${what}: needs about ${gb(needed)}, ${gb(free)} free. Free up space and try again.`);
    this.name = 'NotEnoughSpaceError';
  }
}

/** Throw NotEnoughSpaceError if the drive holding `dir` has less than `bytes` (+5%, +200 MB) free. */
async function requireFreeSpace(dir: string, bytes: number, what: string): Promise<void> {
  if (!bytes || typeof fsp.statfs !== 'function') return;
  let probe = path.resolve(dir);
  while (!(await exists(probe)) && path.dirname(probe) !== probe) probe = path.dirname(probe);
  const st = await fsp.statfs(probe).catch(() => null);
  if (!st) return;
  const free = Number(st.bavail) * Number(st.bsize);
  const needed = Math.ceil(bytes * 1.05) + 200e6;
  if (free < needed) throw new NotEnoughSpaceError(needed, free, what);
}

/** The new machine keeps its own login, ids and caches; everything else comes from the bundle. */
export function mergeClaudeJson(existing: Record<string, unknown>, incoming: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...existing, ...incoming };
  // Login and machine ids never come from the bundle, even when this machine has none yet.
  for (const k of Object.keys(incoming)) if (isMachineLocalClaudeKey(k)) delete out[k];
  for (const [k, v] of Object.entries(existing)) if (isMachineLocalClaudeKey(k)) out[k] = v;
  const ep = existing.projects as Record<string, unknown> | undefined;
  const ip = incoming.projects as Record<string, unknown> | undefined;
  if (ep || ip) out.projects = { ...(ep ?? {}), ...(ip ?? {}) };
  const em = existing.mcpServers as Record<string, unknown> | undefined;
  const im = incoming.mcpServers as Record<string, unknown> | undefined;
  if (em || im) out.mcpServers = { ...(em ?? {}), ...(fillBlanks(im ?? {}, em ?? {}) as Record<string, unknown>) };
  return out;
}

/** Secrets blanked at export ("") take this machine's existing value, if it has one. */
function fillBlanks(incoming: unknown, existing: unknown): unknown {
  if (!incoming || typeof incoming !== 'object' || Array.isArray(incoming)) {
    return incoming === '' && typeof existing === 'string' && existing ? existing : incoming;
  }
  const ex = existing && typeof existing === 'object' ? (existing as Record<string, unknown>) : {};
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(incoming)) out[k] = fillBlanks(v, ex[k]);
  return out;
}

/** Copy one file, rewriting paths inside it. Returns a warning if something couldn't be done. */
async function writeTransformed(src: string, dest: string, rw: PathRewriter, consume = false): Promise<string | void> {
  try {
    return await writeTransformedInner(src, dest, rw, consume);
  } finally {
    // The unpacked copy is no longer needed; free the space as we go.
    if (consume) await fsp.rm(src, { force: true }).catch(() => {});
  }
}

async function writeTransformedInner(src: string, dest: string, rw: PathRewriter, consume: boolean): Promise<string | void> {
  const name = path.basename(src);
  const place = consume ? moveFile : copyFile;
  const ext = path.extname(src).toLowerCase();
  if (isSqliteFile(name)) {
    // A leftover -wal from this machine would be replayed over the imported database.
    // (They are in the backup with the rest of the folder.)
    for (const ext of ['-wal', '-shm', '-journal']) await fsp.rm(dest + ext, { force: true });
    await place(src, dest);
    if (rw.isEmpty) return;
    const r = await remapDbPaths(dest, rw);
    if (!r.ok) return `paths inside this database were not updated (${r.reason})`;
    return;
  }
  if (rw.isEmpty) return place(src, dest);
  if (ext === '.jsonl') {
    // Conversation history: only rewrite values that are whole paths (cwd, file_path, ...).
    return transformJsonl(src, dest, (v) => rw.rewriteJson(v, false));
  }
  if (ext === '.json') {
    const text = await fsp.readFile(src, 'utf8');
    try {
      const v = JSON.parse(text) as unknown;
      const r = rw.rewriteJson(v, true);
      // Keep the original layout: compact files stay compact (pretty-printing doubled Codex's state file).
      const indent = /^[\[{]\s*\n(\s+)/.exec(text)?.[1]?.length ?? 0;
      const out = JSON.stringify(r) === JSON.stringify(v) ? text : JSON.stringify(r, null, indent) + (text.endsWith('\n') ? '\n' : '');
      return writeFile(dest, out);
    } catch {
      return place(src, dest);
    }
  }
  if (ext === '.toml') {
    const text = await fsp.readFile(src, 'utf8');
    const out = rw.rewriteToml(text);
    if (out !== text) {
      try {
        parseToml(out);
      } catch {
        await copyFile(src, dest);
        return 'paths were not updated because the rewritten file would not be valid TOML';
      }
    }
    return writeFile(dest, out);
  }
  if (name === '.git' || name === 'gitdir' || name === 'commondir') {
    // Git worktree pointers: "gitdir: /abs/path" or a bare path.
    const text = await fsp.readFile(src, 'utf8');
    const out = text
      .split('\n')
      .map((line) => {
        const m = /^(gitdir:\s*)(.*?)(\r?)$/.exec(line);
        if (m) return m[1] + rw.rewrite(m[2]!) + m[3];
        const t = /^(.*?)(\r?)$/.exec(line)!;
        return rw.rewrite(t[1]!) + t[2];
      })
      .join('\n');
    return writeFile(dest, out);
  }
  return place(src, dest);
}

/** Move a file into place (same drive), falling back to a copy. */
async function moveFile(src: string, dest: string): Promise<void> {
  await fsp.mkdir(path.dirname(dest), { recursive: true });
  try {
    await fsp.rename(src, dest);
  } catch {
    await copyFile(src, dest);
  }
}

/** Read just the manifest from a bundle (it may be the first or the last entry). */
export async function readManifest(bundle: string, signal?: AbortSignal): Promise<Manifest> {
  let text: string | null = null;
  await pipeline(
    fs.createReadStream(bundle),
    tar.t({
      maxDecompressionRatio: 1e9,
      onReadEntry: (e) => {
        if (e.path !== 'manifest.json') return e.resume();
        const chunks: Buffer[] = [];
        e.on('data', (c: Buffer) => chunks.push(c));
        e.on('end', () => (text = Buffer.concat(chunks).toString('utf8')));
      },
    }),
    ...(signal ? [{ signal }] : []),
  );
  if (text === null) throw new Error('Not an agent-move bundle (manifest.json missing).');
  const manifest = JSON.parse(text) as Manifest;
  if (manifest.tool !== 'agent-move') throw new Error('Not an agent-move bundle (manifest.json missing or wrong).');
  if (manifest.format > FORMAT_VERSION)
    throw new Error(`Bundle format ${manifest.format} is newer than this agent-move supports. Update agent-move.`);
  return manifest;
}

export const BACKUP_INFO = 'backup.json';

export interface BackupInfo {
  createdAt: string;
  /** For each target: its path and whether it existed (and so was copied into the backup). */
  targets: { name: 'claude' | 'claude.json' | 'codex'; path: string; existed: boolean }[];
  /** Set when the backup was moved back into place by a rollback; it can't be used again. */
  usedAt?: string;
}

async function backupTargets(loc: Locations, plan: ImportPlan): Promise<string> {
  const root = path.join(loc.home, '.agent-move-backups', timestamp());
  await fsp.mkdir(root, { recursive: true });
  const info: BackupInfo = { createdAt: new Date().toISOString(), targets: [] };
  const items: [string | undefined, BackupInfo['targets'][number]['name']][] = [
    [plan.targets.claudeDir, 'claude'],
    [plan.targets.claudeJson, 'claude.json'],
    [plan.targets.codexDir, 'codex'],
  ];
  for (const [target, name] of items) {
    if (!target) continue;
    const existed = await exists(target);
    if (existed) await fsp.cp(target, path.join(root, name), { recursive: true, verbatimSymlinks: true });
    info.targets.push({ name, path: target, existed });
  }
  await writeFile(path.join(root, BACKUP_INFO), JSON.stringify(info, null, 2));
  return root;
}
