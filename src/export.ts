import fs from 'node:fs';
import fsp from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import os from 'node:os';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import * as tar from 'tar';
import { copyFile, exists, findCwdInJsonl, mapLimit, sha256File, sizeOf, walk, writeFile, type Entry } from './fsutil.js';
import { snapshotDb } from './sqlite.js';
import { findRunningAgents } from './processes.js';
import type { Locations } from './locations.js';
import { FORMAT_VERSION, type BundleFile, type ClaudeProject, type DevItemRecord, type LinkRecord, type Manifest } from './manifest.js';
import { DEV_LABELS, findDevSetup, scrubText } from './devsetup.js';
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
  parseJsonLenient,
  sanitizeClaudeJson,
  stripMcpSecretsJson,
  stripSecretsJson,
  parseJsonc,
  stripMcpSecretsToml,
  shouldSkip,
  isSecretFile,
  CLAUDE_LOGIN_KEYS,
} from './rules.js';
import { VAULT_FILE, checkPassword, encryptVault, type VaultData } from './vault.js';
import { VERSION } from './version.js';
import { throttle, type ProgressFn } from './progress.js';

export interface ExportOptions {
  out: string;
  claude: boolean;
  codex: boolean;
  history: boolean;
  log?: (msg: string) => void;
  onProgress?: ProgressFn;
  /** Keep API keys and other secret-looking values in MCP server settings (default: blank them). */
  keepSecrets?: boolean;
  /** Abort to stop; the partial bundle and temp files are removed. */
  signal?: AbortSignal;
  /**
   * Lock keys and tokens in an encrypted vault inside the bundle instead of leaving them out.
   * `logins` adds the Claude Code and Codex sign-ins; `secretFiles` adds credential files such as
   * .npmrc, .env or creds.json found in the tool folders. Can't be combined with keepSecrets.
   */
  vault?: { password: string; logins?: boolean; secretFiles?: boolean };
  /**
   * Also take the developer setup around the agents: git config, SSH keys and config, npm/Yarn/pip
   * settings, VS Code settings and extension list, shell and PowerShell profiles. Private keys and
   * credential files go only into the vault (left out without one); keys in text files are blanked.
   */
  dev?: boolean;
  /** With `vault`: write only the vault (keys, tokens, sign-ins), no settings or history. Small and quick. */
  vaultOnly?: boolean;
  /**
   * Where the files go instead of a bundle file (used by snapshots). `out` is then ignored.
   * @internal
   */
  sink?: BundleSink;
}

/** Receives the bundle's files in order, then the manifest. */
export interface BundleSink {
  add(rel: string, abs: string, size: number, mtime: Date, mode: number, signal?: AbortSignal, /** A copy made for this export (not the original file). */ staged?: boolean, /** Bytes of this file read so far. */ onBytes?: (n: number) => void): Promise<{ sha256: string; error?: undefined } | { error: string; sha256?: undefined }>;
  finish(manifest: Manifest): Promise<void>;
  /** Called when the export fails or is cancelled after the first add. */
  abort(): Promise<void>;
}

export interface ExportResult {
  out: string;
  manifest: Manifest;
  skipped: string[];
}

const NO_TOP_EXCLUDES = new Set<string>();

