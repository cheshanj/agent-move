import { parse as parseToml, stringify as stringifyToml } from 'smol-toml';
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
  '.credentials.json', // MCP OAuth tokens when the OS keyring isn't used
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

/** File names that look like secrets anywhere in the tree: login files, keys, .env files. */
const SECRET_FILE =
  /(^|\/)(\.env(\..*)?|[^/]*\.(key|pem|p12|pfx)|[^/]*credentials[^/]*\.json|creds\.json|auth\.json(\.[^/]*)?|[._]netrc|\.npmrc|\.pypirc|\.git-credentials|id_(rsa|dsa|ecdsa|ed25519))$/i;

/** A file that holds credentials by its name (.env, keys, .npmrc, creds.json and so on). */
export const isSecretFile = (rel: string) => SECRET_FILE.test(rel);

export function shouldSkip(rel: string, excludeTop: Set<string>, isDir: boolean): boolean {
  const parts = rel.split('/');
  if (excludeTop.has(parts[0]!)) return true;
  // Copies of the Claude state file (.claude.json.corrupted.<ts>, .claude.json.tmp.<pid>) hold the login too.
  if (parts.length === 1 && /^\.claude\.json\./.test(parts[0]!)) return true;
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
  if (!isDir && /\.tmp([.-][^/]*)?$/i.test(name)) return true;
  // Earlier agent-move bundles saved inside a config folder must not be packed again.
  if (!isDir && /\.agentmove\.tgz$/i.test(name)) return true;
  return false;
}

/** Keys removed from ~/.claude.json: account identity, tokens and per-machine caches. */
/** Keys of ~/.claude.json that make up the sign-in (moved only inside a vault). */
export const CLAUDE_LOGIN_KEYS = ['oauthAccount', 'primaryApiKey', 'customApiKeyResponses'];

const CLAUDE_JSON_DROP = [
  /^oauthAccount$/,
  /^primaryApiKey$/,
  /^customApiKeyResponses$/,
  /^userID$/,
  /^machineID$/,
  /^cached/,
  /^s1mAccessCache$/,
];

const SECRET_KEY_RE =
  /token|api[-_ ]?key|secret|passw(or)?d|credential|bearer|authori[sz]ation|private[-_ ]?key|access[-_ ]?key|cookie|(^|[-_])(key|pat|pwd|pass)$/i;
/**
 * Names that mention a secret but hold none: dates, counts, env var names (Codex's env_key names the
 * variable that holds the key), file paths.
 */
const NOT_SECRET_RE = /(date|_at|count|env_?var|env_?key|url|uri|path|file|enabled|type|expiry|expires|helper)$/i;
/** camelCase timestamps such as tokenRefreshedAt (case-sensitive, so GH_PAT still counts). */
const CAMEL_AT_RE = /[a-z]At$/;
const PLACEHOLDER_RE = /\$\{[^}]+\}|\$env:\w+|\$[A-Z_][A-Z0-9_]*|%[A-Z_][A-Z0-9_]*%/gi;
/**
 * A value that only references an environment variable, e.g. "${GITHUB_TOKEN}", "Bearer ${GITHUB_TOKEN}",
 * "$env:KEY" or "%KEY%". A real secret that merely contains such text ("sk-abc${x}def") is not one.
 */
export const isPlaceholder = (v: string): boolean => {
  const rest = v.replace(PLACEHOLDER_RE, '');
  return rest !== v && /^\s*((bearer|token|basic)\s*)?:?\s*$/i.test(rest);
};

/**
 * Stricter key test used outside MCP/env blocks, where any config file may be scanned: the name must
 * clearly hold a secret ("key" alone, "sort_key", "env_key" or "max_tokens" don't count), and keys that
 * are file paths or package names (dependency lists) are ignored.
 */
const STRONG_SECRET_KEY_RE =
  /token|api[-_ ]?key|secret|passw(or)?d|credential|bearer|authori[sz]ation|private[-_ ]?key|access[-_ ]?key|cookie|^([A-Z0-9_]*_(KEY|PAT)|PAT)$/;
