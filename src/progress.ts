export type ProgressPhase = 'collect' | 'pack' | 'unpack' | 'backup' | 'write';

export interface ProgressEvent {
  phase: ProgressPhase;
  /** Which tool's files, when the phase is per tool. */
  tool?: 'claude' | 'codex' | 'home';
  done: number;
  total: number;
  /** '/'-separated path relative to the tool's folder, for per-file phases. */
  path?: string;
  /** Byte counts, where known (collect, pack, unpack, write). */
  bytesDone?: number;
  bytesTotal?: number;
}

export type ProgressFn = (e: ProgressEvent) => void;

/** Emit at most every `everyMs` ms, plus always the first and last event of a run. */
export function throttle(fn: ProgressFn | undefined, everyMs = 50): ProgressFn {
  if (!fn) return () => {};
  let last = 0;
  return (e) => {
    const now = Date.now();
    if ((e.done === 0 && !e.bytesDone) || e.done >= e.total || now - last >= everyMs) {
      last = now;
      fn(e);
    }
  };
}
