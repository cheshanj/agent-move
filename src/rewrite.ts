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

interface Rule {
  from: string;
  to: string;
  style: PathStyle;
  norm: string;
}

/** Whether every path under `inner` is also under `outer`. */
function covers(outer: Rule, inner: Rule): boolean {
  if (outer.style !== inner.style) return false;
  if (outer.norm === inner.norm) return true;
  const sep = outer.style === 'win32' ? '\\' : '/';
  return inner.norm.startsWith(outer.norm.endsWith(sep) ? outer.norm : outer.norm + sep);
}

export class PathRewriter {
  private readonly mappings: Rule[];

  constructor(
    mappings: Mapping[],
    private readonly targetStyle: PathStyle = currentStyle(),
  ) {
    const all = mappings
      .filter((m) => m.from && m.to)
      .map((m) => {
        const from = stripTrailingSep(m.from);
        const style = detectStyle(from) ?? 'posix';
        return { from, to: stripTrailingSep(m.to), style, norm: normalizeForCompare(from, style) };
      });
    const changes = (m: Rule) => m.from !== m.to || m.style !== targetStyle;
    this.mappings = all
      // A mapping to the same path only matters when a wider one would move it: "keep this folder".
      .filter((m) => changes(m) || all.some((o) => changes(o) && covers(o, m)))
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
      // A root prefix such as "D:\" or "/" already ends at a separator.
      const fromIsRoot = /[\\/]$/.test(m.from);
      const next = s.charAt(m.from.length);
      if (!fromIsRoot && next !== '' && next !== '/' && !(style === 'win32' && next === '\\')) continue;
      if (m.from === m.to && style === this.targetStyle) return s;
      let rest = s.slice(m.from.length);
      if (fromIsRoot && rest && !/[\\/]$/.test(m.to)) rest = '/' + rest;
      if (style === 'win32' && this.targetStyle === 'win32') {
        // Windows to Windows: keep the separator style the path was written with. Claude Code
        // stores project keys as "C:/Users/..."; flipping them to backslashes loses their state.
        const fwd = s.charAt(2) === '/' || (!s.includes('\\') && s.includes('/'));
        if (fwd) return m.to.replace(/\\/g, '/') + rest.replace(/\\/g, '/');
        return m.to + rest.replace(/\//g, '\\');
      }
      return m.to + this.convertSeparators(rest, style);
    }
    return s;
  }

