/**
 * Content-defined chunking (a gear hash, as in FastCDC and Kopia's splitters): a cut point is
 * placed where a rolling hash of the last 32 bytes matches a mask, so inserting or removing data
 * moves only the cut points near the change. Two snapshots of a large file that grew or changed in
 * one place then share all but a few pieces.
 */
import crypto from 'node:crypto';

export interface ChunkerParams {
  /** No cut before this many bytes. */
  min: number;
  /** Cut when the top `bits` bits of the hash are zero: about 2^bits bytes after `min` on average. */
  bits: number;
  /** Always cut at this many bytes. */
  max: number;
}

/** About 1.3 MB on average, 4 MB at most. */
export const DEFAULT_CHUNKER: ChunkerParams = { min: 256 * 1024, bits: 20, max: 4 * 1024 * 1024 };

/** A fixed table, the same in every repository (piece ids are keyed, so this reveals nothing). */
const GEAR = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) t[i] = crypto.createHash('sha256').update(`agent-move gear ${i}`).digest().readUInt32BE(0);
  return t;
})();

export function checkChunkerParams(p: ChunkerParams): void {
  if (!(Number.isInteger(p.min) && Number.isInteger(p.max) && Number.isInteger(p.bits) && p.min >= 64 && p.max >= p.min && p.bits >= 4 && p.bits <= 28))
    throw new Error('Invalid chunking settings in the backup folder.');
}

export class Chunker {
  private parts: Buffer[] = [];
  private len = 0;
  private hash = 0;
  private readonly mask: number;

  constructor(private readonly p: ChunkerParams) {
    checkChunkerParams(p);
    this.mask = ((0xffffffff << (32 - p.bits)) >>> 0);
  }

  /** Feed data; returns the pieces completed by it. */
  push(buf: Buffer): Buffer[] {
    const out: Buffer[] = [];
    const { min, max } = this.p;
    const mask = this.mask;
    let start = 0;
    let i = 0;
    const n = buf.length;
    while (i < n) {
      if (this.len < min) {
        // Nothing can cut before `min`: skip ahead without hashing.
        const skip = Math.min(min - this.len, n - i);
        i += skip;
        this.len += skip;
        if (this.len < min) break;
        this.hash = 0;
      }
      let h = this.hash;
      let len = this.len;
      let cut = false;
      while (i < n) {
        h = ((h << 1) + GEAR[buf[i]!]!) >>> 0;
        i++;
        len++;
        if ((h & mask) === 0 || len >= max) {
          cut = true;
          break;
        }
      }
      this.hash = h;
      this.len = len;
      if (cut) {
        this.parts.push(buf.subarray(start, i));
        out.push(this.parts.length === 1 ? Buffer.from(this.parts[0]!) : Buffer.concat(this.parts));
        this.parts = [];
        this.len = 0;
        this.hash = 0;
        start = i;
      }
    }
    if (start < n) this.parts.push(Buffer.from(buf.subarray(start, n)));
    return out;
  }

  /** The last, possibly short, piece; null when there is none. */
  end(): Buffer | null {
    if (!this.parts.length) return null;
    const b = Buffer.concat(this.parts);
    this.parts = [];
    this.len = 0;
    this.hash = 0;
    return b;
  }
}