/** Whether `p` is `dir` or inside it (case-insensitive on Windows). */
function isInside(p: string, dir: string): boolean {
  const norm = (x: string) => (process.platform === 'win32' ? path.resolve(x).toLowerCase() : path.resolve(x));
  const r = path.relative(norm(dir), norm(p));
  return r === '' || (!r.startsWith('..') && !path.isAbsolute(r));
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
  if (opts.vaultOnly && !opts.vault) throw new Error('A keys-only export needs a vault password.');
  if (opts.vault) {
    if (opts.keepSecrets) throw new Error('Choose either a vault or keeping keys in plain text, not both.');
    checkPassword(opts.vault.password);
  }
  /** Bundle path -> original content, for the vault. */
  const vaultFiles = new Map<string, Buffer>();
  const stage = await fsp.mkdtemp(path.join(os.tmpdir(), 'agent-move-'));
  const outAbs = path.resolve(opts.out);
  // The bundle is written to a new temporary file next to the destination and renamed into place
  // only once it is complete, so a failed or cancelled export never costs an earlier bundle.
  const partAbs = path.join(path.dirname(outAbs), `.${path.basename(outAbs)}.${process.pid}-${crypto.randomBytes(4).toString('hex')}.partial`);
  const skipped: string[] = [];
  const warnings: string[] = [];
  const errors: { path: string; message: string }[] = [];
  const stripped: string[] = [];
  /** Bundle path -> source file, for files packed directly from the source. */
  const direct = new Map<string, string>();
  let wroteOut = false;
  let sinkStarted = false;
  let written: Promise<void> | undefined;
  let pack: tar.Pack | undefined;
  const links: LinkRecord[] = [];
  /** Home-relative folders (or files) to pack under "home/" because links point into them. */
  const homeRoots = new Set<string>();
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
      strippedSecrets: stripped,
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
            ((!opts.history || opts.vaultOnly) && CLAUDE_HISTORY(rel, isDir)) ||
            // With CLAUDE_CONFIG_DIR the state file lives inside the dir; it only travels sanitized.
            (!isDir && path.resolve(loc.claudeDir, ...rel.split('/')) === path.resolve(loc.claudeJson)) ||
            (!isDir && isOut(path.join(loc.claudeDir, rel))),
          )
        : { files: [], skipped: [], symlinks: [], errors: [] };
      errors.push(...w.errors.map((e) => ({ path: `~/.claude/${e.rel}`, message: e.message })));
      skipped.push(...w.skipped.map((s) => `claude: ${s}`), ...w.symlinks.map((s) => `claude: ${s} (symlink)`));
      await planLinks('claude', loc.claudeDir, '~/.claude', w.symlinks);
      await vaultExtras('claude/config', loc.claudeDir, w.skipped, ['.credentials.json']);
      w.files = await collect('claude', '~/.claude', w.files, path.join(stage, 'claude', 'config'));

      let claudeJson: Record<string, unknown> | null = null;
      if (hasClaudeJson) {
        const parsed = parseJsonLenient(await fsp.readFile(loc.claudeJson, 'utf8')) as Record<string, unknown>;
        const { value, removed } = sanitizeClaudeJson(parsed);
        claudeJson = value;
        skipped.push(...removed.map((k) => `claude: .claude.json key "${k}"`));
        let out: unknown = value;
        if (opts.vault) {
          // The vault keeps the unblanked file, plus the sign-in keys when asked.
          const v: Record<string, unknown> = { ...value };
          if (opts.vault.logins) for (const k of CLAUDE_LOGIN_KEYS) if (k in parsed) v[k] = parsed[k];
          vaultFiles.set('claude/claude.json', Buffer.from(JSON.stringify(v, null, 2)));
        }
        if (!opts.keepSecrets) {
          const r = stripMcpSecretsJson(value);
          out = r.value;
          stripped.push(...r.stripped.map((p) => `~/.claude.json ${p}`));
        } else {
          const secrets = findSecretLikeKeys(value);
          if (secrets.length) warnings.push(`~/.claude.json contains secret-looking values that were kept: ${secrets.join(', ')}`);
        }
        await writeFile(path.join(stage, 'claude', 'claude.json'), JSON.stringify(out, null, 2));
      }
      // Every JSON config, not only settings.json and .mcp.json: plugins keep OAuth client secrets and
      // API tokens in files of their own.
      for (const f of w.files) await scrubJson(f.rel, path.join(stage, 'claude', 'config'), '~/.claude');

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
          ((!opts.history || opts.vaultOnly) && CODEX_HISTORY(rel)) ||
          (!isDir && isOut(path.join(loc.codexDir, rel))),
      );
      errors.push(...w.errors.map((e) => ({ path: `~/.codex/${e.rel}`, message: e.message })));
      skipped.push(...w.skipped.map((s) => `codex: ${s}`), ...w.symlinks.map((s) => `codex: ${s} (symlink)`));
      await planLinks('codex', loc.codexDir, '~/.codex', w.symlinks);
      await vaultExtras('codex', loc.codexDir, w.skipped, ['auth.json', '.credentials.json']);
      const codexRunning = running.some((r) => r.tool === 'codex');
      w.files = await collect('codex', '~/.codex', w.files, path.join(stage, 'codex'), codexRunning);
      let projects: string[] = [];
      const cfg = w.files.find((f) => f.rel === 'config.toml');
      if (cfg) {
        let text = await fsp.readFile(cfg.abs, 'utf8');
        projects = codexProjectsFromToml(text);
        if (!opts.keepSecrets) {
          const r = stripMcpSecretsToml(text);
          if (r.stripped.length) {
            if (opts.vault) vaultFiles.set('codex/config.toml', Buffer.from(text));
            text = r.text;
            await writeFile(path.join(stage, 'codex', 'config.toml'), text);
            stripped.push(...r.stripped.map((p) => `~/.codex/config.toml ${p}`));
            if (r.rebuilt) warnings.push('~/.codex/config.toml was rewritten to remove secrets, so its comments were not kept.');
          }
        }
        const secrets = findSecretLikeTomlKeys(text);
        if (secrets.length) warnings.push(`~/.codex/config.toml contains secret-looking values that were kept: ${secrets.join(', ')}`);
      }
      for (const f of w.files) await scrubJson(f.rel, path.join(stage, 'codex'), '~/.codex');
      manifest.codex = { included: true, fileCount: w.files.length, projects };
    }

    // ---- Folders that links point into (e.g. ~/.agents for linked skills) ----
    if (links.length) {
      manifest.links = links;
      const roots = [...homeRoots].sort().filter((r, i, all) => !all.slice(0, i).some((o) => r === o || r.startsWith(o + '/')));
      let fileCount = 0;
      for (const root of roots) {
        const abs = path.join(loc.home, ...root.split('/'));
        log(`Collecting linked folder ~/${root}`);
        const st = await fsp.stat(abs).catch(() => null);
        if (!st) continue;
        let entries: Entry[];
        let destRoot = path.join(stage, 'home', ...root.split('/'));
        if (st.isDirectory()) {
          const hw = await walk(abs, (rel, isDir) => shouldSkip(rel, NO_TOP_EXCLUDES, isDir) || (!isDir && isOut(path.join(abs, rel))));
          errors.push(...hw.errors.map((e) => ({ path: `~/${root}/${e.rel}`, message: e.message })));
          skipped.push(...hw.skipped.map((x) => `home: ${root}/${x}`), ...hw.symlinks.map((x) => `home: ${root}/${x} (symlink)`));
          entries = hw.files;
        } else {
          destRoot = path.dirname(destRoot);
          entries = [{ rel: path.basename(abs), abs }];
        }
        const copied = await collect('home', `~/${root}`, entries, destRoot);
        fileCount += copied.length;
        const label = st.isDirectory() ? `~/${root}` : `~/${path.posix.dirname(root)}`;
        for (const f of copied) await scrubJson(f.rel, destRoot, label);
      }
      manifest.home = { roots, fileCount };
    }

    // ---- Developer setup ----
    if (opts.dev) {
      const items: DevItemRecord[] = [];
      let extensions: string[] = [];
      for (const src of await findDevSetup(loc.home)) {
        signal?.throwIfAborted();
        const rec: DevItemRecord = { id: src.id, label: DEV_LABELS[src.id], root: src.root, files: [], vaulted: [], blanked: [] };
        const label = src.root === loc.home ? '~' : src.root;
        log(`Collecting ${rec.label}`);
        for (const f of src.files) {
          const bp = `dev/${src.id}/${f.rel}`;
          let content: Buffer;
          try {
            content = await fsp.readFile(f.abs);
          } catch (e) {
            errors.push({ path: f.abs, message: (e as NodeJS.ErrnoException).code ?? (e as Error).message });
            continue;
          }
          if (f.vaultOnly) {
            if (opts.vault) {
              vaultFiles.set(bp, content);
              rec.vaulted.push(f.rel);
            } else if (opts.keepSecrets) {
              // Plain text was chosen on purpose: the key travels readable, with a warning.
              await writeBuf(path.join(stage, ...bp.split('/')), content);
              rec.files.push(f.rel);
              warnings.push(`${label}/${f.rel} (a private key or credential file) was kept in plain text.`);
            } else skipped.push(`dev: ${label}/${f.rel} (private key or credential file; use a vault to move it)`);
            continue;
          }
          const dest = path.join(stage, ...bp.split('/'));
          await writeBuf(dest, content);
          rec.files.push(f.rel);
          if (/\.json$/i.test(f.rel)) {
            const before = stripped.length;
            await scrubJson(f.rel, path.join(stage, 'dev', src.id), label);
            if (stripped.length > before) rec.blanked.push(f.rel);
          } else if (!content.includes(0)) {
            const text = content.toString('utf8');
            const r = scrubText(text);
            if (!r.stripped.length) continue;
            if (opts.keepSecrets) {
              warnings.push(`${label}/${f.rel} contains secret-looking values that were kept: ${[...new Set(r.stripped)].join(', ')}`);
              continue;
            }
            if (opts.vault) vaultFiles.set(bp, content);
            await writeFile(dest, r.text);
            rec.blanked.push(f.rel);
            stripped.push(...[...new Set(r.stripped)].map((k) => `${label}/${f.rel} ${k}`));
          }
        }
        if (src.extensions?.length) extensions = src.extensions;
        if (rec.files.length || rec.vaulted.length || (src.id === 'vscode' && extensions.length)) items.push(rec);
      }
      if (items.length) manifest.dev = { items, ...(extensions.length ? { vscodeExtensions: extensions } : {}) };
    }

    if (!manifest.claude && !manifest.codex) {
      throw new Error(
        `Nothing to export: no Claude Code data at ${loc.claudeDir} and no Codex data at ${loc.codexDir}.`,
      );
    }

    if (opts.vault) {
      const data: VaultData = { files: Object.fromEntries([...vaultFiles].map(([k, v]) => [k, v.toString('base64')])) };
      await fsp.writeFile(path.join(stage, VAULT_FILE), await encryptVault(data, opts.vault.password));
      manifest.vault = { files: [...vaultFiles.keys()].sort(), logins: !!opts.vault.logins };
      log(`Locked ${vaultFiles.size} file(s) with keys or sign-ins in the vault`);
    }

    // Pack: staged files (transformed configs, DB snapshots) plus files streamed from the source.
    // Checksums are computed from the exact bytes written, and the manifest goes last.
    const staged = await walk(stage, () => false);
    const sources = new Map<string, string>(direct);
    for (const f of staged.files) sources.set(f.rel, f.abs);
    if (opts.vaultOnly) {
      // Only the vault travels; the manifest still describes where each key goes.
      for (const k of [...sources.keys()]) if (k !== VAULT_FILE) sources.delete(k);
      manifest.vaultOnly = true;
      manifest.includesHistory = false;
    }
    const list: { rel: string; abs: string; size: number; mtime: Date; mode: number }[] = [];
    // The vault goes first, so a password can be checked without reading the whole bundle.
    const order = (a: string, b: string) => (a === VAULT_FILE ? -1 : b === VAULT_FILE ? 1 : a < b ? -1 : a > b ? 1 : 0);
    const sorted = [...sources.entries()].sort(([a], [b]) => order(a, b));
    const stats = await mapLimit(sorted, 32, ([, abs]) => fsp.stat(abs).catch((e: Error) => e));
    for (const [i, [rel, abs]] of sorted.entries()) {
      try {
        const st = stats[i]!;
        if (st instanceof Error) throw st;
        list.push({ rel, abs, size: st.size, mtime: st.mtime, mode: st.mode & 0o777 });
      } catch (e) {
        const code = (e as NodeJS.ErrnoException).code;
        if (code === 'ENOENT') skipped.push(`${rel} (deleted while reading)`);
        else errors.push({ path: rel, message: code ?? (e as Error).message });
      }
    }
    const files: BundleFile[] = [];
    const bytesTotal = list.reduce((a, f) => a + f.size, 0);
    let bytesDone = 0;
    if (opts.sink) {
      const sink = opts.sink;
      sinkStarted = true;
      progress({ phase: 'pack', done: 0, total: list.length, bytesDone, bytesTotal });
      for (const [i, f] of list.entries()) {
        signal?.throwIfAborted();
        progress({ phase: 'pack', done: i, total: list.length, path: f.rel, bytesDone, bytesTotal });
        // Progress within a file too, so a multi-GB database doesn't look stuck.
        const r = await sink.add(f.rel, f.abs, f.size, f.mtime, f.mode, signal, isInside(f.abs, stage), (k) =>
          progress({ phase: 'pack', done: i, total: list.length, path: f.rel, bytesDone: bytesDone + k, bytesTotal }),
        );
        // A file the app deleted while the snapshot ran (caches, temp files) is simply gone, not an error.
        if (r.error === 'ENOENT') skipped.push(`${f.rel} (deleted while reading)`);
        else if (r.error) errors.push({ path: f.rel, message: r.error });
        else files.push({ path: f.rel, size: f.size, sha256: r.sha256! });
        bytesDone += f.size;
      }
      if (errors.length) warnings.push(`${errors.length} file(s) or folder(s) could not be read; the snapshot is incomplete.`);
      manifest.files = files;
      signal?.throwIfAborted();
      await sink.finish(manifest);
      sinkStarted = false;
      progress({ phase: 'pack', done: list.length, total: list.length, bytesDone: bytesTotal, bytesTotal });
      return { out: '', manifest, skipped };
    }
    await fsp.mkdir(path.dirname(outAbs), { recursive: true });
    // A new file ('wx' fails if it exists), owner-only before any data goes in.
    await fsp.writeFile(partAbs, '', { flag: 'wx', mode: 0o600 });
    pack = new tar.Pack({ gzip: true, portable: true });
    wroteOut = true;
    const acl = await restrictToOwner(partAbs);
    if (acl) warnings.push(acl);
    written = pipeline(pack as unknown as NodeJS.ReadableStream, fs.createWriteStream(partAbs, { flags: 'r+' }), ...(signal ? [{ signal }] : []));
    written.catch(() => {}); // awaited below; avoid an unhandled rejection while packing
    progress({ phase: 'pack', done: 0, total: list.length, bytesDone, bytesTotal });
    for (const [i, f] of list.entries()) {
      signal?.throwIfAborted();
      progress({ phase: 'pack', done: i, total: list.length, path: f.rel, bytesDone, bytesTotal });
      const r = await addEntry(pack, f.rel, f.abs, f.size, f.mtime, f.mode, signal, (k) =>
        progress({ phase: 'pack', done: i, total: list.length, path: f.rel, bytesDone: bytesDone + k, bytesTotal }),
      );
      if (r.error) errors.push({ path: f.rel, message: r.error });
      else files.push({ path: f.rel, size: f.size, sha256: r.sha256! });
      bytesDone += f.size;
    }
    if (errors.length) warnings.push(`${errors.length} file(s) or folder(s) could not be read; the bundle is incomplete.`);
    manifest.files = files;
    const manifestBuf = Buffer.from(JSON.stringify(manifest, null, 2));
    const mEntry = new tar.ReadEntry(new tar.Header({ path: 'manifest.json', mode: 0o644, size: manifestBuf.length, mtime: new Date(), type: 'File' }));
    pack.add(mEntry);
    mEntry.end(manifestBuf);
    pack.end();
    await written;
    progress({ phase: 'pack', done: list.length, total: list.length, bytesDone: bytesTotal, bytesTotal });
    // The bundle holds private history: keep it readable by the owner only.
    await fsp.chmod(partAbs, 0o600).catch(() => {});
    await fsp.rename(partAbs, outAbs);
    wroteOut = false;
    return { out: outAbs, manifest, skipped };
  } catch (e) {
    if (sinkStarted) await opts.sink!.abort().catch(() => {});
    if (wroteOut) {
      // Let the output stream settle (open/close) first, or the file can reappear after removal.
      pack?.destroy();
      await written?.catch(() => {});
      await fsp.rm(partAbs, { force: true, maxRetries: 10, retryDelay: 50 });
    }
    throw e;
  } finally {
    await fsp.rm(stage, { recursive: true, force: true });
  }

  /**
   * Copy files into the stage. SQLite databases are snapshotted (their -wal/-shm
   * sidecars are then left out). Unreadable files are recorded, not fatal.
   * Returns the files that were copied.
   */
  async function collect(tool: 'claude' | 'codex' | 'home', label: string, input: Entry[], destRoot: string, appRunning = false): Promise<Entry[]> {
    log(`Copying ${input.length} files from ${label}`);
    const sized: (Entry & { size: number })[] = [];
    const stats = await mapLimit(input, 32, (f) => fsp.stat(f.abs).catch((e: Error) => e));
    for (const [i, f] of input.entries()) {
      try {
        const st = stats[i]!;
        if (st instanceof Error) throw st;
        sized.push({ ...f, size: st.size });
      } catch (e) {
        const code = (e as NodeJS.ErrnoException).code;
        if (code === 'ENOENT') skipped.push(`${tool}: ${f.rel} (deleted while reading)`);
        else errors.push({ path: `${label}/${f.rel}`, message: code ?? (e as Error).message });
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
        if (opts.vaultOnly && !/\.(json|toml)$/i.test(f.rel)) {
          // A keys-only export reads just the config files that can hold keys.
          bytesDone += f.size;
          continue;
        }
        if (isSqliteFile(f.rel)) {
          await fsp.mkdir(path.dirname(dest), { recursive: true });
          if (await snapshotDb(f.abs, dest)) {
            snapshotted.add(f.rel);
          } else {
            await copyFile(f.abs, dest);
            if (appRunning)
              warnings.push(`${label}/${f.rel} was copied while ${tool === 'codex' ? 'Codex' : 'Claude Code'} was running and may be inconsistent. Close it and export again to be safe.`);
          }
        } else if (/\.(json|toml)$/i.test(f.rel)) {
          // Small config files are copied so secrets can be blanked in the copy.
          await copyFile(f.abs, dest);
        } else {
          // Everything else is streamed straight from the source into the bundle (no temp copy).
          direct.set(path.relative(stage, dest).split(path.sep).join('/'), f.abs);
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
        const key = path.relative(stage, p).split(path.sep).join('/');
        if (direct.delete(key)) {
          const idx = copied.findIndex((c) => c.rel === db + suffix);
          if (idx >= 0) copied.splice(idx, 1);
        }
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

  /**
   * With a vault: add the sign-in files (when logins are on) and, when asked, credential files
   * the walk left out (.npmrc, .env, creds.json...). They travel only inside the vault.
   */
  async function vaultExtras(bundleRoot: string, toolDir: string, skippedRels: string[], loginFiles: string[]): Promise<void> {
    if (!opts.vault) return;
    const rels = new Set<string>();
    if (opts.vault.logins) for (const f of loginFiles) rels.add(f);
    // Sign-in files stay behind when sign-ins were left out, even if credential files were asked for.
    if (opts.vault.secretFiles)
      for (const r of skippedRels) if (!r.endsWith('/') && isSecretFile(r) && (opts.vault.logins || !loginFiles.includes(r))) rels.add(r);
    for (const rel of rels) {
      const abs = path.join(toolDir, ...rel.split('/'));
      const st = await fsp.stat(abs).catch(() => null);
      if (!st?.isFile()) continue;
      if (st.size > 1024 * 1024) {
        warnings.push(`${bundleRoot}/${rel} is larger than 1 MB and was not put in the vault.`);
        continue;
      }
      vaultFiles.set(`${bundleRoot}/${rel}`, await fsp.readFile(abs));
    }
  }

  /**
   * Links (and Windows junctions) in a tool folder. One that points elsewhere in the home folder
   * (a linked skill in ~/.agents, say) is recorded, and what it points to is packed under "home/"
   * so import can recreate both. Links into node_modules or within the tool folder are left out
   * (they are rebuilt or recreated by the tool); links outside the home folder get a warning.
   */
  async function planLinks(tool: 'claude' | 'codex', toolDir: string, label: string, rels: string[]): Promise<void> {
    const outside: string[] = [];
    // Compare real paths (macOS temp folders, for one, sit behind a /var -> /private/var link).
    const realToolDir = await fsp.realpath(toolDir).catch(() => toolDir);
    const home = await fsp.realpath(loc.home).catch(() => loc.home);
    for (const rel of rels) {
      if (/(^|\/)node_modules(\/|$)/.test(rel)) continue;
      let target: string;
      try {
        target = await fsp.realpath(path.join(toolDir, ...rel.split('/')));
      } catch {
        skipped.push(`${tool}: ${rel} (broken link)`);
        continue;
      }
      if (/[\\/]node_modules([\\/]|$)/.test(target) || isInside(target, realToolDir)) continue;
      if (!isInside(target, home)) {
        outside.push(rel);
        continue;
      }
      const st = await fsp.stat(target).catch(() => null);
      if (!st) continue;
      const hrel = path.relative(home, target).split(path.sep).join('/');
      links.push({ tool, path: rel, target: hrel, kind: st.isDirectory() ? 'dir' : 'file' });
      // A small dot-folder such as ~/.agents travels whole (its hooks and settings belong together).
      const top = hrel.split('/')[0]!;
      const topAbs = path.join(home, top);
      const small = top.startsWith('.') && top !== hrel && (await sizeOf(topAbs)) <= 200 * 1024 * 1024;
      homeRoots.add(small ? top : hrel);
    }
    for (const l of outside.slice(0, 5))
      warnings.push(`${label}/${l} is a link to a folder outside your home folder and was not copied. Copy what it points to on the new computer.`);
    if (outside.length > 5) warnings.push(`${outside.length - 5} more link(s) in ${label} point outside your home folder and were not copied.`);
  }

  /**
   * Blank secrets in a staged .json copy (or, with keepSecrets, warn about them). MCP server and env
   * blocks get the full check (key names, token-shaped values, args, URLs); everywhere else in the file,
   * values whose key clearly names a secret are blanked. A file that isn't plain JSON (BOM handled;
   * comments, trailing commas) is cleaned by text matching instead of being copied as it is.
   */
  async function scrubJson(rel: string, stagedRoot: string, label: string): Promise<void> {
    if (!/\.json$/i.test(rel)) return;
    const staged = path.join(stagedRoot, ...rel.split('/'));
    let text: string;
    try {
      text = await fsp.readFile(staged, 'utf8');
    } catch {
      return; // not copied
    }
    const where = `${label}/${rel}`;
    let hits: string[];
    let cleaned: string | null = null;
    let parsed: unknown;
    let jsonc = false;
    try {
      parsed = parseJsonLenient(text);
    } catch {
      try {
        // Comments or trailing commas (VS Code settings, hand-edited configs): parse those too, so
        // args, URLs and env blocks get the same full check as plain JSON.
        parsed = parseJsonc(text);
        jsonc = true;
      } catch {
        // Can't be checked for keys: it never travels readable (only inside the vault, if there is one).
        await fsp.rm(staged, { force: true });
        if (opts.vault) vaultFiles.set(path.relative(stage, staged).split(path.sep).join('/'), Buffer.from(text));
        if (opts.keepSecrets) {
          await writeFile(staged, text);
          warnings.push(`${where} isn't valid JSON, so it couldn't be checked for keys; it was kept as it is.`);
          return;
        }
        warnings.push(
          `${where} isn't valid JSON, so it couldn't be checked for keys and was left out${opts.vault ? ' of the readable part (it is in the vault)' : ''}. Copy it by hand if you need it.`,
        );
        return;
      }
    }
    {
      // .mcp.json holds servers either under "mcpServers" or at the top level (plugins).
      const p = parsed as Record<string, unknown>;
      const wrap = rel.endsWith('.mcp.json') && !!p && typeof p === 'object' && !Array.isArray(p) && !('mcpServers' in p);
      const r = stripSecretsJson(wrap ? { mcpServers: p } : parsed, ['mcpServers', 'env'], { everywhere: true });
      hits = r.stripped;
      if (hits.length) {
        const value = wrap ? (r.value as Record<string, unknown>).mcpServers : r.value;
        const indent = /^\uFEFF?[\[{]\s*\n(\s+)/.exec(text)?.[1]?.length ?? (jsonc ? 2 : 0);
        cleaned = JSON.stringify(value, null, indent) + (text.endsWith('\n') ? '\n' : '');
        if (jsonc && !opts.keepSecrets)
          warnings.push(`${where} had comments; keys in it were blanked, so the readable copy has no comments${opts.vault ? ' (the vault keeps the original)' : ''}.`);
      }
    }
    if (!hits.length) return;
    if (opts.keepSecrets) {
      warnings.push(`${where} contains secret-looking values that were kept: ${hits.join(', ')}`);
      return;
    }
    if (cleaned !== null && cleaned !== text) {
      if (opts.vault) vaultFiles.set(path.relative(stage, staged).split(path.sep).join('/'), Buffer.from(text));
      await writeFile(staged, cleaned);
    }
    stripped.push(...hits.map((h) => `${where} ${h}`));
  }
}

/**
 * Limit a file to the current user on Windows, where chmod doesn't change who can read it: remove
 * inherited permissions and grant only this account. Returns a warning when that wasn't possible
 * (FAT/exFAT USB drives have no permissions; some network shares refuse ACL changes).
 */
async function restrictToOwner(file: string): Promise<string | void> {
  if (process.platform !== 'win32') return;
  const user = process.env.USERDOMAIN ? `${process.env.USERDOMAIN}\\${os.userInfo().username}` : os.userInfo().username;
  try {
    await promisify(execFile)('icacls', [file, '/inheritance:r', '/grant:r', `${user}:F`], { windowsHide: true, timeout: 30_000 });
  } catch {
    return `Couldn't limit ${path.basename(file)} to your account (the drive may not support permissions, such as a FAT/exFAT USB stick or some network shares). Anyone who can open the drive can read it.`;
  }
}

async function writeBuf(dest: string, data: Buffer): Promise<void> {
  await fsp.mkdir(path.dirname(dest), { recursive: true });
  await fsp.writeFile(dest, data);
}

/**
 * Stream one file into the archive as an entry of exactly `size` bytes, hashing what is written.
 * A file that grows meanwhile is cut at `size`; one that shrinks or fails is padded and reported.
 */
export async function addEntry(
  pack: tar.Pack,
  name: string,
  abs: string,
  size: number,
  mtime: Date,
  mode: number,
  signal?: AbortSignal,
  onBytes?: (n: number) => void,
): Promise<{ sha256: string; error?: undefined } | { error: string; sha256?: undefined }> {
  const { createHash } = await import('node:crypto');
  const entry = new tar.ReadEntry(new tar.Header({ path: name, mode: mode || 0o644, size, mtime, type: 'File' }));
  pack.add(entry);
  const hash = createHash('sha256');
  if (size === 0) {
    entry.end();
    return { sha256: hash.digest('hex') };
  }
  let n = 0;
  let error: string | undefined;
  await new Promise<void>((resolve) => {
    const rs = fs.createReadStream(abs, { start: 0, end: size - 1, highWaterMark: 1 << 20 });
    const onAbort = () => rs.destroy(new Error('aborted'));
    signal?.addEventListener('abort', onAbort, { once: true });
    rs.on('data', (c: string | Buffer) => {
      const chunk = c as Buffer;
      hash.update(chunk);
      n += chunk.length;
      onBytes?.(n);
      if (!entry.write(chunk)) {
        rs.pause();
        entry.once('drain', () => rs.resume());
      }
    });
    const done = (e?: Error) => {
      signal?.removeEventListener('abort', onAbort);
      if (e) error = (e as NodeJS.ErrnoException).code ?? e.message;
      resolve();
    };
    rs.on('end', () => done());
    rs.on('error', done);
  });
  // A cancel stops here: the archive is thrown away, and waiting to fill it would never end
  // because nothing reads it any more.
  signal?.throwIfAborted();
  if (n < size) {
    // Keep the archive valid: fill the rest of the entry.
    error ??= 'file shrank while reading';
    let left = size - n;
    const zero = Buffer.alloc(Math.min(left, 1 << 20));
    while (left > 0) {
      const c = zero.subarray(0, Math.min(left, zero.length));
      if (!entry.write(c)) {
        await new Promise<void>((resolve, reject) => {
          const onAbort = () => reject(signal!.reason);
          signal?.addEventListener('abort', onAbort, { once: true });
          entry.once('drain', () => {
            signal?.removeEventListener('abort', onAbort);
            resolve();
          });
        });
      }
      left -= c.length;
    }
  }
  entry.end();
  signal?.throwIfAborted();
  return error ? { error } : { sha256: hash.digest('hex') };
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
