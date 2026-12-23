/**
 * Developer setup: the files around Claude Code and Codex that a new computer also needs, such as
 * git config, SSH keys, package-manager settings, VS Code settings and extensions, and shell
 * profiles. They travel under "dev/<item>/" in the bundle. Private keys and credential files go
 * only into the vault; keys inside text files are blanked in the readable copy and kept, whole,
 * in the vault.
 */
import { execFile } from 'node:child_process';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { exists, walk } from './fsutil.js';
import { blankTokensInText, isPlaceholder, isSecretKey, isStrongSecretKey, looksLikeSecretValue } from './rules.js';

const run = promisify(execFile);

export type DevItemId = 'git' | 'ssh' | 'packages' | 'vscode' | 'shell' | 'powershell';

export const DEV_LABELS: Record<DevItemId, string> = {
  git: 'Git settings',
  ssh: 'SSH keys and config',
  packages: 'npm, Yarn, pip and Cargo settings',
  vscode: 'VS Code settings and extensions',
  shell: 'Shell profiles',
  powershell: 'PowerShell profiles',
};

/** Largest file taken from a developer-setup folder. */
const MAX_FILE = 1024 * 1024;

export interface DevFile {
  /** '/'-separated, relative to the item's root. */
  rel: string;
  abs: string;
  /** Travels only inside the vault (private keys, credential files). */
  vaultOnly: boolean;
}

export interface DevSource {
  id: DevItemId;
  root: string;
  files: DevFile[];
  /** VS Code extension ids, for the vscode item. */
  extensions?: string[];
}

const GIT_FILES = ['.gitconfig', '.gitignore_global', '.gitmessage', '.config/git/config', '.config/git/ignore', '.config/git/attributes'];
const GIT_SECRET_FILES = ['.git-credentials', '.config/git/credentials'];
const PACKAGE_FILES = ['.npmrc', '.yarnrc', '.yarnrc.yml', '.pypirc', '.config/pip/pip.conf', '.pip/pip.conf', '.cargo/config.toml', '.cargo/config'];
const PACKAGE_SECRET_FILES = ['.cargo/credentials.toml', '.cargo/credentials'];
const SHELL_FILES = [
  '.bashrc', '.bash_profile', '.bash_aliases', '.bash_login', '.profile',
  '.zshrc', '.zprofile', '.zshenv', '.zlogin', '.inputrc', '.tmux.conf', '.vimrc',
  '.config/fish/config.fish', '.config/starship.toml',
];
const PWSH_NAMES = ['Microsoft.PowerShell_profile.ps1', 'profile.ps1', 'Microsoft.VSCode_profile.ps1'];
const VSCODE_TOP = ['settings.json', 'keybindings.json', 'tasks.json', 'mcp.json'];

/** VS Code's user settings folder. Derived from the home folder, so tests can point it anywhere. */
export function vscodeUserDir(home: string, platform: NodeJS.Platform = process.platform): string {
  if (platform === 'win32') return path.join(home, 'AppData', 'Roaming', 'Code', 'User');
  if (platform === 'darwin') return path.join(home, 'Library', 'Application Support', 'Code', 'User');
  return path.join(home, '.config', 'Code', 'User');
}

/**
 * The folder PowerShell keeps profiles in: Documents (often moved into OneDrive) on Windows,
 * ~/.config/powershell elsewhere. On Windows the real Documents folder is asked from the system
 * when `home` is this user's own home folder.
 */
export async function powershellDir(home: string, platform: NodeJS.Platform = process.platform): Promise<string> {
  if (platform !== 'win32') return path.join(home, '.config', 'powershell');
  if (path.resolve(home).toLowerCase() === path.resolve(os.homedir()).toLowerCase()) {
    try {
      const { stdout } = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', "[Environment]::GetFolderPath('MyDocuments')"], {
        timeout: 15_000,
        windowsHide: true,
      });
      const p = stdout.trim();
      if (p && (await exists(p))) return p;
    } catch {
      /* fall back below */
    }
  }
  return path.join(home, 'Documents');
}

const isPrivateKeyName = (name: string) => /^id_[^.]+$/.test(name) || /\.(pem|key|ppk|p12|pfx)$/i.test(name);

