import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import * as tar from 'tar';
import { copyFile, exists, findCwdInJsonl, walk, writeFile } from './fsutil.js';
import type { Locations } from './locations.js';
import { FORMAT_VERSION, type ClaudeProject, type Manifest } from './manifest.js';
import { currentStyle } from './rewrite.js';
import {
  CLAUDE_EXCLUDE_TOP,
  CODEX_EXCLUDE_TOP,
  codexProjectsFromToml,
  encodeClaudeProjectDir,
  findSecretLikeKeys,
  findSecretLikeTomlKeys,
  sanitizeClaudeJson,
  shouldSkip,
} from './rules.js';
import { VERSION } from './version.js';
import { throttle, type ProgressFn } from './progress.js';

export interface ExportOptions {
  out: string;
  claude: boolean;
  codex: boolean;
  history: boolean;
  log?: (msg: string) => void;
  onProgress?: ProgressFn;
}

export interface ExportResult {
  out: string;
  manifest: Manifest;
  skipped: string[];
}

const CLAUDE_HISTORY = (rel: string, isDir: boolean) =>
  (!isDir && rel.startsWith('projects/') && rel.endsWith('.jsonl')) ||
  // per-session subfolders (tool results, subagent transcripts) next to the .jsonl
  (isDir && /^projects\/[^/]+\/[0-9a-f-]{36}$/.test(rel)) ||
  rel === 'history.jsonl' ||
  rel === 'file-history' ||
  rel === 'todos';

const CODEX_HISTORY = (rel: string) =>
  rel === 'sessions' || rel === 'archived_sessions' || rel === 'history.jsonl';

