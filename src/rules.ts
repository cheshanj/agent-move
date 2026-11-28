/**
 * What gets copied, what is left out, and how ~/.claude.json is cleaned.
 * Relative paths use '/' separators.
 */

/** Top-level entries in ~/.claude that are never copied. */
export const CLAUDE_EXCLUDE_TOP = new Set([
  '.credentials.json', // OAuth tokens on Linux/Windows (macOS uses the Keychain)
  'statsig', // feature-flag cache
  'shell-snapshots', // per-machine shell state
  'ide', // IDE lock files for running editors
  'session-env', // per-process env snapshots
  'sessions', // running-process registry (pid files)
  'debug', // debug logs
  'telemetry', // queued telemetry
  'cache', // regenerated caches
  'backups', // automatic copies of ~/.claude.json, which hold the account/login fields
  '.claude.json', // a stray copy of the state file inside ~/.claude; only the sanitized one travels
  'policy-limits', // per-account limits fetched from the server
]);

/** Top-level entries in ~/.codex that are never copied. */
export const CODEX_EXCLUDE_TOP = new Set([
  'auth.json', // login tokens / API key
  'auth.json.bak', // older copy of the same
  '.sandbox-secrets', // sandbox credentials
  '.sandbox',
  '.sandbox-bin',
  'cache',
  'installation_id', // per-install id; the new machine makes its own
  'cap_sid', // Windows sandbox capability SID for this machine
  'log', // logs
  'tmp',
  '.tmp',
]);

/** Top-level Codex names matched by pattern: lock folders, log databases, sandbox logs, guards. */
const CODEX_EXCLUDE_TOP_PATTERN = /^(.*-locks|logs_\d+\.sqlite.*|sandbox.*\.log|\.codex-provisioning-.*\.guard)$/;

/** File names that look like secrets anywhere in the tree. */
const SECRET_FILE = /(^|\/)(\.env(\..*)?|[^/]*\.(key|pem|p12|pfx))$/i;

export function shouldSkip(rel: string, excludeTop: Set<string>, isDir: boolean): boolean {
  const parts = rel.split('/');
  if (excludeTop.has(parts[0]!)) return true;
  if (excludeTop === CODEX_EXCLUDE_TOP && CODEX_EXCLUDE_TOP_PATTERN.test(parts[0]!)) return true;
  const name = parts[parts.length - 1]!;
  if (isDir && name === 'node_modules') return true; // reinstallable, and often platform-specific
  if (isDir && name === '.git' && !rel.startsWith('plugins/')) return true; // marketplace clones keep theirs
  if (isDir && name === '.remote-plugin-install-staging') return true; // half-finished plugin installs
  if (/^logs_\d+\.sqlite/i.test(name)) return true; // Codex log databases, at any depth
  if (!isDir && /^remote-settings/i.test(name)) return true; // managed settings cached from the server
  if (!isDir && /\.bak$|\.bak\.|\.backup(\.\d+)?$/i.test(name)) return true; // editor/app backup copies
  if (!isDir && /-active\.\d+(\.\d+)?$/.test(name)) return true; // per-process markers, e.g. .caveman-active.<pid>.<ts>
  if (!isDir && SECRET_FILE.test(rel)) return true;
  if (!isDir && /\.lock$/.test(name)) return true;
  // Leftover temp files from interrupted atomic writes, e.g. .codex-global-state.json.tmp-1234
  if (!isDir && /\.tmp(-[^/]*)?$/i.test(name)) return true;
  // Earlier agent-move bundles saved inside a config folder must not be packed again.
  if (!isDir && /\.agentmove\.tgz$/i.test(name)) return true;
  return false;
}

/** Keys removed from ~/.claude.json: account identity, tokens and per-machine caches. */
const CLAUDE_JSON_DROP = [
  /^oauthAccount$/,
  /^primaryApiKey$/,
  /^customApiKeyResponses$/,
  /^userID$/,
  /^machineID$/,
  /^cached/,
  /^s1mAccessCache$/,
];

