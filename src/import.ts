import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import * as tar from 'tar';
import fs from 'node:fs';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { parse as parseToml } from 'smol-toml';
import { copyFile, copyTree, exists, renameOver, sha256File, sizeOf, transformJsonl, walk, writeFile, timestamp } from './fsutil.js';
import { mergeDb, remapDbPaths } from './sqlite.js';
import { incomingChatIsNewer, mergeJsonlText, mergeKind, type MergeKind } from './merge.js';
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
  isSecretKey,
  isSqliteFile,
  isStrongSecretKey,
  parseJsonLenient,
  shouldSkip,
  windowsNameProblem,
  CLAUDE_LOGIN_KEYS,
} from './rules.js';
import { VAULT_FILE, decryptVault } from './vault.js';
import { devDestination, installVscodeExtensions, isMergedDevFile, mergeLines } from './devsetup.js';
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
  /**
   * Password for the bundle's vault. With it, keys, tokens and (if the vault has them) sign-ins
   * are put back exactly; a wrong one rejects with VaultPasswordError before anything is written.
   * Without it, the vault is left closed and those values stay blank.
   */
  vaultPassword?: string;
  /** Restore the bundle's developer setup (git, SSH, VS Code, shell profiles...). Default: true. */
  dev?: boolean;
  /** Install the bundle's VS Code extensions with the `code` command, if it is there. Default: false. */
  installExtensions?: boolean;
  /**
   * Replace chats, prompt history and Codex's databases with the bundle's copies instead of
   * merging them with what this computer has. Default: false (merge: chats here are kept, the
   * bundle's are added, and where both have the same chat the newer one wins).
   */
  replace?: boolean;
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
  targets: {
    claudeDir?: string;
    claudeJson?: string;
    codexDir?: string;
    /** Linked folders restored under the home folder. */
    home?: string[];
    /** Developer-setup files written on this computer (bundle path -> destination). */
    dev?: { bundlePath: string; dest: string; item: string; rel: string }[];
  };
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
  /** Files restored from the vault (bundle paths); empty when there was no vault or no password. */
  fromVault: string[];
  /** VS Code extensions installed with the `code` command. */
  extensionsInstalled?: string[];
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
    // Marks the folder as in use by this process, so another import's cleanup leaves it alone.
    await fsp.writeFile(path.join(dir, UNPACK_OWNER), JSON.stringify({ pid: process.pid, host: os.hostname(), startedAt: new Date().toISOString() }));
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
        // Only plain files and folders: no links, devices or other entry types from a crafted bundle.
        filter: (p, e) => {
          const t = (e as tar.ReadEntry).type;
          return (t === 'File' || t === 'OldFile' || t === 'ContiguousFile' || t === 'Directory') && !(onWindows && windowsNameProblem(p));
        },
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

export async function planImport(manifest: Manifest, loc: Locations, opts: Pick<ImportOptions, 'maps' | 'claude' | 'codex' | 'dev'>): Promise<ImportPlan> {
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
  // Linked folders come along with the tool whose links point into them.
  const linkTools = new Set((manifest.links ?? []).map((l) => l.tool));
  const withHome = !!manifest.home?.roots.length && ((opts.claude && linkTools.has('claude')) || (opts.codex && linkTools.has('codex')));
  const homeTargets = withHome ? manifest.home!.roots.map((r) => path.join(loc.home, ...r.split('/'))) : [];
  // Developer setup: every file the bundle has for it, readable or in the vault.
  const dev: NonNullable<ImportPlan['targets']['dev']> = [];
  if (opts.dev !== false && manifest.dev) {
    const cache = new Map<string, string>();
    for (const item of manifest.dev.items) {
      for (const rel of [...item.files, ...item.vaulted]) {
        const dest = await devDestination(item.id, rel, loc.home, process.platform, cache);
        if (dest) dev.push({ bundlePath: `dev/${item.id}/${rel}`, dest, item: item.id, rel });
      }
    }
  }
  const files = (manifest.files ?? []).filter(
    (f) =>
      (opts.claude && f.path.startsWith('claude/')) ||
      (opts.codex && f.path.startsWith('codex/')) ||
      (withHome && f.path.startsWith('home/')) ||
      (dev.length > 0 && f.path.startsWith('dev/')),
  );
  const writeBytes = files.reduce((a, f) => a + f.size, 0);
  let backupBytes = 0;
  if (opts.claude && manifest.claude) backupBytes += (await sizeOf(loc.claudeDir)) + (await sizeOf(loc.claudeJson));
  if (opts.codex && manifest.codex) backupBytes += await sizeOf(loc.codexDir);
  for (const t of homeTargets) backupBytes += await sizeOf(t);
  for (const d of dev) backupBytes += await sizeOf(d.dest);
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
      ...(homeTargets.length ? { home: homeTargets } : {}),
      ...(dev.length ? { dev } : {}),
    },
  };
}

/**
 * Something import can read a bundle from other than a bundle file (a snapshot, say).
 * @internal
 */
export interface BundleSource {
  readManifest(signal?: AbortSignal): Promise<Manifest>;
  checkVaultPassword(password: string, signal?: AbortSignal): Promise<void>;
  /** Bytes the unpacked files take. */
  unpackedSize(): Promise<number>;
  /** Write every file into a new folder under `parentDir` and check them, as `unpack` does. */
  unpack(parentDir: string, opts: { onProgress?: ProgressFn; signal?: AbortSignal }): Promise<{ dir: string; manifest: Manifest }>;
}