export async function exportBundle(loc: Locations, opts: ExportOptions): Promise<ExportResult> {
  const log = opts.log ?? (() => {});
  const progress = throttle(opts.onProgress);
  const stage = await fsp.mkdtemp(path.join(os.tmpdir(), 'agent-move-'));
  const skipped: string[] = [];
  const warnings: string[] = [];
  try {
    const manifest: Manifest = {
      format: FORMAT_VERSION,
      tool: 'agent-move',
      toolVersion: VERSION,
      createdAt: new Date().toISOString(),
      source: {
        platform: process.platform,
        style: currentStyle(),
        home: loc.home,
        claudeDir: loc.claudeDir,
        codexDir: loc.codexDir,
      },
      includesHistory: opts.history,
      claude: null,
      codex: null,
      warnings,
    };

    // ---- Claude Code ----
    const hasClaudeDir = await exists(loc.claudeDir);
    const hasClaudeJson = await exists(loc.claudeJson);
    if (opts.claude && (hasClaudeDir || hasClaudeJson)) {
      log(`Collecting Claude Code from ${loc.claudeDir}`);
      const w = hasClaudeDir
        ? await walk(loc.claudeDir, (rel, isDir) =>
            shouldSkip(rel, CLAUDE_EXCLUDE_TOP, isDir) ||
            (!opts.history && CLAUDE_HISTORY(rel, isDir)) ||
            // With CLAUDE_CONFIG_DIR the state file lives inside the dir; it only travels sanitized.
            (!isDir && path.resolve(loc.claudeDir, ...rel.split('/')) === path.resolve(loc.claudeJson)),
          )
        : { files: [], skipped: [], symlinks: [] };
      skipped.push(...w.skipped.map((s) => `claude: ${s}`), ...w.symlinks.map((s) => `claude: ${s} (symlink)`));
      for (const [i, f] of w.files.entries()) {
        progress({ phase: 'collect', tool: 'claude', done: i, total: w.files.length, path: f.rel });
        await copyFile(f.abs, path.join(stage, 'claude', 'config', ...f.rel.split('/')));
      }
      progress({ phase: 'collect', tool: 'claude', done: w.files.length, total: w.files.length });

      let claudeJson: Record<string, unknown> | null = null;
      if (hasClaudeJson) {
        const parsed = JSON.parse(await fsp.readFile(loc.claudeJson, 'utf8')) as Record<string, unknown>;
        const { value, removed } = sanitizeClaudeJson(parsed);
        claudeJson = value;
        skipped.push(...removed.map((k) => `claude: .claude.json key "${k}"`));
        const secrets = findSecretLikeKeys(value);
        if (secrets.length)
          warnings.push(`~/.claude.json contains secret-looking values that were kept: ${secrets.join(', ')}`);
        await writeFile(path.join(stage, 'claude', 'claude.json'), JSON.stringify(value, null, 2));
      }
      for (const f of w.files.filter((f) => /^settings(\.local)?\.json$/.test(f.rel))) {
        try {
          const secrets = findSecretLikeKeys(JSON.parse(await fsp.readFile(f.abs, 'utf8')));
          if (secrets.length) warnings.push(`~/.claude/${f.rel} contains secret-looking values that were kept: ${secrets.join(', ')}`);
        } catch {
          /* not JSON */
        }
      }

      const projects = await detectClaudeProjects(loc.claudeDir, claudeJson);
      manifest.claude = { included: true, hasClaudeJson, fileCount: w.files.length, projects };
    }

    // ---- Codex ----
    if (opts.codex && (await exists(loc.codexDir))) {
      log(`Collecting Codex from ${loc.codexDir}`);
      const w = await walk(
        loc.codexDir,
        (rel, isDir) => shouldSkip(rel, CODEX_EXCLUDE_TOP, isDir) || (!opts.history && CODEX_HISTORY(rel)),
      );
      skipped.push(...w.skipped.map((s) => `codex: ${s}`), ...w.symlinks.map((s) => `codex: ${s} (symlink)`));
      for (const [i, f] of w.files.entries()) {
        progress({ phase: 'collect', tool: 'codex', done: i, total: w.files.length, path: f.rel });
        await copyFile(f.abs, path.join(stage, 'codex', ...f.rel.split('/')));
      }
      progress({ phase: 'collect', tool: 'codex', done: w.files.length, total: w.files.length });
      let projects: string[] = [];
      const cfg = w.files.find((f) => f.rel === 'config.toml');
      if (cfg) {
        const text = await fsp.readFile(cfg.abs, 'utf8');
        projects = codexProjectsFromToml(text);
        const secrets = findSecretLikeTomlKeys(text);
        if (secrets.length) warnings.push(`~/.codex/config.toml contains secret-looking values that were kept: ${secrets.join(', ')}`);
      }
      manifest.codex = { included: true, fileCount: w.files.length, projects };
    }

    if (!manifest.claude && !manifest.codex) {
      throw new Error(
        `Nothing to export: no Claude Code data at ${loc.claudeDir} and no Codex data at ${loc.codexDir}.`,
      );
    }

    await writeFile(path.join(stage, 'manifest.json'), JSON.stringify(manifest, null, 2));
    await fsp.mkdir(path.dirname(path.resolve(opts.out)), { recursive: true });
    const top = ['manifest.json', ...(manifest.claude ? ['claude'] : []), ...(manifest.codex ? ['codex'] : [])];
    progress({ phase: 'pack', done: 0, total: 1 });
    await tar.c({ gzip: true, file: opts.out, cwd: stage, portable: true }, top);
    progress({ phase: 'pack', done: 1, total: 1 });
    // The bundle holds private history: keep it readable by the owner only.
    await fsp.chmod(opts.out, 0o600).catch(() => {});
    return { out: path.resolve(opts.out), manifest, skipped };
  } finally {
    await fsp.rm(stage, { recursive: true, force: true });
  }
}

async function detectClaudeProjects(
  claudeDir: string,
  claudeJson: Record<string, unknown> | null,
): Promise<ClaudeProject[]> {
  const projectsDir = path.join(claudeDir, 'projects');
  const known = Object.keys((claudeJson?.projects as Record<string, unknown> | undefined) ?? {});
  const byEncoding = new Map(known.map((p) => [encodeClaudeProjectDir(p), p]));
  let dirs: string[] = [];
  try {
    dirs = (await fsp.readdir(projectsDir, { withFileTypes: true })).filter((d) => d.isDirectory()).map((d) => d.name);
  } catch {
    return [];
  }
  const out: ClaudeProject[] = [];
  for (const dir of dirs.sort()) {
    let found: string | null = byEncoding.get(dir) ?? null;
    if (!found) {
      const files = (await fsp.readdir(path.join(projectsDir, dir))).filter((f) => f.endsWith('.jsonl'));
      let fallback: string | null = null;
      for (const f of files) {
        const cwd = await findCwdInJsonl(path.join(projectsDir, dir, f));
        if (cwd && encodeClaudeProjectDir(cwd) === dir) {
          found = cwd;
          break;
        }
        fallback ??= cwd;
      }
      found ??= fallback;
    }
    out.push({ dir, path: found });
  }
  return out;
}