/** What developer setup this computer has (nothing is read beyond names, sizes and key markers). */
export async function findDevSetup(home: string, platform: NodeJS.Platform = process.platform): Promise<DevSource[]> {
  const out: DevSource[] = [];
  const pick = async (id: DevItemId, root: string, plain: string[], secret: string[] = []) => {
    const files: DevFile[] = [];
    for (const [list, vaultOnly] of [[plain, false], [secret, true]] as const) {
      for (const rel of list) {
        const abs = path.join(root, ...rel.split('/'));
        const st = await fsp.stat(abs).catch(() => null);
        if (st?.isFile() && st.size <= MAX_FILE) files.push({ rel, abs, vaultOnly });
      }
    }
    if (files.length) out.push({ id, root, files });
  };

  await pick('git', home, GIT_FILES, GIT_SECRET_FILES);

  // ---- SSH: config and public keys are readable; private keys travel only in the vault ----
  const sshDir = path.join(home, '.ssh');
  if (await exists(sshDir)) {
    const w = await walk(sshDir, (rel, isDir) => {
      const name = rel.split('/').pop()!;
      if (isDir) return /^(sockets?|control|cm|controlmasters?)$/i.test(name);
      // Sockets aren't files, so walk leaves them out already. Names alone must not drop a key
      // someone called "master-prod" or "agent_key".
      return /\.(sock|old|bak|tmp)$/i.test(name) || /^agent[-_.]?(env|environment|info)?$/i.test(name);
    });
    const files: DevFile[] = [];
    for (const f of w.files) {
      const st = await fsp.stat(f.abs).catch(() => null);
      if (!st?.isFile() || st.size > MAX_FILE) continue;
      let vaultOnly = isPrivateKeyName(path.posix.basename(f.rel));
      if (!vaultOnly && !f.rel.endsWith('.pub') && st.size < 64 * 1024) {
        const head = await fsp.readFile(f.abs, 'utf8').catch(() => '');
        vaultOnly = /PRIVATE KEY-----|PuTTY-User-Key-File/.test(head);
      }
      files.push({ rel: f.rel, abs: f.abs, vaultOnly });
    }
    if (files.length) out.push({ id: 'ssh', root: sshDir, files });
  }

  await pick('packages', home, PACKAGE_FILES, PACKAGE_SECRET_FILES);

  // ---- VS Code: settings, keybindings, snippets and profiles (not caches or workspace state) ----
  const vs = vscodeUserDir(home, platform);
  const vsFiles: DevFile[] = [];
  if (await exists(vs)) {
    const w = await walk(vs, (rel, isDir) => {
      const parts = rel.split('/');
      if (isDir) return !(parts[0] === 'snippets' || parts[0] === 'profiles');
      if (parts.length === 1) return !VSCODE_TOP.includes(parts[0]!);
      if (parts[0] === 'snippets') return false;
      // profiles/<id>/settings.json, profiles/<id>/snippets/x.json, profiles/<id>/extensions.json
      return !(parts.length >= 3 && (VSCODE_TOP.includes(parts[2]!) || parts[2] === 'extensions.json' || parts[2] === 'snippets'));
    });
    for (const f of w.files) {
      const st = await fsp.stat(f.abs).catch(() => null);
      if (st?.isFile() && st.size <= MAX_FILE) vsFiles.push({ rel: f.rel, abs: f.abs, vaultOnly: false });
    }
  }
  const extensions = await vscodeExtensions(home);
  if (vsFiles.length || extensions.length) out.push({ id: 'vscode', root: vs, files: vsFiles, extensions });

  await pick('shell', home, SHELL_FILES);

  // ---- PowerShell ----
  const ps = await powershellDir(home, platform);
  if (platform === 'win32') {
    await pick('powershell', ps, ['PowerShell', 'WindowsPowerShell'].flatMap((d) => PWSH_NAMES.map((n) => `${d}/${n}`)));
  } else {
    const before = out.length;
    await pick('powershell', ps, PWSH_NAMES);
    // Stored as "PowerShell/<name>" whatever the platform, so Windows knows where they go.
    if (out.length > before) for (const f of out[out.length - 1]!.files) f.rel = `PowerShell/${f.rel}`;
  }
  return out;
}