const SECRET_KEY_RE = /token|api_?key|secret|passw(or)?d|credential|bearer|authorization|private_?key/i;
/** Names that mention a secret but hold none: dates, counts, env var names, file paths. */
const NOT_SECRET_RE = /(date|_at|At|count|env_?var|EnvVar|url|uri|path|file|enabled|type|expiry|expires|helper)$/i;
/** A value that only references an environment variable, e.g. "Bearer ${GITHUB_TOKEN}" or "$env:KEY". */
export const isPlaceholder = (v: string) => /\$\{[^}]+\}|\$env:\w+|^\$[A-Z_][A-Z0-9_]*$|%[A-Z_][A-Z0-9_]*%/i.test(v);

export const isSecretKey = (k: string) => SECRET_KEY_RE.test(k) && !NOT_SECRET_RE.test(k);

export interface SanitizeResult {
  value: Record<string, unknown>;
  removed: string[];
}

/** Strip login data and caches from a parsed ~/.claude.json. */
export function sanitizeClaudeJson(input: Record<string, unknown>): SanitizeResult {
  const removed: string[] = [];
  const value: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(input)) {
    if (CLAUDE_JSON_DROP.some((re) => re.test(k))) {
      removed.push(k);
      continue;
    }
    value[k] = v;
  }
  return { value, removed };
}

/** Keys kept from the destination's own ~/.claude.json when merging (its login stays put). */
export function isMachineLocalClaudeKey(k: string): boolean {
  return CLAUDE_JSON_DROP.some((re) => re.test(k));
}

/** Find values whose key looks like a secret, e.g. API keys in MCP server env blocks. */
export function findSecretLikeKeys(value: unknown, prefix = ''): string[] {
  const hits: string[] = [];
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    for (const [k, v] of Object.entries(value)) {
      const p = prefix ? `${prefix}.${k}` : k;
      if (typeof v === 'string' && v.length > 0 && isSecretKey(k) && !isPlaceholder(v)) hits.push(p);
      else hits.push(...findSecretLikeKeys(v, p));
    }
  } else if (Array.isArray(value)) {
    value.forEach((v, i) => hits.push(...findSecretLikeKeys(v, `${prefix}[${i}]`)));
  }
  return hits;
}

