/**
 * Merging an import into what this computer already has, instead of replacing it.
 *
 * - Chats (one file per conversation): kept from whichever computer has the newer copy.
 * - Prompt history and Codex's session index (shared JSONL files): lines from both, no duplicates.
 * - Codex's databases: merged row by row (see mergeDb in sqlite.ts).
 * Anything that exists only on this computer is left alone; anything only in the bundle is added.
 */
import fsp from 'node:fs/promises';

export type MergeKind = 'chat' | 'lines' | 'db';

/** How a file from the bundle is combined with one already at its destination; null = replace. */
export function mergeKind(tool: 'claude' | 'codex' | 'home', rel: string): MergeKind | null {
  if (tool === 'claude') {
    if (rel === 'history.jsonl') return 'lines';
    if (rel.startsWith('projects/') && rel.endsWith('.jsonl')) return 'chat';
  }
  if (tool === 'codex') {
    if (rel === 'history.jsonl' || rel === 'session_index.jsonl') return 'lines';
    if (/^(sessions|archived_sessions)\//.test(rel) && rel.endsWith('.jsonl')) return 'chat';
    if (/^[^/]+\.(sqlite3?|db)$/i.test(rel)) return 'db';
  }
  return null;
}

/** A time from a JSON record, in ms: timestamp / ts / updated_at (ISO text, seconds or ms). */
export function recordTime(v: unknown): number | null {
  if (!v || typeof v !== 'object') return null;
  const o = v as Record<string, unknown>;
  for (const k of ['timestamp', 'ts', 'updated_at', 'updatedAt', 'created_at']) {
    const t = o[k];
    if (typeof t === 'number' && Number.isFinite(t)) return t < 1e11 ? t * 1000 : t;
    if (typeof t === 'string') {
      const n = Date.parse(t);
      if (!Number.isNaN(n)) return n;
    }
  }
  const p = o.payload;
  return p && typeof p === 'object' && p !== v ? recordTime(p) : null;
}

/** The time of the last record in a JSONL file that has one (reads only the end of the file). */
export async function lastRecordTime(file: string): Promise<number | null> {
  const fh = await fsp.open(file, 'r');
  try {
    const { size } = await fh.stat();
    for (let span = 64 * 1024; ; span *= 4) {
      const start = Math.max(0, size - span);
      const buf = Buffer.alloc(size - start);
      await fh.read(buf, 0, buf.length, start);
      const lines = buf.toString('utf8').split('\n');
      if (start > 0) lines.shift(); // probably cut in the middle
      for (let i = lines.length - 1; i >= 0; i--) {
        const line = lines[i]!.trim();
        if (!line) continue;
        try {
          const t = recordTime(JSON.parse(line));
          if (t !== null) return t;
        } catch {
          /* not JSON */
        }
      }
      if (start === 0 || span > 16 * 1024 * 1024) return null;
    }
  } finally {
    await fh.close();
  }
}

/**
 * Whether the bundle's copy of a chat should replace the one here: true if its last message is
 * newer. Chats only grow, so with equal times the longer file wins; with no times, the newer file.
 */
export async function incomingChatIsNewer(incoming: string, existing: string): Promise<boolean> {
  const [a, b] = await Promise.all([lastRecordTime(incoming), lastRecordTime(existing)]);
  const [sa, sb] = await Promise.all([fsp.stat(incoming), fsp.stat(existing)]);
  if (a !== null && b !== null && a !== b) return a > b;
  if (a !== null && b === null) return true;
  if (a === null && b !== null) return false;
  if (sa.size !== sb.size) return sa.size > sb.size;
  return a === null && sa.mtimeMs > sb.mtimeMs;
}

/**
 * Combine two JSONL files' lines: everything here, plus lines from the bundle that aren't here.
 * Lines with an `id` (Codex's session index) are one per id; the newer one is kept. The result is
 * in time order where lines carry a time.
 */
export function mergeJsonlText(existing: string, incoming: string): string {
  type L = { text: string; time: number | null; id: string | null; order: number };
  const parse = (text: string, from: number): L[] =>
    text
      .split('\n')
      .map((l) => l.replace(/\r$/, ''))
      .filter((l) => l.trim())
      .map((l, i) => {
        try {
          const v = JSON.parse(l) as Record<string, unknown>;
          return { text: l, time: recordTime(v), id: typeof v?.id === 'string' ? v.id : null, order: from + i };
        } catch {
          return { text: l, time: null, id: null, order: from + i };
        }
      });
  const mine = parse(existing, 0);
  const theirs = parse(incoming, 1e9);
  const out: L[] = [];
  const byId = new Map<string, number>();
  const seen = new Set<string>();
  for (const l of [...mine, ...theirs]) {
    if (seen.has(l.text)) continue;
    seen.add(l.text);
    if (l.id !== null) {
      const at = byId.get(l.id);
      if (at !== undefined) {
        const cur = out[at]!;
        if ((l.time ?? -Infinity) > (cur.time ?? -Infinity)) out[at] = { ...l, order: cur.order };
        continue;
      }
      byId.set(l.id, out.length);
    }
    out.push(l);
  }
  if (out.every((l) => l.time !== null)) out.sort((x, y) => x.time! - y.time! || x.order - y.order);
  return out.map((l) => l.text).join('\n') + (out.length ? '\n' : '');
}