export async function importBundle(bundle: string | BundleSource, loc: Locations, opts: ImportOptions): Promise<ImportResult> {
  const log = opts.log ?? (() => {});
  const progress = throttle(opts.onProgress);
  const signal = opts.signal;
  signal?.throwIfAborted();
  // A keys-only bundle (vault export) is small: send it to importVault.
  if (typeof bundle === 'string' && (await fsp.stat(bundle)).size < 64 * 1024 * 1024) {
    const m = await readManifest(bundle, signal);
    if (m.vaultOnly) {
      const plan = await planImport(m, loc, opts);
      if (opts.dryRun) return { plan, backupDir: null, filesWritten: 0, warnings: [], backedUp: [], fromVault: [] };
      if (!opts.vaultPassword) throw new Error('This file holds only keys and sign-ins, locked in a vault. Enter the vault password to import it.');
      if (!opts.allowRunning) {
        const running = await findRunningAgents({ strict: true });
        if (running.length) throw new AgentsRunningError(running);
      }
      const r = await importVault(bundle, loc, { password: opts.vaultPassword, maps: opts.maps, log, signal });
      return { plan, backupDir: r.backupDir, filesWritten: r.written.length, warnings: r.warnings, backedUp: r.backedUp, fromVault: r.fromVault };
    }
  }
  const source: BundleSource = typeof bundle === 'string' ? fileSource(bundle) : bundle;
  if (opts.dryRun) {
    // A preview needs only the manifest: read it without unpacking everything.
    const manifest = await source.readManifest(signal);
    const plan = await planImport(manifest, loc, opts);
    return { plan, backupDir: null, filesWritten: 0, warnings: [], backedUp: [], fromVault: [] };
  }
  // Check what can be checked before the long unpack.
  if (opts.vaultPassword) await source.checkVaultPassword(opts.vaultPassword, signal);
  if (!opts.allowRunning) {
    const running = await findRunningAgents({ strict: true });
    if (running.length) throw new AgentsRunningError(running);
  }
  await sweepStaleUnpacks(loc.home);
  // The unpacked files are at least as large as the compressed bundle.
  await requireFreeSpace(loc.home, await source.unpackedSize(), 'unpack the bundle');
  // Unpack next to the destination (same drive), so files can be moved into place instead of copied.
  const { dir, manifest } = await source.unpack(loc.home, { onProgress: opts.onProgress, signal });
  const warnings: string[] = [];
  let backupDir: string | null = null;
  const backedUp: string[] = [];
  let writing = false;
  try {
    const plan = await planImport(manifest, loc, opts);
    if (opts.dryRun) return { plan, backupDir: null, filesWritten: 0, warnings, backedUp: [], fromVault: [] };

    signal?.throwIfAborted();

    // Open the vault before anything is written, so a wrong password changes nothing.
    const fromVault: string[] = [];
    let vaultLogins = false;
    if (manifest.vault) {
      if (opts.vaultPassword) {
        const data = await decryptVault(await fsp.readFile(path.join(dir, VAULT_FILE)), opts.vaultPassword);
        for (const [bp, b64] of Object.entries(data.files)) {
          if (!isSafeBundlePath(bp)) continue;
          const at = path.join(dir, ...bp.split('/'));
          await fsp.mkdir(path.dirname(at), { recursive: true });
          await fsp.writeFile(at, Buffer.from(b64, 'base64'));
          fromVault.push(bp);
        }
        vaultLogins = manifest.vault.logins;
      } else {
        warnings.push(
          `${manifest.vault.files.length} file(s) with keys${manifest.vault.logins ? ' and sign-ins' : ''} are locked in the vault and were not restored. Import again with the vault password to add them.`,
        );
      }
    }
    const vaultPaths = new Set(fromVault);

    const rw = new PathRewriter(plan.mappings, currentStyle());
    await refuseLinkedRoots([plan.targets.claudeDir, plan.targets.claudeJson, plan.targets.codexDir]);
    const guard = linkGuard();
    // The backup is a full copy of what is there now; make sure it fits before touching anything.
    if (opts.backup) await requireFreeSpace(loc.home, plan.estimate.backupBytes, 'back up your current files');
    if (opts.backup) {
      progress({ phase: 'backup', done: 0, total: 1 });
      backupDir = await backupTargets(loc, plan, signal, (bytesDone, file) =>
        progress({ phase: 'backup', done: 0, total: 1, path: file, bytesDone: Math.min(bytesDone, plan.estimate.backupBytes), bytesTotal: plan.estimate.backupBytes }),
      );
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

    const writeAll = async (tool: 'claude' | 'codex' | 'home', bundleRoot: string, destRoot: string, mapRel: (rel: string) => string | null) => {
      const { files } = await walk(path.join(dir, ...bundleRoot.split('/')), () => false);
      const bytesTotal = files.reduce((a, f) => a + (sizes.get(`${bundleRoot}/${f.rel}`) ?? 0), 0);
      let bytesDone = 0;
      log(`Writing ${files.length} ${tool === 'claude' ? 'Claude Code' : tool === 'codex' ? 'Codex' : 'linked'} files to ${destRoot}`);
      for (const [i, f] of files.entries()) {
        signal?.throwIfAborted();
        progress({ phase: 'write', tool, done: i, total: files.length, path: f.rel, bytesDone, bytesTotal });
        bytesDone += sizes.get(`${bundleRoot}/${f.rel}`) ?? 0;
        if (invalid.has(`${bundleRoot}/${f.rel}`)) continue;
        // A file that failed to read during export is in the archive (padded) but not in the manifest.
        const fromTheVault = vaultPaths.has(`${bundleRoot}/${f.rel}`);
        if (manifest.files && !sizes.has(`${bundleRoot}/${f.rel}`) && !fromTheVault) {
          warnings.push(`Skipped ${bundleRoot}/${f.rel}: it could not be read completely on the old computer.`);
          continue;
        }
        // Never write login files or other excluded content, even if a bundle carries them.
        if (!fromTheVault && shouldSkip(f.rel, tool === 'claude' ? CLAUDE_EXCLUDE_TOP : tool === 'codex' ? CODEX_EXCLUDE_TOP : new Set<string>(), false)) {
          warnings.push(`Skipped ${bundleRoot}/${f.rel}: agent-move never imports this kind of file.`);
          continue;
        }
        const rel = mapRel(f.rel);
        if (rel === null) continue;
        // Database sidecars (-wal/-shm) are moved together with their database, before it.
        if (!(await exists(f.abs))) continue;
        const dest = path.join(destRoot, ...rel.split('/'));
        const link = await guard.check(destRoot, dest);
        if (link) {
          guard.skip(link);
          continue;
        }
        const w = await writeTransformed(f.abs, dest, rw, true, opts.replace ? null : mergeKind(tool, rel));
        if (w) warnings.push(`${tool === 'claude' ? '~/.claude' : tool === 'codex' ? '~/.codex' : '~'}/${rel}: ${w}`);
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
      const before = rw.collisions.length;
      const rewritten = rw.rewriteJson(incoming, true) as Record<string, unknown>;
      const merged = new Set(rw.collisions.slice(before));
      // Claude Code on Windows keys projects as "C:/Users/x/app"; keep that form whatever the source was.
      // Keys that differ only by separator or drive-letter case are the same folder: merge them.
      if (currentStyle() === 'win32' && rewritten.projects && typeof rewritten.projects === 'object') {
        const projects: Record<string, unknown> = {};
        const byNorm = new Map<string, string>();
        for (const [k, v] of Object.entries(rewritten.projects as Record<string, unknown>)) {
          const key = /^[A-Za-z]:[\\/]/.test(k) ? k.replace(/\\/g, '/') : k;
          const norm = /^[A-Za-z]:\//.test(key) ? key.toLowerCase() : key;
          const prev = byNorm.get(norm);
          if (prev === undefined) {
            byNorm.set(norm, key);
            projects[key] = v;
          } else {
            merged.add(prev);
            projects[prev] = mergeEntries(projects[prev], v);
          }
        }
        rewritten.projects = projects;
      }
      if (merged.size)
        warnings.push(
          `~/.claude.json: ${merged.size} project(s) were listed under paths that differ only in case or slashes; their settings were merged: ${[...merged].slice(0, 5).join(', ')}${merged.size > 5 ? ', ...' : ''}`,
        );
      let existing: Record<string, unknown> = {};
      if (await exists(loc.claudeJson)) {
        try {
          existing = parseJsonLenient(await fsp.readFile(loc.claudeJson, 'utf8')) as Record<string, unknown>;
        } catch {
          existing = {};
        }
      }
      await writeFile(loc.claudeJson, JSON.stringify(mergeClaudeJson(existing, rewritten, { takeLogin: vaultLogins }), null, 2));
      filesWritten++;
    }

    // ---- Codex ----
    if (plan.targets.codexDir) await writeAll('codex', 'codex', loc.codexDir, (rel) => rel);

    // ---- Linked folders, then the links that point into them ----
    if (plan.targets.home?.length) {
      // Only the roots this plan restores (and backed up) are written.
      const roots = manifest.home!.roots;
      await writeAll('home', 'home', loc.home, (rel) => (roots.some((r) => rel === r || rel.startsWith(r + '/')) ? rel : null));
      for (const l of manifest.links ?? []) {
        const toolDir = l.tool === 'claude' ? plan.targets.claudeDir : plan.targets.codexDir;
        if (!toolDir) continue;
        // The manifest is data from the bundle: a link must stay inside its tool folder and point
        // into one of the restored folders.
        if (!isSafeRelPath(l.path) || !isSafeRelPath(l.target) || !roots.some((r) => l.target === r || l.target.startsWith(r + '/'))) {
          warnings.push(`Skipped a link with an unsafe path in the bundle: ${l.path}`);
          continue;
        }
        const at = path.join(toolDir, ...l.path.split('/'));
        const viaLink = await guard.check(toolDir, path.dirname(at));
        if (viaLink) {
          guard.skip(viaLink);
          continue;
        }
        const w = await recreateLink(at, path.join(loc.home, ...l.target.split('/')), l.kind);
        if (w) warnings.push(`${l.tool === 'claude' ? '~/.claude' : '~/.codex'}/${l.path}: ${w}`);
      }
    }

    // ---- Developer setup ----
    let extensionsInstalled: string[] | undefined;
    if (plan.targets.dev?.length) {
      const items = new Map(manifest.dev!.items.map((i) => [i.id, i]));
      log(`Writing ${plan.targets.dev.length} developer setup file(s)`);
      for (const d of plan.targets.dev) {
        signal?.throwIfAborted();
        const src = path.join(dir, ...d.bundlePath.split('/'));
        if (invalid.has(d.bundlePath) || !(await exists(src))) continue;
        const item = items.get(d.item)!;
        const fromTheVault = vaultPaths.has(d.bundlePath);
        // Private keys and credential files come only from the vault (or were kept in plain text on purpose).
        if (!fromTheVault && !item.files.includes(d.rel)) continue;
        if (manifest.files && !sizes.has(d.bundlePath) && !fromTheVault) continue;
        // A copy with blanked keys must not replace a working file on this computer.
        if (!fromTheVault && item.blanked.includes(d.rel) && (await exists(d.dest))) {
          warnings.push(`${d.dest}: kept the file already on this computer, because the keys in the moved copy are locked in the vault.`);
          continue;
        }
        const link = await guard.check(isInsidePath(d.dest, loc.home) ? loc.home : path.dirname(d.dest), d.dest);
        if (link) {
          guard.skip(link);
          continue;
        }
        const w = await writeDevFile(src, d.dest, d.item, d.rel, rw);
        if (w) warnings.push(`${d.dest}: ${w}`);
        filesWritten++;
      }
      const ext = manifest.dev!.vscodeExtensions ?? [];
      if (ext.length && opts.installExtensions) {
        log(`Installing ${ext.length} VS Code extension(s)`);
        const r = await installVscodeExtensions(ext);
        extensionsInstalled = r.installed;
        if (r.warning) warnings.push(r.warning);
      } else if (ext.length) {
        warnings.push(`Your ${ext.length} VS Code extension(s) were not installed. Run "agent-move import" with --install-extensions, or: code ${ext.map((i) => `--install-extension ${i}`).join(' ')}`);
      }
    }

    warnings.push(...guard.warnings());

    // Nothing existed before, so the backup only served the rollback; don't leave an empty one behind.
    if (backupDir && !backedUp.length) {
      await fsp.rm(backupDir, { recursive: true, force: true });
      await fsp.rmdir(path.dirname(backupDir)).catch(() => {});
      backupDir = null;
    }
    return { plan, backupDir, filesWritten, warnings, backedUp, fromVault, ...(extensionsInstalled ? { extensionsInstalled } : {}) };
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

export const UNPACK_OWNER = '.agent-move-owner.json';

/**
 * Remove unpack folders left by an import that was killed. Only folders with the exact name
 * agent-move gives them are touched, and only when the process that made them is gone (or,
 * for folders without an owner record, when they are more than a day old).
 */
async function sweepStaleUnpacks(home: string): Promise<void> {
  for (const name of await fsp.readdir(home).catch(() => [] as string[])) {
    if (!/^\.agent-move-unpack-[A-Za-z0-9]{6}$/.test(name)) continue;
    const p = path.join(home, name);
    const st = await fsp.lstat(p).catch(() => null);
    if (!st?.isDirectory() || Date.now() - st.mtimeMs < 5 * 60_000) continue;
    let owner: { pid?: number; host?: string } | null = null;
    try {
      owner = JSON.parse(await fsp.readFile(path.join(p, UNPACK_OWNER), 'utf8')) as { pid?: number; host?: string };
    } catch {
      owner = null;
    }
    if (owner) {
      // Another computer sharing this home folder, or a process that is still running: leave it.
      if (owner.host !== os.hostname() || (typeof owner.pid === 'number' && isAlive(owner.pid))) continue;
    } else if (Date.now() - st.mtimeMs < 24 * 3600_000) continue;
    await removeQuietly(p);
  }
}

export function isAlive(pid: number): boolean {
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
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
export function mergeClaudeJson(
  existing: Record<string, unknown>,
  rawIncoming: Record<string, unknown>,
  opts: { /** The incoming sign-in came from an unlocked vault: use it. */ takeLogin?: boolean } = {},
): Record<string, unknown> {
  // Keys blanked at export keep the value this computer already has, anywhere in the file.
  const incoming = fillBlanks(rawIncoming, existing) as Record<string, unknown>;
  const out: Record<string, unknown> = { ...existing, ...incoming };
  // Login and machine ids never come from the bundle, even when this machine has none yet,
  // except a sign-in that was carried in the password-protected vault.
  const fromVault = (k: string) => opts.takeLogin && CLAUDE_LOGIN_KEYS.includes(k) && k in incoming;
  for (const k of Object.keys(incoming)) if (isMachineLocalClaudeKey(k) && !fromVault(k)) delete out[k];
  for (const [k, v] of Object.entries(existing)) if (isMachineLocalClaudeKey(k) && !fromVault(k)) out[k] = v;
  const ep = existing.projects as Record<string, unknown> | undefined;
  const ip = incoming.projects as Record<string, unknown> | undefined;
  if (ep || ip) {
    // Per project: the bundle's settings win, but anything only this computer has (allowed tools,
    // project MCP servers) is kept rather than replaced wholesale.
    const projects: Record<string, unknown> = { ...(ep ?? {}) };
    for (const [k, v] of Object.entries(ip ?? {})) projects[k] = isPlainObject(projects[k]) && isPlainObject(v) ? { ...projects[k], ...v } : v;
    out.projects = projects;
  }
  const em = existing.mcpServers as Record<string, unknown> | undefined;
  const im = incoming.mcpServers as Record<string, unknown> | undefined;
  if (em || im) out.mcpServers = { ...(em ?? {}), ...(im ?? {}) };
  return out;
}

const isPlainObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/** Merge two entries that turned out to be the same project: field by field, the first one wins on conflict. */
function mergeEntries(a: unknown, b: unknown): unknown {
  if (!isPlainObject(a) || !isPlainObject(b)) return a;
  const out: Record<string, unknown> = { ...b };
  for (const [k, v] of Object.entries(a)) out[k] = k in out ? mergeEntries(v, out[k]) : v;
  return out;
}

/**
 * Secrets blanked at export ("" under a secret-looking key) take this computer's existing value,
 * if it has one, so an import never replaces a working key with an empty one.
 */
export function fillBlanks(incoming: unknown, existing: unknown): unknown {
  if (Array.isArray(incoming)) {
    // args: ["--api-key", ""] keeps the existing value at the same position.
    if (!Array.isArray(existing) || existing.length !== incoming.length) return incoming;
    return incoming.map((v, i) => (v === '' && typeof existing[i] === 'string' && existing[i] && i > 0 && incoming[i - 1] === existing[i - 1] ? existing[i] : fillBlanks(v, existing[i])));
  }
  if (!isPlainObject(incoming)) return incoming;
  const ex = isPlainObject(existing) ? existing : {};
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(incoming)) {
    const e = ex[k];
    if (v === '' && typeof e === 'string' && e && (isSecretKey(k) || isStrongSecretKey(k))) out[k] = e;
    else out[k] = fillBlanks(v, e);
  }
  return out;
}

/** The TOML version of fillBlanks: `KEY = ""` takes the value the same key has in the existing file. */
export function fillBlanksToml(incoming: string, existing: string): string {
  const KV = /([A-Za-z0-9_\-]+|"[^"\n]+")(\s*=\s*)("(?:[^"\\\n]|\\.)*"|'[^'\n]*')/g;
  const scan = (text: string, fn: (section: string, line: string) => string) => {
    let section = '';
    return text
      .split('\n')
      .map((line) => {
        const sec = /^\s*\[+\s*([^\]]+?)\s*\]+/.exec(line);
        if (sec) {
          section = sec[1]!.replace(/["'\s]/g, '');
          return line;
        }
        return /^\s*#/.test(line) ? line : fn(section, line);
      })
      .join('\n');
  };
  const known = new Map<string, string>();
  scan(existing, (section, line) => {
    for (const m of line.matchAll(KV)) if (m[3]!.length > 2) known.set(`${section}\u0000${m[1]!.replace(/"/g, '')}`, m[3]!);
    return line;
  });
  if (!known.size) return incoming;
  const out = scan(incoming, (section, line) =>
    line.replace(KV, (whole, key: string, eq: string, val: string) => {
      const k = key.replace(/"/g, '');
      const e = known.get(`${section}\u0000${k}`);
      return val.length === 2 && (isSecretKey(k) || isStrongSecretKey(k)) && e ? `${key}${eq}${e}` : whole;
    }),
  );
  try {
    parseToml(out);
    return out;
  } catch {
    return incoming;
  }
}

/** Copy one file, rewriting paths inside it. Returns a warning if something couldn't be done. */
async function writeTransformed(src: string, dest: string, rw: PathRewriter, consume = false, merge: MergeKind | null = null): Promise<string | void> {
  try {
    if (merge && (await exists(dest))) return await mergeInto(src, dest, rw, merge);
    return await writeTransformedInner(src, dest, rw, consume);
  } finally {
    // The unpacked copy is no longer needed; free the space as we go.
    if (consume) await fsp.rm(src, { force: true }).catch(() => {});
  }
}

/** Combine a file from the bundle with the one already here (see merge.ts). */
async function mergeInto(src: string, dest: string, rw: PathRewriter, kind: MergeKind): Promise<string | void> {
  if (kind === 'chat') {
    // The same conversation on both computers: keep whichever has the latest message.
    if (await incomingChatIsNewer(src, dest)) return writeTransformedInner(src, dest, rw, true);
    return;
  }
  if (kind === 'lines') {
    let incoming = src;
    if (!rw.isEmpty) {
      incoming = `${src}.agent-move-rw`;
      await transformJsonl(src, incoming, (v) => rw.rewriteJson(v, false));
    }
    try {
      const merged = mergeJsonlText(await fsp.readFile(dest, 'utf8'), await fsp.readFile(incoming, 'utf8'));
      const tmp = `${dest}.agent-move-tmp`;
      await writeFile(tmp, merged);
      await renameOver(tmp, dest);
    } finally {
      if (incoming !== src) await fsp.rm(incoming, { force: true }).catch(() => {});
    }
    return;
  }
  // A database: merge the bundle's rows into this computer's copy. Its -wal is part of its data
  // here, so it stays; the bundle's sidecars are read with it and then dropped, so they are never
  // placed next to this computer's database.
  try {
    if (!rw.isEmpty) {
      const r = await remapDbPaths(src, rw);
      if (!r.ok) return `kept this computer's copy: the bundle's copy could not be read (${r.reason})`;
    }
    const m = await mergeDb(dest, src);
    if (!m.ok) return `kept this computer's copy; the bundle's rows could not be added (${m.reason})`;
    if (m.skippedTables.length)
      return `merged (${m.added} added, ${m.updated} updated); kept this computer's rows in ${m.skippedTables.join(', ')} (no key to match rows by)`;
  } finally {
    for (const ext of ['-wal', '-shm', '-journal']) await fsp.rm(src + ext, { force: true }).catch(() => {});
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
    // The bundle carries a -wal/-journal only when the database couldn't be snapshotted; place it
    // before the database, so the path remap below sees the complete data (the -shm is rebuilt).
    for (const ext of ['-wal', '-journal']) if (await exists(src + ext)) await place(src + ext, dest + ext);
    await fsp.rm(src + '-shm', { force: true });
    await place(src, dest);
    if (rw.isEmpty) return;
    const r = await remapDbPaths(dest, rw);
    if (!r.ok) return `paths inside this database were not updated (${r.reason})`;
    return;
  }
  if (ext === '.jsonl') {
    if (rw.isEmpty) return place(src, dest);
    // Conversation history: only rewrite values that are whole paths (cwd, file_path, ...).
    return transformJsonl(src, dest, (v) => rw.rewriteJson(v, false));
  }
  if (ext === '.json') {
    const text = await fsp.readFile(src, 'utf8');
    try {
      const v = parseJsonLenient(text);
      let r = rw.isEmpty ? v : rw.rewriteJson(v, true);
      // Keys blanked at export keep the value this computer already has for them.
      if (text.includes('""') && (await exists(dest))) {
        try {
          r = fillBlanks(r, parseJsonLenient(await fsp.readFile(dest, 'utf8')));
        } catch {
          /* the existing file isn't JSON */
        }
      }
      // Keep the original layout: compact files stay compact (pretty-printing doubled Codex's state file).
      const indent = /^﻿?[\[{]\s*\n(\s+)/.exec(text)?.[1]?.length ?? 0;
      const out = JSON.stringify(r) === JSON.stringify(v) ? text : JSON.stringify(r, null, indent) + (text.endsWith('\n') ? '\n' : '');
      return writeFile(dest, out);
    } catch {
      return place(src, dest);
    }
  }
  if (ext === '.toml') {
    const text = await fsp.readFile(src, 'utf8');
    let out = rw.isEmpty ? text : rw.rewriteToml(text);
    if (/=\s*""/.test(out) && (await exists(dest))) out = fillBlanksToml(out, await fsp.readFile(dest, 'utf8'));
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

/**
 * Write one developer-setup file: JSON through the usual path rewriting, known_hosts and
 * authorized_keys merged with what is there, other text with old paths rewritten line by line,
 * and SSH files readable by the owner only.
 */
async function writeDevFile(src: string, dest: string, item: string, rel: string, rw: PathRewriter): Promise<string | void> {
  const buf = await fsp.readFile(src);
  let w: string | void = undefined;
  if (/\.json$/i.test(rel)) w = await writeTransformedInner(src, dest, rw, false);
  else if (buf.includes(0) || (item === 'ssh' && /PRIVATE KEY-----|PuTTY-User-Key-File/.test(buf.toString('latin1')))) {
    await fsp.mkdir(path.dirname(dest), { recursive: true });
    await fsp.writeFile(dest, buf);
  } else {
    let text = buf.toString('utf8');
    if (!rw.isEmpty) text = text.split('\n').map((l) => rw.rewriteEmbedded(l)).join('\n');
    if (isMergedDevFile(item, rel) && (await exists(dest))) text = mergeLines(await fsp.readFile(dest, 'utf8'), text);
    await writeFile(dest, text);
  }
  if (item === 'ssh' && process.platform !== 'win32') {
    await fsp.chmod(path.dirname(dest), 0o700).catch(() => {});
    await fsp.chmod(dest, rel.endsWith('.pub') ? 0o644 : 0o600).catch(() => {});
  }
  return w;
}

/**
 * Folders an import writes into must be real folders: writing through a link (or Windows junction)
 * would change files somewhere else, outside the backup, and undo couldn't put them back.
 */
export class LinkedTargetError extends Error {
  constructor(public readonly target: string, linkTo: string) {
    super(`${target} is a link to ${linkTo}. agent-move can't back that up safely, so nothing was written. Import with --claude-dir/--codex-dir set to the real folder, or replace the link with a folder.`);
    this.name = 'LinkedTargetError';
  }
}

async function refuseLinkedRoots(roots: (string | undefined)[]): Promise<void> {
  for (const r of roots) {
    if (!r) continue;
    const st = await fsp.lstat(r).catch(() => null);
    if (st?.isSymbolicLink()) throw new LinkedTargetError(r, await fsp.readlink(r).catch(() => 'another folder'));
  }
}

/**
 * Finds links on the way to files that are about to be written. `check(base, dest)` returns the
 * first link between `base` (not included) and `dest` (included), or null. Folder answers are cached.
 */
function linkGuard() {
  const dirs = new Map<string, string | null>();
  const skipped = new Map<string, number>();
  async function dirLink(base: string, dir: string): Promise<string | null> {
    if (dir === base || !isInsidePath(dir, base)) return null;
    if (dirs.has(dir)) return dirs.get(dir)!;
    const parent = await dirLink(base, path.dirname(dir));
    let r = parent;
    if (!r) {
      const st = await fsp.lstat(dir).catch(() => null);
      r = st?.isSymbolicLink() ? dir : null;
    }
    dirs.set(dir, r);
    return r;
  }
  return {
    async check(base: string, dest: string): Promise<string | null> {
      const d = await dirLink(base, path.dirname(dest));
      if (d) return d;
      const st = await fsp.lstat(dest).catch(() => null);
      return st?.isSymbolicLink() ? dest : null;
    },
    /** Record a file that was not written because of `link`. */
    skip(link: string) {
      skipped.set(link, (skipped.get(link) ?? 0) + 1);
    },
    warnings(): string[] {
      return [...skipped].map(([l, n]) => `${l} is a link to another place, so ${n === 1 ? 'the file' : `${n} files`} from the bundle meant to go through it ${n === 1 ? 'was' : 'were'} not written (writing through it would change files outside the backup).`);
    },
  };
}

function isInsidePath(p: string, dir: string): boolean {
  const r = path.relative(dir, p);
  return r === '' || (!r.startsWith('..') && !path.isAbsolute(r));
}

/** Move a file into place (same drive), falling back to a copy. */
async function moveFile(src: string, dest: string): Promise<void> {
  await fsp.mkdir(path.dirname(dest), { recursive: true });
  try {
    await renameOver(src, dest);
  } catch {
    await copyFile(src, dest);
  }
}

function fileSource(bundle: string): BundleSource {
  return {
    readManifest: (signal) => readManifest(bundle, signal),
    checkVaultPassword: (pw, signal) => checkVaultPassword(bundle, pw, signal),
    unpackedSize: async () => (await fsp.stat(bundle)).size,
    unpack: (parentDir, o) => unpack(bundle, { ...o, parentDir }),
  };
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
  targets: { name: string; path: string; existed: boolean; /** Set once moved back by a rollback. */ restoredAt?: string }[];
  /** Set when the backup was moved back into place by a rollback; it can't be used again. */
  usedAt?: string;
}

async function backupTargets(loc: Locations, plan: ImportPlan, signal?: AbortSignal, onBytes?: (done: number, file: string) => void): Promise<string> {
  const root = path.join(loc.home, '.agent-move-backups', timestamp());
  await fsp.mkdir(root, { recursive: true });
  const info: BackupInfo = { createdAt: new Date().toISOString(), targets: [] };
  const items: [string | undefined, string][] = [
    [plan.targets.claudeDir, 'claude'],
    [plan.targets.claudeJson, 'claude.json'],
    [plan.targets.codexDir, 'codex'],
    ...(plan.targets.home ?? []).map((p, i): [string, string] => [p, `home-${i + 1}`]),
    ...[...new Set((plan.targets.dev ?? []).map((d) => d.dest))].map((p, i): [string, string] => [p, `dev-${i + 1}`]),
  ];
  let copied = 0;
  try {
    for (const [target, name] of items) {
      if (!target) continue;
      const existed = await exists(target);
      if (existed)
        await copyTree(target, path.join(root, name), (size, file) => {
          signal?.throwIfAborted();
          onBytes?.(copied, file);
          copied += size;
        });
      info.targets.push({ name, path: target, existed });
    }
    await writeFile(path.join(root, BACKUP_INFO), JSON.stringify(info, null, 2));
  } catch (e) {
    // Cancelled or out of space: nothing was changed yet, so an unfinished copy is of no use.
    await removeQuietly(root);
    throw e;
  }
  return root;
}

/**
 * Recreate a link from the bundle: a junction for folders on Windows (no admin rights needed),
 * a symbolic link elsewhere. A real file or folder already at that spot is left alone.
 * Returns a warning when the link could not be made as one.
 */
async function recreateLink(at: string, target: string, kind: 'dir' | 'file'): Promise<string | void> {
  const st = await fsp.lstat(at).catch(() => null);
  if (st && !st.isSymbolicLink()) return 'a file or folder is already there, so the link to ' + target + ' was not recreated';
  if (st) await fsp.rm(at, { force: true, recursive: false }).catch(() => fsp.rmdir(at));
  await fsp.mkdir(path.dirname(at), { recursive: true });
  try {
    await fsp.symlink(target, at, kind === 'dir' ? 'junction' : 'file');
  } catch {
    // File links need extra rights on Windows: fall back to a copy.
    if (kind === 'file' && (await exists(target))) {
      await copyFile(target, at);
      return `copied instead of linked to ${target}`;
    }
    return `could not recreate the link to ${target}`;
  }
}

/** A '/'-separated relative path with no "..", ".", empty parts, drive letters or backslashes. */
function isSafeRelPath(rel: unknown): rel is string {
  return typeof rel === 'string' && !!rel && rel.split('/').every((p) => p && p !== '.' && p !== '..' && !/[\\:]/.test(p));
}

/** A bundle path from the vault must stay inside the tool sections (no "..", no absolute paths). */
function isSafeBundlePath(bp: string): boolean {
  const parts = bp.split('/');
  return /^(claude|codex|home|dev)$/.test(parts[0]!) && parts.length > 1 && isSafeRelPath(bp);
}

/** Read named entries (small files) from a bundle without unpacking it; stops once all are found. */
async function readEntries(bundle: string, names: string[], signal?: AbortSignal): Promise<Map<string, Buffer>> {
  const out = new Map<string, Buffer>();
  const stop = new AbortController();
  const onAbort = () => stop.abort(signal!.reason);
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    await pipeline(
      fs.createReadStream(bundle),
      tar.t({
        maxDecompressionRatio: 1e9,
        onReadEntry: (e) => {
          if (!names.includes(e.path)) return e.resume();
          const chunks: Buffer[] = [];
          e.on('data', (c: Buffer) => chunks.push(c));
          e.on('end', () => {
            out.set(e.path, Buffer.concat(chunks));
            if (out.size === names.length) stop.abort();
          });
        },
      }),
      { signal: stop.signal },
    );
  } catch (e) {
    if (!(stop.signal.aborted && out.size === names.length)) throw signal?.aborted ? signal.reason : e;
  } finally {
    signal?.removeEventListener('abort', onAbort);
  }
  return out;
}

/**
 * Check a vault password without importing anything. Quick for bundles made by this version,
 * which store the vault first. Rejects with VaultPasswordError when it is wrong.
 */
export async function checkVaultPassword(bundle: string, password: string, signal?: AbortSignal): Promise<void> {
  const enc = (await readEntries(bundle, [VAULT_FILE], signal)).get(VAULT_FILE);
  if (!enc) throw new Error('This bundle has no vault: it was exported without a vault password.');
  await decryptVault(enc, password);
}

export interface VaultImportResult {
  /** Files written on this computer. */
  written: string[];
  /** Bundle paths restored from the vault. */
  fromVault: string[];
  /** Copies of the files that were replaced, or null if none existed. */
  backupDir: string | null;
  backedUp: string[];
  warnings: string[];
}

/**
 * Put the keys, tokens and sign-ins from a bundle's vault in place, without importing anything
 * else. Works with a full bundle (to add the keys after an import without the password) or a
 * keys-only one from `agent-move vault export`. Paths inside are rewritten for this computer.
 * Every file it replaces is copied to ~/.agent-move-backups/<time>-vault first.
 */
export async function importVault(
  bundle: string,
  loc: Locations,
  opts: { password: string; maps?: Mapping[]; log?: (msg: string) => void; signal?: AbortSignal },
): Promise<VaultImportResult> {
  const entries = await readEntries(bundle, ['manifest.json', VAULT_FILE], opts.signal);
  const mText = entries.get('manifest.json');
  if (!mText) throw new Error('Not an agent-move bundle (manifest.json missing).');
  const manifest = JSON.parse(mText.toString('utf8')) as Manifest;
  const enc = entries.get(VAULT_FILE);
  if (!manifest.vault || !enc) throw new Error('This bundle has no vault: it was exported without a vault password.');
  const data = await decryptVault(enc, opts.password);
  const rw = new PathRewriter(buildMappings(manifest, loc, opts.maps ?? []), currentStyle());
  const backupDir = path.join(loc.home, '.agent-move-backups', `${timestamp()}-vault`);
  const work = await fsp.mkdtemp(path.join(os.tmpdir(), 'agent-move-vault-'));
  const result: VaultImportResult = { written: [], fromVault: [], backupDir: null, backedUp: [], warnings: [] };
  const guard = linkGuard();
  const devCache = new Map<string, string>();
  const info: BackupInfo = { createdAt: new Date().toISOString(), targets: [] };
  const touchesClaude = Object.keys(data.files).some((bp) => bp.startsWith('claude/'));
  const touchesCodex = Object.keys(data.files).some((bp) => bp.startsWith('codex/'));
  await refuseLinkedRoots([touchesClaude ? loc.claudeDir : undefined, touchesClaude ? loc.claudeJson : undefined, touchesCodex ? loc.codexDir : undefined]);
  let writing = false;
  try {
    for (const [bp, b64] of Object.entries(data.files)) {
      opts.signal?.throwIfAborted();
      if (!isSafeBundlePath(bp)) continue;
      const parts = bp.split('/');
      let dest: string;
      if (bp === 'claude/claude.json') dest = loc.claudeJson;
      else if (parts[0] === 'claude' && parts[1] === 'config') dest = path.join(loc.claudeDir, ...parts.slice(2));
      else if (parts[0] === 'codex') dest = path.join(loc.codexDir, ...parts.slice(1));
      else if (parts[0] === 'dev') {
        const d = parts.length > 2 ? await devDestination(parts[1]!, parts.slice(2).join('/'), loc.home, process.platform, devCache) : null;
        if (!d) continue;
        dest = d;
      } else dest = path.join(loc.home, ...parts.slice(1));
      const base = parts[0] === 'codex' ? loc.codexDir : parts[0] === 'claude' && bp !== 'claude/claude.json' ? loc.claudeDir : isInsidePath(dest, loc.home) ? loc.home : path.dirname(dest);
      const link = await guard.check(base, dest);
      if (link) {
        guard.skip(link);
        continue;
      }
      // Every target is recorded in backup.json, so "agent-move undo" can put things back
      // (a file that wasn't there before is moved aside on undo).
      const name = `file-${info.targets.length + 1}`;
      const existed = await exists(dest);
      await fsp.mkdir(backupDir, { recursive: true });
      if (existed) {
        await copyFile(dest, path.join(backupDir, name));
        result.backedUp.push(dest);
      }
      info.targets.push({ name, path: dest, existed });
      await writeFile(path.join(backupDir, BACKUP_INFO), JSON.stringify(info, null, 2));
      result.backupDir = backupDir;
      writing = true;
      const content = Buffer.from(b64, 'base64');
      if (bp === 'claude/claude.json') {
        const incoming = rw.rewriteJson(JSON.parse(content.toString('utf8')), true) as Record<string, unknown>;
        let existing: Record<string, unknown> = {};
        try {
          existing = JSON.parse(await fsp.readFile(dest, 'utf8')) as Record<string, unknown>;
        } catch {
          /* none yet */
        }
        await writeFile(dest, JSON.stringify(mergeClaudeJson(existing, incoming, { takeLogin: manifest.vault.logins }), null, 2));
      } else {
        const tmp = path.join(work, ...parts);
        await fsp.mkdir(path.dirname(tmp), { recursive: true });
        await fsp.writeFile(tmp, content);
        const w = parts[0] === 'dev' ? await writeDevFile(tmp, dest, parts[1]!, parts.slice(2).join('/'), rw) : await writeTransformed(tmp, dest, rw);
        if (w) result.warnings.push(`${dest}: ${w}`);
      }
      result.written.push(dest);
      result.fromVault.push(bp);
      opts.log?.(`Restored ${dest}`);
    }
    result.warnings.push(...guard.warnings());
  } catch (e) {
    // Put back what was there before, as a full import does, so a failure leaves no half-restored keys.
    if (writing && result.backupDir) {
      try {
        await restoreBackup(result.backupDir, { move: true });
        opts.log?.('Vault import stopped; restored the previous files.');
      } catch (re) {
        throw new Error(
          `Vault import failed (${(e as Error).message}) and the automatic restore also failed (${(re as Error).message}). ` +
            `Your previous files are in ${result.backupDir}; run "agent-move undo ${result.backupDir}".`,
        );
      }
    }
    throw e;
  } finally {
    await removeQuietly(work);
  }
  return result;
}