/** Same check for TOML text: `key = "value"` lines with secret-looking key names. */
export function findSecretLikeTomlKeys(text: string): string[] {
  const hits: string[] = [];
  let section = '';
  for (const line of text.split(/\r?\n/)) {
    const sec = /^\s*\[+([^\]]+)\]+/.exec(line);
    if (sec) {
      section = sec[1]!.trim();
      continue;
    }
    const kv = /^\s*([A-Za-z0-9_\-"]+)\s*=\s*["']/.exec(line);
    if (kv && isSecretKey(kv[1]!.replace(/"/g, ''))) hits.push(section ? `${section}.${kv[1]}` : kv[1]!);
    // inline tables: env = { OPENAI_API_KEY = "..." }
    for (const m of line.matchAll(/([A-Za-z0-9_\-]+)\s*=\s*"[^"]+"/g)) {
      if (m.index !== kv?.index && isSecretKey(m[1]!) && m[1] !== kv?.[1]) {
        hits.push(section ? `${section}.${m[1]}` : m[1]!);
      }
    }
  }
  return [...new Set(hits)];
}

/** Claude Code names project history folders by replacing every non-alphanumeric char with '-'. */
export function encodeClaudeProjectDir(p: string): string {
  return p.replace(/[^a-zA-Z0-9]/g, '-');
}

/** Files that count as conversation history (left out by --no-history). */
export function isClaudeHistoryFile(rel: string): boolean {
  return (
    (rel.startsWith('projects/') && (rel.endsWith('.jsonl') || /^projects\/[^/]+\/[0-9a-f-]{36}\//.test(rel))) ||
    rel === 'history.jsonl' ||
    rel.startsWith('file-history/') ||
    rel.startsWith('todos/')
  );
}

/** Codex's conversation-history database (can be several GB). */
export const CODEX_HISTORY_DB = /^thread_history_\d+\.sqlite(-(wal|shm|journal))?$/i;

export function isCodexHistoryFile(rel: string): boolean {
  const top = rel.split('/')[0];
  return top === 'sessions' || top === 'archived_sessions' || rel === 'history.jsonl' || CODEX_HISTORY_DB.test(rel);
}

/** Trusted project paths from a Codex config.toml (`[projects."<path>"]`). */
export function codexProjectsFromToml(text: string): string[] {
  return [...text.matchAll(/^\s*\[projects\.(?:"((?:[^"\\]|\\.)*)"|'([^']*)')\]/gm)].map((m) =>
    m[1] !== undefined ? m[1].replace(/\\\\/g, '\\') : m[2]!,
  );
}

/** SQLite databases get a consistent snapshot; their sidecar files are not copied. */
export const isSqliteFile = (rel: string) => /\.(sqlite3?|db)$/i.test(rel);
export const SQLITE_SIDECAR = /^(.*)-(wal|shm|journal)$/i;

const WIN_RESERVED = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(\..*)?$/i;

/** Why a '/'-separated relative path can't be created on Windows, or null if it can. */
export function windowsNameProblem(rel: string): string | null {
  for (const part of rel.split('/')) {
    if (WIN_RESERVED.test(part)) return `"${part}" is a reserved name on Windows`;
    if (/[<>:"|?*\\\u0000-\u001f]/.test(part)) return `"${part}" contains a character Windows doesn't allow`;
    if (/[ .]$/.test(part)) return `"${part}" ends with a space or dot`;
  }
  return null;
}

/**
 * Blank out secret-looking values in MCP server definitions (env, headers, bearer
 * tokens) so API keys don't travel. Returns the new value and the dotted paths blanked.
 */
export function stripMcpSecretsJson(value: unknown): { value: unknown; stripped: string[] } {
  const stripped: string[] = [];
  const walk = (v: unknown, pathParts: string[], inMcp: boolean): unknown => {
    if (Array.isArray(v)) return v.map((x, i) => walk(x, [...pathParts, String(i)], inMcp));
    if (!v || typeof v !== 'object') return v;
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v)) {
      const here = [...pathParts, k];
      const mcp = inMcp || k === 'mcpServers';
      if (mcp && typeof x === 'string' && x.length > 0 && isSecretKey(k) && !isPlaceholder(x)) {
        out[k] = '';
        stripped.push(here.join('.'));
      } else out[k] = walk(x, here, mcp);
    }
    return out;
  };
  return { value: walk(value, [], false), stripped };
}

/** Same for Codex config.toml: blank secret values inside [mcp_servers.*] sections. */
export function stripMcpSecretsToml(text: string): { text: string; stripped: string[] } {
  const stripped: string[] = [];
  let section = '';
  const lines = text.split('\n').map((line) => {
    const sec = /^\s*\[+\s*([^\]]+?)\s*\]+/.exec(line);
    if (sec) {
      section = sec[1]!.replace(/["']/g, '');
      return line;
    }
    if (!/^mcp_servers\./.test(section) || /^\s*#/.test(line)) return line;
    return line.replace(/([A-Za-z0-9_\-]+|"[^"\n]+")(\s*=\s*)("(?:[^"\\\n]|\\.)*"|'[^'\n]*')/g, (whole, key: string, eq: string, val: string) => {
      const k = key.replace(/"/g, '');
      if (!isSecretKey(k) || val.length <= 2 || isPlaceholder(val)) return whole;
      stripped.push(`${section}.${k}`);
      return `${key}${eq}""`;
    });
  });
  return { text: lines.join('\n'), stripped };
}
