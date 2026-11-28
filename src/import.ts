import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import * as tar from 'tar';
import { copyFile, exists, transformJsonl, walk, writeFile, timestamp } from './fsutil.js';
import type { Locations } from './locations.js';
import { FORMAT_VERSION, type Manifest } from './manifest.js';
import { PathRewriter, currentStyle, type Mapping } from './rewrite.js';
import { encodeClaudeProjectDir, isMachineLocalClaudeKey } from './rules.js';
import { throttle, type ProgressFn } from './progress.js';

export interface ImportOptions {
  maps: Mapping[];
  dryRun: boolean;
  backup: boolean;
  claude: boolean;
  codex: boolean;
  log?: (msg: string) => void;
  onProgress?: ProgressFn;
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
}

export interface ImportResult {
  plan: ImportPlan;
  backupDir: string | null;
  filesWritten: number;
}

/** Unpack a bundle into a temporary folder. Caller removes it. */
export async function unpack(bundle: string): Promise<{ dir: string; manifest: Manifest }> {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'agent-move-in-'));
  try {
    await tar.x({ file: bundle, cwd: dir, strict: true });
    const manifest = JSON.parse(await fsp.readFile(path.join(dir, 'manifest.json'), 'utf8')) as Manifest;
    if (manifest.tool !== 'agent-move') throw new Error('Not an agent-move bundle (manifest.json missing or wrong).');
    if (manifest.format > FORMAT_VERSION)
      throw new Error(`Bundle format ${manifest.format} is newer than this agent-move supports. Update agent-move.`);
    return { dir, manifest };
  } catch (e) {
    await fsp.rm(dir, { recursive: true, force: true });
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
  return {
    manifest,
    mappings,
    projects,
    unknownClaudeProjects,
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
  progress({ phase: 'unpack', done: 0, total: 1 });
  const { dir, manifest } = await unpack(bundle);
  progress({ phase: 'unpack', done: 1, total: 1 });
  try {
    const plan = await planImport(manifest, loc, opts);
    if (opts.dryRun) return { plan, backupDir: null, filesWritten: 0 };

    const rw = new PathRewriter(plan.mappings, currentStyle());
    let backupDir: string | null = null;
    if (opts.backup) {
      progress({ phase: 'backup', done: 0, total: 1 });
      backupDir = await backupTargets(loc, plan);
      progress({ phase: 'backup', done: 1, total: 1 });
    }
    if (backupDir) log(`Backed up existing files to ${backupDir}`);

    let filesWritten = 0;

    // ---- Claude Code ----
    if (plan.targets.claudeDir) {
      const src = path.join(dir, 'claude', 'config');
      const dirMap = new Map<string, string>();
      for (const p of manifest.claude!.projects) {
        if (p.path) dirMap.set(p.dir, encodeClaudeProjectDir(rw.rewrite(p.path)));
      }
      const { files } = await walk(src, () => false);
      log(`Writing ${files.length} Claude Code files to ${loc.claudeDir}`);
      for (const [i, f] of files.entries()) {
        progress({ phase: 'write', tool: 'claude', done: i, total: files.length, path: f.rel });
        // The state file is merged separately below so this machine's login is kept.
        if (path.resolve(loc.claudeDir, ...f.rel.split('/')) === path.resolve(loc.claudeJson)) continue;
        let rel = f.rel;
        const m = /^projects\/([^/]+)(\/.*)$/.exec(rel);
        if (m && dirMap.has(m[1]!)) rel = `projects/${dirMap.get(m[1]!)}${m[2]}`;
        await writeTransformed(f.abs, path.join(loc.claudeDir, ...rel.split('/')), rw);
        filesWritten++;
      }
      progress({ phase: 'write', tool: 'claude', done: files.length, total: files.length });
    }
    if (plan.targets.claudeJson) {
      const incoming = JSON.parse(await fsp.readFile(path.join(dir, 'claude', 'claude.json'), 'utf8')) as Record<string, unknown>;
      const rewritten = rw.rewriteJson(incoming, true) as Record<string, unknown>;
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
    if (plan.targets.codexDir) {
      const src = path.join(dir, 'codex');
      const { files } = await walk(src, () => false);
      log(`Writing ${files.length} Codex files to ${loc.codexDir}`);
      for (const [i, f] of files.entries()) {
        progress({ phase: 'write', tool: 'codex', done: i, total: files.length, path: f.rel });
        await writeTransformed(f.abs, path.join(loc.codexDir, ...f.rel.split('/')), rw);
        filesWritten++;
      }
      progress({ phase: 'write', tool: 'codex', done: files.length, total: files.length });
    }
    return { plan, backupDir, filesWritten };
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
}

/** The new machine keeps its own login, ids and caches; everything else comes from the bundle. */
export function mergeClaudeJson(existing: Record<string, unknown>, incoming: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...existing, ...incoming };
  for (const [k, v] of Object.entries(existing)) if (isMachineLocalClaudeKey(k)) out[k] = v;
  const ep = existing.projects as Record<string, unknown> | undefined;
  const ip = incoming.projects as Record<string, unknown> | undefined;
  if (ep || ip) out.projects = { ...(ep ?? {}), ...(ip ?? {}) };
  const em = existing.mcpServers as Record<string, unknown> | undefined;
  const im = incoming.mcpServers as Record<string, unknown> | undefined;
  if (em || im) out.mcpServers = { ...(em ?? {}), ...(im ?? {}) };
  return out;
}

async function writeTransformed(src: string, dest: string, rw: PathRewriter): Promise<void> {
  if (rw.isEmpty) return copyFile(src, dest);
  const ext = path.extname(src).toLowerCase();
  if (ext === '.jsonl') {
    // Conversation history: only rewrite values that are whole paths (cwd, file_path, ...).
    return transformJsonl(src, dest, (v) => rw.rewriteJson(v, false));
  }
  if (ext === '.json') {
    const text = await fsp.readFile(src, 'utf8');
    try {
      const v = JSON.parse(text) as unknown;
      const r = rw.rewriteJson(v, true);
      const out = JSON.stringify(r) === JSON.stringify(v) ? text : JSON.stringify(r, null, 2) + '\n';
      return writeFile(dest, out);
    } catch {
      return copyFile(src, dest);
    }
  }
  if (ext === '.toml') return writeFile(dest, rw.rewriteToml(await fsp.readFile(src, 'utf8')));
  return copyFile(src, dest);
}

export const BACKUP_INFO = 'backup.json';

export interface BackupInfo {
  createdAt: string;
  /** For each target: its path and whether it existed (and so was copied into the backup). */
  targets: { name: 'claude' | 'claude.json' | 'codex'; path: string; existed: boolean }[];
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
