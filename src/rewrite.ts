/**
 * Path rewriting between machines. Paths may change prefix (home directory,
 * code folder) and even style (Windows <-> POSIX).
 */

export type PathStyle = 'posix' | 'win32';

export interface Mapping {
  from: string;
  to: string;
}

export function detectStyle(p: string): PathStyle | null {
  if (/^[A-Za-z]:[\\/]/.test(p) || /^\\\\[^\\]/.test(p)) return 'win32';
  if (p.startsWith('/')) return 'posix';
  return null;
}

export function currentStyle(): PathStyle {
  return process.platform === 'win32' ? 'win32' : 'posix';
}

function stripTrailingSep(p: string): string {
  if (p.length > 1 && /[\\/]$/.test(p) && !/^[A-Za-z]:[\\/]$/.test(p)) return p.slice(0, -1);
  return p;
}

function normalizeForCompare(p: string, style: PathStyle): string {
  return style === 'win32' ? p.replace(/\//g, '\\').toLowerCase() : p;
}

export class PathRewriter {
  private readonly mappings: { from: string; to: string; style: PathStyle; norm: string }[];

  constructor(
    mappings: Mapping[],
    private readonly targetStyle: PathStyle = currentStyle(),
  ) {
    this.mappings = mappings
      .filter((m) => m.from && m.to)
      .map((m) => {
        const from = stripTrailingSep(m.from);
        const style = detectStyle(from) ?? 'posix';
        return { from, to: stripTrailingSep(m.to), style, norm: normalizeForCompare(from, style) };
      })
      .filter((m) => m.from !== m.to || m.style !== targetStyle)
      // Longest prefix wins.
      .sort((a, b) => b.from.length - a.from.length);
  }

  get isEmpty(): boolean {
    return this.mappings.length === 0;
  }

  /** Rewrite `s` if it is a path at or below a mapped prefix; otherwise return it unchanged. */
  rewrite(s: string): string {
    if (s.length < 2) return s;
    // Windows long-path prefixes: \\?\C:\x and \\?\UNC\server\share
    if (s.startsWith('\\\\?\\')) {
      const bare = s.startsWith('\\\\?\\UNC\\') ? '\\\\' + s.slice(8) : s.slice(4);
      const r = this.rewrite(bare);
      return r === bare ? s : r;
    }
    const style = detectStyle(s);
    if (!style) return s;
    for (const m of this.mappings) {
      if (m.style !== style) continue;
      const ns = normalizeForCompare(s, style);
      if (!ns.startsWith(m.norm)) continue;
      const next = s.charAt(m.from.length);
      if (next !== '' && next !== '/' && !(style === 'win32' && next === '\\')) continue;
      let rest = s.slice(m.from.length);
      // Windows to Windows: "C:/Users/a/x" keeps its forward slashes (project keys, hook commands).
      if (style === 'win32' && this.targetStyle === 'win32' && !s.includes('\\')) return (m.to + rest).replace(/\\/g, '/');
      rest = this.targetStyle === 'win32' ? rest.replace(/\//g, '\\') : rest.replace(/\\/g, '/');
      return m.to + rest;
    }
    return s;
  }

  /**
   * Rewrite mapped paths that appear inside a longer string, such as a hook
   * command `node /Users/me/.claude/hooks/x.js`. Used for config files, not for
   * conversation history (where only whole-path values are rewritten).
   */
  rewriteEmbedded(s: string): string {
    if (this.mappings.length === 0) return s;
    const direct = this.rewrite(s);
    if (direct !== s && !/\s/.test(s)) return direct;
    const re = this.embeddedRegex();
    let count = 0;
    const out = s.replace(re, (whole, lead: string, from: string, tail: string) => {
      count++;
      const m = this.mappings.find((x) => normalizeForCompare(from, x.style) === x.norm);
      if (!m || (m.style === 'posix' && from !== m.from)) return whole;
      // URL-style Windows paths ("/C:/Users/x", "file:local:/C:/…") keep forward slashes.
      if (m.style === 'win32' && from.includes('/') && !from.includes('\\') && this.targetStyle === 'win32') {
        return lead + m.to.replace(/\\/g, '/') + tail.replace(/\\/g, '/');
      }
      const t = this.targetStyle === 'win32' ? tail.replace(/\//g, '\\') : tail.replace(/\\/g, '/');
      // "/C:/x" moving to a POSIX machine becomes "/new/x", not "//new/x".
      if (m.style === 'win32' && lead === '/' && this.targetStyle === 'posix') return m.to + t;
      return lead + m.to + t;
    });
    // One path at the very start and nothing else to rewrite: treat the whole string as
    // that path, so spaces in it ("/Users/a/My Files/x") keep separator conversion going.
    if (direct !== s && count <= 1) return direct;
    return out;
  }

  private _embedded?: RegExp;
  private embeddedRegex(): RegExp {
    if (this._embedded) return this._embedded;
    const alts = this.mappings.map((m) =>
      m.style === 'win32'
        ? m.from.split(/[\\/]/).map(escapeRe).join('[\\\\/]')
        : escapeRe(m.from),
    );
    const flags = this.mappings.some((m) => m.style === 'win32') ? 'gi' : 'g';
    this._embedded = new RegExp(
      `(^|[\\s"'\`=:(,;\\[{/])(${alts.join('|')})((?:[\\\\/][^\\s"'\`),;:\\]}]*)?)(?=$|[\\s"'\`),;:\\]}])`,
      flags,
    );
    return this._embedded;
  }

  /** Recursively rewrite string values and object keys in parsed JSON. */
  rewriteJson(value: unknown, embedded = false): unknown {
    if (typeof value === 'string') return embedded ? this.rewriteEmbedded(value) : this.rewrite(value);
    if (Array.isArray(value)) return value.map((v) => this.rewriteJson(v, embedded));
    if (value && typeof value === 'object') {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value)) out[embedded ? this.rewriteEmbedded(k) : this.rewrite(k)] = this.rewriteJson(v, embedded);
      return out;
    }
    return value;
  }

  /**
   * Rewrite quoted strings in TOML text (basic "..." and literal '...').
   * Comments and unquoted values are left alone.
   */
  rewriteToml(text: string): string {
    return text.replace(
      /(#[^\n]*)|"((?:[^"\\\n]|\\.)*)"|'([^'\n]*)'/g,
      (whole, comment: string | undefined, basic: string | undefined, literal: string | undefined) => {
        if (comment !== undefined) return whole; // comments are left alone
        if (literal !== undefined) {
          const r = this.rewriteEmbedded(literal);
          return r === literal ? whole : r.includes("'") ? `"${escapeBasic(r)}"` : `'${r}'`;
        }
        const raw = unescapeBasic(basic ?? '');
        const r = this.rewriteEmbedded(raw);
        return r === raw ? whole : `"${escapeBasic(r)}"`;
      },
    );
  }
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function unescapeBasic(s: string): string {
  return s.replace(/\\(["\\bfnrt])/g, (_, c: string) =>
    ({ '"': '"', '\\': '\\', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t' })[c] ?? c,
  );
}

const TOML_ESCAPES: Record<string, string> = { '\b': '\\b', '\t': '\\t', '\n': '\\n', '\f': '\\f', '\r': '\\r' };

function escapeBasic(s: string): string {
  return s
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/[\u0000-\u001f\u007f]/g, (c) => TOML_ESCAPES[c] ?? `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

/** Parse "OLD=NEW". The split is on the last '=' that is followed by a path. */
export function parseMapping(arg: string): Mapping {
  const idx = arg.search(/=(?=[A-Za-z]:[\\/]|\/|\\\\|~)/);
  if (idx <= 0) throw new Error(`Invalid --map value "${arg}". Use --map OLD_PATH=NEW_PATH`);
  return { from: arg.slice(0, idx), to: arg.slice(idx + 1) };
}