const STRONG_SECRET_KEY_I_RE = /token|api[-_ ]?key|secret|passw(or)?d|credential|bearer|authori[sz]ation|private[-_ ]?key|access[-_ ]?key|cookie/i;
const NOT_STRONG_RE =
  /(date|_at|count|env_?var|env_?key|url|uri|path|file|dir|enabled|type|expiry|expires|helper|tokens|usage|limit|budget|tokenizer|name|public[-_]?key(token)?)$/i;
// Only real path separators or common source/doc extensions; "x.token" or "auth.key" still count as secrets.
const PATHLIKE_KEY_RE = /[\\/]|\.(m?[jt]sx?|c?js|json|md|txt|ps1|sh|py|html?|css|ya?ml|toml|lock|map)$/i;
export const NO_SECRET_PARENT_RE =
  /^(dependencies|devDependencies|peerDependencies|optionalDependencies|bundledDependencies|overrides|resolutions|packages)$/;
export const isStrongSecretKey = (k: string) =>
  (STRONG_SECRET_KEY_I_RE.test(k) || STRONG_SECRET_KEY_RE.test(k)) && !NOT_STRONG_RE.test(k) && !CAMEL_AT_RE.test(k) && !PATHLIKE_KEY_RE.test(k);

/** Parse JSON that may start with a UTF-8 byte-order mark (common after PowerShell 5 writes). */
export function parseJsonLenient(text: string): unknown {
  return JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
}

