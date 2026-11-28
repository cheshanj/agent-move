import fs from 'node:fs';
import fsp from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import os from 'node:os';
import path from 'node:path';
import * as tar from 'tar';
import { copyFile, exists, findCwdInJsonl, sha256File, walk, writeFile, type Entry } from './fsutil.js';
import { snapshotDb } from './sqlite.js';
import { findRunningAgents } from './processes.js';
import type { Locations } from './locations.js';
import { FORMAT_VERSION, type BundleFile, type ClaudeProject, type Manifest } from './manifest.js';
import { currentStyle } from './rewrite.js';
import {
  CLAUDE_EXCLUDE_TOP,
  CODEX_EXCLUDE_TOP,
  CODEX_HISTORY_DB,
  codexProjectsFromToml,
  encodeClaudeProjectDir,
  isSqliteFile,
  SQLITE_SIDECAR,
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
  /** Abort to stop; the partial bundle and temp files are removed. */
  signal?: AbortSignal;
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
  rel === 'sessions' || rel === 'archived_sessions' || rel === 'history.jsonl' || CODEX_HISTORY_DB.test(rel);

export async function exportBundle(loc: Locations, opts: ExportOptions): Promise<ExportResult> {
  const log = opts.log ?? (() => {});
  const progress = throttle(opts.onProgress);
  const signal = opts.signal;
  signal?.throwIfAborted();
  const stage = await fsp.mkdtemp(path.join(os.tmpdir(), 'agent-move-'));
  const outAbs = path.resolve(opts.out);
  const skipped: string[] = [];
  const warnings: string[] = [];
  const errors: { path: string; message: string }[] = [];
  let wroteOut = false;
  const running = await findRunningAgents();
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
      errors,
    };
    for (const tool of new Set(running.map((r) => r.tool))) {
      warnings.push(
        `${tool === 'claude' ? 'Claude Code' : 'Codex'} was running during export; files it was writing may be slightly out of date.`,
      );
    }
    const isOut = (abs: string) => path.resolve(abs) === outAbs;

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
            (!isDir && path.resolve(loc.claudeDir, ...rel.split('/')) === path.resolve(loc.claudeJson)) ||
            (!isDir && isOut(path.join(loc.claudeDir, rel))),
          )
        : { files: [], skipped: [], symlinks: [], errors: [] };
      errors.push(...w.errors.map((e) => ({ path: `~/.claude/${e.rel}`, message: e.message })));
      skipped.push(...w.skipped.map((s) => `claude: ${s}`), ...w.symlinks.map((s) => `claude: ${s} (symlink)`));
      w.files = await collect('claude', '~/.claude', w.files, path.join(stage, 'claude', 'config'));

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
        (rel, isDir) =>
          shouldSkip(rel, CODEX_EXCLUDE_TOP, isDir) ||
          (!opts.history && CODEX_HISTORY(rel)) ||
          (!isDir && isOut(path.join(loc.codexDir, rel))),
      );
      errors.push(...w.errors.map((e) => ({ path: `~/.codex/${e.rel}`, message: e.message })));
      skipped.push(...w.skipped.map((s) => `codex: ${s}`), ...w.symlinks.map((s) => `codex: ${s} (symlink)`));
      const codexRunning = running.some((r) => r.tool === 'codex');
      w.files = await collect('codex', '~/.codex', w.files, path.join(stage, 'codex'), codexRunning);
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

    // Checksums for every staged file, verified on import.
    const staged = await walk(stage, () => false);
    const files: BundleFile[] = [];
    for (const f of staged.files) {
      signal?.throwIfAborted();
      const st = await fsp.stat(f.abs);
      files.push({ path: f.rel, size: st.size, sha256: await sha256File(f.abs) });
    }
    manifest.files = files;
    if (errors.length) warnings.push(`${errors.length} file(s) or folder(s) could not be read; the bundle is incomplete.`);

    await writeFile(path.join(stage, 'manifest.json'), JSON.stringify(manifest, null, 2));
    await fsp.mkdir(path.dirname(outAbs), { recursive: true });
    const top = ['manifest.json', ...(manifest.claude ? ['claude'] : []), ...(manifest.codex ? ['codex'] : [])];
    const bytesTotal = files.reduce((a, f) => a + f.size, 0);
    const sizes = new Map(files.map((f) => [f.path, f.size]));
    let packed = 0;
    let done = 0;
    progress({ phase: 'pack', done: 0, total: files.length, bytesDone: 0, bytesTotal });
    wroteOut = true;
    const packer = tar.c(
      {
        gzip: true,
        cwd: stage,
        portable: true,
        onWriteEntry: (entry) => {
          const size = sizes.get(entry.path.replace(/^\.\//, ''));
          if (size === undefined) return;
          packed += size;
          done++;
          progress({ phase: 'pack', done, total: files.length, path: entry.path, bytesDone: packed, bytesTotal });
        },
      },
      top,
    );
    // pipeline() closes the output file on abort, so it can be removed (Windows keeps open files locked).
    await pipeline(packer as unknown as NodeJS.ReadableStream, fs.createWriteStream(outAbs), ...(signal ? [{ signal }] : []));
    progress({ phase: 'pack', done: files.length, total: files.length, bytesDone: bytesTotal, bytesTotal });
    // The bundle holds private history: keep it readable by the owner only.
    await fsp.chmod(outAbs, 0o600).catch(() => {});
    return { out: outAbs, manifest, skipped };
  } catch (e) {
    if (wroteOut) await fsp.rm(outAbs, { force: true, maxRetries: 10, retryDelay: 50 });
    throw e;
  } finally {
    await fsp.rm(stage, { recursive: true, force: true });
  }

  /**
   * Copy files into the stage. SQLite databases are snapshotted (their -wal/-shm
   * sidecars are then left out). Unreadable files are recorded, not fatal.
   * Returns the files that were copied.
   */
  async function collect(tool: 'claude' | 'codex', label: string, input: Entry[], destRoot: string, appRunning = false): Promise<Entry[]> {
    log(`Copying ${input.length} files from ${label}`);
    const sized: (Entry & { size: number })[] = [];
    for (const f of input) {
      try {
        sized.push({ ...f, size: (await fsp.stat(f.abs)).size });
      } catch (e) {
        errors.push({ path: `${label}/${f.rel}`, message: (e as NodeJS.ErrnoException).code ?? (e as Error).message });
      }
    }
    const snapshotted = new Set<string>();
    const bytesTotal = sized.reduce((a, f) => a + f.size, 0);
    let bytesDone = 0;
    const copied: Entry[] = [];
    for (const [i, f] of sized.entries()) {
      signal?.throwIfAborted();
      progress({ phase: 'collect', tool, done: i, total: sized.length, path: f.rel, bytesDone, bytesTotal });
      const dest = path.join(destRoot, ...f.rel.split('/'));
      const side = SQLITE_SIDECAR.exec(f.rel);
      if (side && snapshotted.has(side[1]!)) {
        skipped.push(`${tool}: ${f.rel} (database sidecar, included in snapshot)`);
        bytesDone += f.size;
        continue;
      }
      try {
        if (isSqliteFile(f.rel)) {
          await fsp.mkdir(path.dirname(dest), { recursive: true });
          if (await snapshotDb(f.abs, dest)) {
            snapshotted.add(f.rel);
          } else {
            await copyFile(f.abs, dest);
            if (appRunning)
              warnings.push(`${label}/${f.rel} was copied while ${tool === 'codex' ? 'Codex' : 'Claude Code'} was running and may be inconsistent. Close it and export again to be safe.`);
          }
        } else {
          await copyFile(f.abs, dest);
        }
        copied.push(f);
      } catch (e) {
        errors.push({ path: `${label}/${f.rel}`, message: (e as NodeJS.ErrnoException).code ?? (e as Error).message });
      }
      bytesDone += f.size;
    }
    // Sidecars normally sort after their database; this catches any copied before it.
    for (const db of snapshotted) {
      for (const suffix of ['-wal', '-shm', '-journal']) {
        const p = path.join(destRoot, ...(db + suffix).split('/'));
        if (await exists(p)) {
          await fsp.rm(p, { force: true });
          const idx = copied.findIndex((c) => c.rel === db + suffix);
          if (idx >= 0) copied.splice(idx, 1);
        }
      }
    }
    progress({ phase: 'collect', tool, done: sized.length, total: sized.length, bytesDone: bytesTotal, bytesTotal });
    return copied;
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