  /**
   * Separators for the target system. Between two POSIX systems nothing changes: a backslash there
   * is not a separator but an escape ("Application\\ Support" in a shell profile) or part of a name.
   */
  private convertSeparators(p: string, style: PathStyle): string {
    if (this.targetStyle === 'win32') return p.replace(/\//g, '\\');
    return style === 'win32' ? p.replace(/\\/g, '/') : p;
  }

  /** Paths that ended up as the same key after rewriting (e.g. "C:/x" and "c:/x"); their entries were merged. */
  readonly collisions: string[] = [];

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
      const m = this.mappings.find((x) => {
        const n = normalizeForCompare(from, x.style);
        return n === x.norm || (/[\\/]$/.test(x.norm) && n + (x.style === 'win32' ? '\\' : '/') === x.norm);
      });
      if (!m || (m.style === 'posix' && from !== m.from && from + '/' !== m.from)) return whole;
      if (m.from.length > 1 && /[\\/]$/.test(m.from) && !tail) return whole; // a bare "D:" is not a path
      if (m.from === m.to && m.style === this.targetStyle) return whole;
      // Windows to Windows keeps the separator style the path was written with; this also
      // covers URL-style paths ("/C:/Users/x", "file:local:/C:/…").
      if (m.style === 'win32' && this.targetStyle === 'win32') {
        const to = m.to.replace(/[\\/]$/, '');
        // Only a path written entirely with '/' stays that way; mixed separators become native.
        const fwd = !from.includes('\\') && !tail.includes('\\') && (from.includes('/') || tail.includes('/'));
        return fwd ? lead + to.replace(/\\/g, '/') + tail.replace(/\\/g, '/') : lead + to + tail.replace(/\//g, '\\');
      }
      const t = this.convertSeparators(tail, m.style);
      const to = m.to.length > 1 ? m.to.replace(/[\\/]$/, '') : m.to;
      // "/C:/x" moving to a POSIX machine becomes "/new/x", not "//new/x".
      if (m.style === 'win32' && lead === '/' && this.targetStyle === 'posix') return to + t;
      return lead + to + t;
    });
    // One path at the very start and nothing else to rewrite: treat the whole string as
    // that path, so spaces in it ("/Users/a/My Files/x") keep separator conversion going.
    if (direct !== s && count <= 1) return direct;
    return out;
  }

  private _embedded?: RegExp;
  private embeddedRegex(): RegExp {
    if (this._embedded) return this._embedded;
    // Root prefixes ("D:\", "/") are matched without their separator; the separator is part of the tail.
    const alts = this.mappings
      .map((m) => ({ f: m.from.length > 1 ? m.from.replace(/[\\/]$/, '') : m.from, style: m.style }))
      .filter((x) => x.f !== '/')
      .map((x) => (x.style === 'win32' ? x.f.split(/[\\/]/).map(escapeRe).join('[\\\\/]') : escapeRe(x.f)));
    if (!alts.length) return (this._embedded = /(?!)/g);
    const flags = this.mappings.some((m) => m.style === 'win32') ? 'gi' : 'g';
    this._embedded = new RegExp(
      `(^|[\\s"'\`=:(,;\\[{/])(${alts.join('|')})((?:[\\\\/][^\\s"'\`),;:\\]}]*)?)(?=$|[\\s"'\`),;:\\]}])`,
      flags,
    );
    return this._embedded;
  }

  /**
   * Rewrite the quoted strings of JSON that has comments or trailing commas (VS Code settings),
   * leaving the comments and the layout as they are.
   */
  rewriteJsoncText(text: string): string {
    return text.replace(/("(?:[^"\\\n]|\\.)*")|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (whole, str: string | undefined) => {
      if (str === undefined) return whole;
      try {
        const v = JSON.parse(str) as string;
        const r = this.rewriteEmbedded(v);
        return r === v ? whole : JSON.stringify(r);
      } catch {
        return whole;
      }
    });
  }

  /** Recursively rewrite string values and object keys in parsed JSON. */
  rewriteJson(value: unknown, embedded = false): unknown {
    if (typeof value === 'string') return embedded ? this.rewriteEmbedded(value) : this.rewrite(value);
    if (Array.isArray(value)) return value.map((v) => this.rewriteJson(v, embedded));
    if (value && typeof value === 'object') {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value)) {
        const nk = embedded ? this.rewriteEmbedded(k) : this.rewrite(k);
        const nv = this.rewriteJson(v, embedded);
        if (Object.prototype.hasOwnProperty.call(out, nk)) {
          // Two keys became one (e.g. "C:/x" and "c:/x", or a key that already used the new path):
          // merge instead of letting the last one silently win.
          if (this.collisions.length < 100) this.collisions.push(nk);
          out[nk] = mergeValues(out[nk], nv);
        } else out[nk] = nv;
      }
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
      /("""[\s\S]*?"""|'''[\s\S]*?''')|(#[^\n]*)|"((?:[^"\\\n]|\\.)*)"|'([^'\n]*)'/g,
      (whole, multi: string | undefined, comment: string | undefined, basic: string | undefined, literal: string | undefined) => {
        if (multi !== undefined || comment !== undefined) return whole; // multi-line strings and comments are left alone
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
  return s.replace(/\\(?:u([0-9a-fA-F]{4})|U([0-9a-fA-F]{8})|(["\\bfnrte]))/g, (_, u4?: string, u8?: string, c?: string) => {
    if (u4 || u8) return String.fromCodePoint(parseInt((u4 ?? u8)!, 16));
    return ({ '"': '"', '\\': '\\', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t', e: '\u001b' } as Record<string, string>)[c!] ?? c!;
  });
}

/** Merge two values that ended up under the same key: objects field by field (first one wins on conflict). */
function mergeValues(a: unknown, b: unknown): unknown {
  if (a && b && typeof a === 'object' && typeof b === 'object' && !Array.isArray(a) && !Array.isArray(b)) {
    const out: Record<string, unknown> = { ...(b as Record<string, unknown>) };
    for (const [k, v] of Object.entries(a as Record<string, unknown>)) out[k] = k in out ? mergeValues(v, out[k]) : v;
    return out;
  }
  return a;
}

const TOML_ESCAPES: Record<string, string> = { '\b': '\\b', '\t': '\\t', '\n': '\\n', '\f': '\\f', '\r': '\\r' };

function escapeBasic(s: string): string {
  return s
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/[\u0000-\u001f\u007f]/g, (c) => TOML_ESCAPES[c] ?? `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

/** Parse "OLD=NEW". The split is on the first '=' that is followed by a path. */
export function parseMapping(arg: string): Mapping {
  const idx = arg.search(/=(?=[A-Za-z]:[\\/]|\/|\\\\|~)/);
  if (idx <= 0) throw new Error(`Invalid --map value "${arg}". Use --map OLD_PATH=NEW_PATH`);
  return { from: arg.slice(0, idx), to: arg.slice(idx + 1) };
}