export const isExtensionId = (id: string) => /^[a-z0-9][\w-]*\.[a-z0-9][\w.-]*$/i.test(id) && id.length <= 200;

/** Installed VS Code extension ids, from ~/.vscode/extensions. */
export async function vscodeExtensions(home: string): Promise<string[]> {
  const dir = path.join(home, '.vscode', 'extensions');
  try {
    const list = JSON.parse(await fsp.readFile(path.join(dir, 'extensions.json'), 'utf8')) as { identifier?: { id?: string } }[];
    const ids = list.map((e) => e.identifier?.id).filter((x): x is string => !!x);
    if (ids.length) return [...new Set(ids.map((i) => i.toLowerCase()))].filter(isExtensionId).sort();
  } catch {
    /* older VS Code: read the folder names */
  }
  try {
    const names = await fsp.readdir(dir);
    const ids = names.map((n) => /^([\w-]+\.[\w-]+?)-\d+\.\d+\.\d+/.exec(n)?.[1]).filter((x): x is string => !!x);
    return [...new Set(ids.map((i) => i.toLowerCase()))].filter(isExtensionId).sort();
  } catch {
    return [];
  }
}

/**
 * Where a developer-setup file goes on this computer, or null when it has no place here
 * (Windows PowerShell 5 profiles on a Mac, say).
 */
export async function devDestination(
  id: string,
  rel: string,
  home: string,
  platform: NodeJS.Platform = process.platform,
  cache: Map<string, string> = new Map(),
): Promise<string | null> {
  const parts = rel.split('/');
  if (!parts.every((p) => p && p !== '.' && p !== '..' && !/[\\:]/.test(p))) return null;
  switch (id) {
    case 'git':
    case 'packages':
    case 'shell':
      return path.join(home, ...parts);
    case 'ssh':
      return path.join(home, '.ssh', ...parts);
    case 'vscode':
      return path.join(vscodeUserDir(home, platform), ...parts);
    case 'powershell': {
      if (platform === 'win32') {
        if (!cache.has('ps')) cache.set('ps', await powershellDir(home, platform));
        return path.join(cache.get('ps')!, ...parts);
      }
      // PowerShell 7 on macOS and Linux; Windows PowerShell 5 profiles have no use there.
      return parts[0] === 'PowerShell' && parts.length === 2 ? path.join(home, '.config', 'powershell', parts[1]!) : null;
    }
    default:
      return null;
  }
}

/** Files whose lines are merged with the new computer's copy instead of replacing it. */
export const isMergedDevFile = (id: string, rel: string) => id === 'ssh' && /^(known_hosts|authorized_keys)$/.test(rel);

/** Union of two line lists: everything already there, then new lines from the bundle. */
export function mergeLines(existing: string, incoming: string): string {
  const eol = existing.includes('\r\n') ? '\r\n' : '\n';
  const have = existing.split(/\r?\n/);
  const seen = new Set(have.map((l) => l.trim()).filter(Boolean));
  const add = incoming.split(/\r?\n/).filter((l) => l.trim() && !seen.has(l.trim()));
  if (!add.length) return existing;
  const base = existing.length && !/\r?\n$/.test(existing) ? existing + eol : existing;
  return base + add.join(eol) + eol;
}

/**
 * Blank keys and tokens in a text config file (shell profile, .npmrc, .gitconfig, pip.conf...),
 * line by line: `export NAME=value`, `NAME = value`, `$env:NAME = "value"`, `set -gx NAME value`,
 * `//registry/:_authToken=value`, passwords and tokens in URLs, auth headers, and well-known token
 * shapes anywhere, comments included. Other comments are left alone.
 */