/** The indentation a JSON file is written with (spaces or a tab), or undefined for a compact one. */
export function indentOf(text: string): string | undefined {
  return /^\uFEFF?[\[{]\s*\n([ \t]+)/.exec(text)?.[1];
}

/**
 * Parse JSON with comments and trailing commas (VS Code style JSONC). Comments are dropped:
 * strings are copied as they are, `//` and block comments and commas before a closing bracket
 * are removed outside strings. Throws if the result still isn't JSON.
 */
export function parseJsonc(text: string): unknown {
  let out = '';
  let i = text.charCodeAt(0) === 0xfeff ? 1 : 0;
  while (i < text.length) {
    const c = text[i]!;
    if (c === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') j += text[j] === '\\' ? 2 : 1;
      out += text.slice(i, j + 1);
      i = j + 1;
    } else if (c === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i++;
    } else if (c === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      if (end < 0) throw new SyntaxError('Unterminated comment');
      i = end + 2;
    } else if (c === ',') {
      // A trailing comma: the next thing after whitespace and comments closes an array or object.
      let j = i + 1;
      for (;;) {
        while (j < text.length && /\s/.test(text[j]!)) j++;
        if (text[j] === '/' && text[j + 1] === '/') while (j < text.length && text[j] !== '\n') j++;
        else if (text[j] === '/' && text[j + 1] === '*') {
          const end = text.indexOf('*/', j + 2);
          j = end < 0 ? text.length : end + 2;
        } else break;
      }
      if (text[j] !== '}' && text[j] !== ']') out += c;
      i++;
    } else {
      out += c;
      i++;
    }
  }
  return JSON.parse(out);
}

/**
 * Fallback for JSON that can't be parsed (comments, trailing commas): blank `"secretKey": "value"`
 * pairs by text matching, so the file never travels with its keys intact.
 */
export function stripSecretsJsonText(text: string): { text: string; stripped: string[] } {
  const stripped: string[] = [];
  const out = text.replace(/"((?:[^"\\\n]|\\.)*)"(\s*:\s*)"((?:[^"\\\n]|\\.)*)"/g, (whole, key: string, sep: string, val: string) => {
    if (val.length > 0 && (isSecretKey(key) || isStrongSecretKey(key)) && !isPlaceholder(val)) {
      stripped.push(key);
      return `"${key}"${sep}""`;
    }
    return whole;
  });
  return { text: out, stripped };
}

/** Well-known token prefixes (OpenAI, Anthropic, GitHub, GitLab, Slack, AWS, Google, npm, JWTs). */
const TOKEN_PREFIX_RE = /^(Bearer\s+|Basic\s+|token\s+)?(sk-|sk_|rk_|pk_live_|ghp_|gho_|ghu_|ghs_|ghr_|github_pat_|glpat-|xox[abposr]-|AKIA|ASIA|AIza|ya29\.|npm_|eyJ[\w-]{8,}\.)/;
const UUID_RE = /^\{?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\}?$/i;

const IDENTIFIER_KEY_RE =
  /(^|[-_])(id|ids|guid|uuid|name|env|environment|region|tenant|host|domain|version|org|organization|project|workspace|account|model|sha|hash|commit)$|[a-z](Id|Ids|Name|Environment|Region|Tenant|Host|Domain|Version|Org|Project|Workspace|Account|Model|Sha|Hash|Commit)$/i;

/** Token shapes that are recognisable in the middle of any text. */
const TOKEN_IN_TEXT_RE =
  /\b(?:sk-(?!ssh-|ecdsa-)(?=[\w-]*\d)[\w-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_\w{20,}|glpat-[\w-]{16,}|xox[abposr]-[\w-]{10,}|(?:AKIA|ASIA)[A-Z0-9]{16}(?![A-Za-z0-9])|AIza[\w-]{30,}|npm_[A-Za-z0-9]{30,}|eyJ[\w-]{8,}\.eyJ[\w-]{8,}\.[\w-]+)/g;

/** Remove well-known token shapes from free text such as comments and commands. */
export function blankTokensInText(text: string): { text: string; count: number } {
  let count = 0;
  const out = text.replace(TOKEN_IN_TEXT_RE, () => {
    count++;
    return '';
  });
  return { text: out, count };
}

/** A value that looks like a credential on its own, whatever its key is called. */
export function looksLikeSecretValue(v: string, key?: string | null): boolean {
  const t = v.trim();
  if (!t || isPlaceholder(t) || UUID_RE.test(t)) return false;
  if (TOKEN_PREFIX_RE.test(t)) return true;
  // Keys named like identifiers (CANVAS_ENVIRONMENT_ID, tenant, region) hold long ids, not secrets.
  if (key && IDENTIFIER_KEY_RE.test(key)) return false;
  // Long random-looking strings: letters and digits, no path separators or spaces.
  return t.length >= 32 && /^[A-Za-z0-9_\-+=.]+$/.test(t) && /\d/.test(t) && /[A-Za-z]/.test(t) && !/^\d+(\.\d+)*$/.test(t);
}

export const isSecretKey = (k: string) => SECRET_KEY_RE.test(k) && !NOT_SECRET_RE.test(k) && !CAMEL_AT_RE.test(k);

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

/** Option names in MCP server `args` whose next value is a secret, e.g. --api-key sk-... */
// --token-file, --key-path, --auth-env and the like take a file or a variable name, not the secret.
const SECRET_FLAG_RE = /^--?[\w-]*(key|token|secret|passw(or)?d|pat|auth|credential)(?![\w-]*(file|path|dir|env|var|url|mode|type))[\w-]*$/i;

/**
 * Blank credentials in a parsed config so they don't travel. Only the subtrees named in
 * `roots` (keys at any depth) are scanned: MCP server definitions, and `env` blocks that
 * can hold an Anthropic token. Inside them, a string is blanked when its key looks like a
 * secret, or its value looks like a token. Command-line args after a secret-looking flag,
 * URL passwords and secret-looking URL query values are blanked too. Placeholders such as
 * ${VAR} are kept. Returns the new value and the dotted paths that were blanked.
 */
export function stripSecretsJson(
  value: unknown,
  roots: string[] = ['mcpServers'],
  /** Also blank values whose key clearly names a secret anywhere in the file (isStrongSecretKey). */
  opts: { everywhere?: boolean } = {},
): { value: unknown; stripped: string[] } {
  const stripped: string[] = [];
  const scrub = (v: string, key: string | null, here: string): string => {
    if (!v || isPlaceholder(v) && !/^[a-z][a-z0-9+.-]*:\/\//i.test(v)) return v;
    if (key !== null && isSecretKey(key) && !/^(\d+|true|false|null)$/i.test(v.trim())) {
      stripped.push(here);
      return '';
    }
    if (/^[a-z][a-z0-9+.-]*:\/\/\S+$/i.test(v)) {
      const r = scrubUrl(v);
      if (r !== v) stripped.push(here);
      return r;
    }
    if (looksLikeSecretValue(v, key)) {
      stripped.push(here);
      return '';
    }
    // --api-key=sk-..., API_KEY=sk-...
    const kv = /^(--?[\w-]+|[A-Za-z_][\w-]*)=(.+)$/.exec(v);
    if (kv && (isSecretKey(kv[1]!.replace(/^-+/, '')) || looksLikeSecretValue(kv[2]!)) && !isPlaceholder(kv[2]!)) {
      stripped.push(here);
      return `${kv[1]}=`;
    }
    return v;
  };
  const walk = (v: unknown, parts: string[], key: string | null, active: boolean): unknown => {
    const here = parts.join('.');
    if (typeof v === 'string') {
      if (active) return scrub(v, key, here);
      const parent = parts[parts.length - 2] ?? '';
      if (opts.everywhere && key !== null && v && isStrongSecretKey(key) && !NO_SECRET_PARENT_RE.test(parent) && !isPlaceholder(v)) {
        stripped.push(here);
        return '';
      }
      return v;
    }
    if (Array.isArray(v)) {
      let secretNext = false;
      return v.map((x, i) => {
        const p = [...parts, String(i)];
        if (active && typeof x === 'string') {
          if (secretNext && !x.startsWith('-') && x && !isPlaceholder(x)) {
            secretNext = false;
            stripped.push(p.join('.'));
            return '';
          }
          secretNext = SECRET_FLAG_RE.test(x) && !x.includes('=');
          return scrub(x, null, p.join('.'));
        }
        secretNext = false;
        return walk(x, p, null, active);
      });
    }
    if (!v || typeof v !== 'object') return v;
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v)) out[k] = walk(x, [...parts, k], k, active || roots.includes(k));
    return out;
  };
  return { value: walk(value, [], null, false), stripped };
}

/** MCP-only form kept for callers and tests: blanks secrets under `mcpServers`. */
export const stripMcpSecretsJson = (value: unknown) => stripSecretsJson(value, ['mcpServers']);

/** Blank the password and secret-looking query values of a URL. */
function scrubUrl(v: string): string {
  let u: URL;
  try {
    u = new URL(v);
  } catch {
    return v;
  }
  let changed = false;
  // "https://<token>@host": the token is the user name.
  if (u.username && looksLikeSecretValue(decodeURIComponent(u.username))) {
    u.username = '';
    changed = true;
  }
  if (u.password && !isPlaceholder(decodeURIComponent(u.password))) {
    u.password = '';
    changed = true;
  }
  for (const [k, val] of [...u.searchParams.entries()]) {
    if (val && !isPlaceholder(val) && (isSecretKey(k) || /^(sig|signature|code|auth)$/i.test(k) || looksLikeSecretValue(val))) {
      u.searchParams.set(k, '');
      changed = true;
    }
  }
  return changed ? u.toString() : v;
}

/** Report (without changing anything) the values that stripSecretsJson would blank. */
export function findSecretLikeKeys(value: unknown, roots: string[] = ['mcpServers']): string[] {
  return stripSecretsJson(value, roots).stripped;
}

/** Top-level tables in Codex config.toml that can hold credentials. */
export const CODEX_SECRET_ROOTS = ['mcp_servers', 'model_providers', 'shell_environment_policy', 'otel'];

/**
 * Blank credentials in Codex config.toml under the tables in CODEX_SECRET_ROOTS, and well-known
 * token shapes in comments (a key that was commented out is still a key).
 * The text is edited in place so comments and layout survive. The result is checked by
 * parsing it: if any secret survived (multi-line strings, unusual layouts), the file is
 * rebuilt from the parsed data instead, which drops its comments.
 */
export function stripMcpSecretsToml(input: string): { text: string; stripped: string[]; rebuilt?: boolean } {
  let inComments = 0;
  const text = input
    .split('\n')
    .map((line) => {
      if (!/^\s*#/.test(line)) return line;
      const r = blankTokensInText(line);
      inComments += r.count;
      return r.text;
    })
    .join('\n');
  const r = stripTomlValues(text);
  return inComments ? { ...r, stripped: [...r.stripped, '(a key in a comment)'] } : r;
}

function stripTomlValues(text: string): { text: string; stripped: string[]; rebuilt?: boolean } {
  let parsed: Record<string, unknown>;
  try {
    parsed = parseToml(text) as Record<string, unknown>;
  } catch {
    // Not valid TOML (Codex couldn't read it either): still blank what the line pass finds.
    const edited = stripTomlLines(text);
    return { text: edited, stripped: edited === text ? [] : ['(config.toml is not valid TOML; secret-looking values were blanked)'] };
  }
  const want = stripSecretsJson(parsed, CODEX_SECRET_ROOTS);
  if (!want.stripped.length) return { text, stripped: [] };
  const edited = stripTomlLines(text);
  try {
    const check = stripSecretsJson(parseToml(edited) as Record<string, unknown>, CODEX_SECRET_ROOTS);
    if (!check.stripped.length) return { text: edited, stripped: want.stripped };
  } catch {
    /* fall through to a rebuild */
  }
  return { text: stringifyToml(want.value as Record<string, unknown>) + '\n', stripped: want.stripped, rebuilt: true };
}

/** Line-based pass: blank secret-looking quoted values inside the credential tables. */
function stripTomlLines(text: string): string {
  let section = '';
  const rootRe = new RegExp(`^(${CODEX_SECRET_ROOTS.join('|')})(\\.|$)`);
  return text
    .split('\n')
    .map((line) => {
      const sec = /^\s*\[+\s*([^\]]+?)\s*\]+/.exec(line);
      if (sec) {
        section = sec[1]!.replace(/["'\s]/g, '');
        return line;
      }
      if (/^\s*#/.test(line)) return line;
      // Dotted keys at the root, e.g. mcp_servers.x.env = { ... }
      const dotted = /^\s*([\w-]+)\./.exec(line)?.[1] ?? '';
      if (!rootRe.test(section) && !rootRe.test(dotted)) return line;
      let flagBefore = false;
      return line.replace(/(?:([A-Za-z0-9_\-]+|"[^"\n]+")(\s*=\s*))?("(?:[^"\\\n]|\\.)*"|'[^'\n]*')/g, (whole, key: string | undefined, eq: string | undefined, val: string) => {
        const inner = val.slice(1, -1);
        const k = key?.replace(/"/g, '');
        const secret =
          inner.length > 0 &&
          !isPlaceholder(inner) &&
          ((k !== undefined && isSecretKey(k)) || looksLikeSecretValue(inner, k) || (k === undefined && flagBefore && !inner.startsWith('-')));
        flagBefore = k === undefined && SECRET_FLAG_RE.test(inner);
        if (!secret) {
          if (/^[a-z][a-z0-9+.-]*:\/\//i.test(inner)) {
            const u = scrubUrl(inner);
            if (u !== inner) return `${key ?? ''}${eq ?? ''}"${u}"`;
          }
          return whole;
        }
        return `${key ?? ''}${eq ?? ''}""`;
      });
    })
    .join('\n');
}

/** Values in config.toml that look like secrets and are kept (for --keep-secrets warnings). */
export function findSecretLikeTomlKeys(text: string): string[] {
  try {
    return stripSecretsJson(parseToml(text) as Record<string, unknown>, CODEX_SECRET_ROOTS).stripped;
  } catch {
    return [];
  }
}