export function scrubText(text: string): { text: string; stripped: string[] } {
  const stripped: string[] = [];
  const secretName = (k: string) => {
    const last = k.split(/[:.]/).pop() ?? k;
    // npm's `_auth` and Yarn's `npmAuthIdent` hold user:password.
    return isSecretKey(last) || isStrongSecretKey(last) || isStrongSecretKey(k) || /^_auth$|AuthIdent$/i.test(last);
  };
  const keep = (v: string) => !v || isPlaceholder(v) || /^\$\(|^`|^\$\{?\w+\}?$/.test(v);
  const clean = (raw: string) => {
    const r = blankTokensInText(raw);
    if (r.count) stripped.push('token');
    return r.text;
  };
  const lines = text.split('\n').map((raw) => {
    const cr = raw.endsWith('\r') ? '\r' : '';
    let line = cr ? raw.slice(0, -1) : raw;
    if (/^\s*[#;]/.test(line) || /^\s*\/\//.test(line) && !/^\s*\/\/[^\s=]*:/.test(line)) return clean(raw);
    // "https://<token>@host" and "https://<token>:x-oauth-basic@host": the user name is the token.
    line = line.replace(/([a-z][\w+.-]*:\/\/)([^\s/:@'"]+)(?::[^\s/@'"]*)?@/gi, (whole, scheme: string, user: string) => {
      if (!looksLikeSecretValue(user)) return whole;
      stripped.push('URL token');
      return scheme;
    });
    // Passwords and tokens inside URLs: scheme://user:secret@host
    line = line.replace(/([a-z][\w+.-]*:\/\/[^\s/:@'"]+):([^\s/@'"]+)@/gi, (whole, pre: string, pw: string) => {
      if (isPlaceholder(pw) || /^\$/.test(pw)) return whole;
      stripped.push('URL password');
      return `${pre}:@`;
    });
    // fish: set -gx NAME value
    let m = /^(\s*set\s+(?:-[a-zA-Z]+\s+)*)([A-Za-z_]\w*)(\s+)(["']?)(.*?)\4(\s*)$/.exec(line);
    if (m && m[5] && !keep(m[5]) && (secretName(m[2]!) || looksLikeSecretValue(m[5], m[2]))) {
      stripped.push(m[2]!);
      return `${m[1]}${m[2]}${m[3]}${m[4]}${m[4]}${m[6]}${cr}`;
    }
    // NAME=value, export NAME=value, $env:NAME = "value", key: value (YAML), key = value (INI/TOML)
    m = /^(\s*(?:export\s+|\$env:|setx?\s+)?)([\w.\-/@:]*[\w-])(\s*[=:]\s*)(["']?)(.*?)\4(\s+#.*|\s*)$/i.exec(line);
    if (m && m[5] && !keep(m[5])) {
      const key = m[2]!;
      const value = m[5];
      const authHeader = /^(authorization:\s*)?(basic|bearer|token)\s+\S{8,}/i.test(value);
      if (secretName(key) || looksLikeSecretValue(value, key) || authHeader) {
        stripped.push(key);
        return `${m[1]}${key}${m[3]}${m[4]}${m[4]}${m[6]}${cr}`;
      }
    }
    return clean(line) + cr;
  });
  return { text: lines.join('\n'), stripped };
}

/**
 * Install VS Code extensions that this computer doesn't have yet, with the `code` command.
 * Returns what happened, or a hint with the command to run when `code` isn't available.
 */
export async function installVscodeExtensions(all: string[]): Promise<{ installed: string[]; warning?: string }> {
  // Ids come from the bundle and reach a shell on Windows: only publisher.name shapes pass.
  const ids = all.filter(isExtensionId);
  if (!ids.length) return { installed: [] };
  const shell = process.platform === 'win32';
  const hint = `Install VS Code, then add your ${ids.length} extension(s) with: code ${ids.map((i) => `--install-extension ${i}`).join(' ')}`;
  let have: Set<string>;
  try {
    const { stdout } = await run('code', ['--list-extensions'], { shell, timeout: 60_000, windowsHide: true });
    have = new Set(stdout.split(/\r?\n/).map((l) => l.trim().toLowerCase()).filter(Boolean));
  } catch {
    return { installed: [], warning: `The VS Code "code" command was not found. ${hint}` };
  }
  const missing = ids.filter((i) => !have.has(i.toLowerCase()));
  if (!missing.length) return { installed: [] };
  try {
    await run('code', missing.flatMap((i) => ['--install-extension', i]), { shell, timeout: 20 * 60_000, windowsHide: true, maxBuffer: 16 * 1024 * 1024 });
    return { installed: missing };
  } catch (e) {
    return { installed: [], warning: `Some VS Code extensions could not be installed (${(e as Error).message.split('\n')[0]}). ${hint}` };
  }
}
