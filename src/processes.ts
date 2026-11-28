import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);

export interface RunningAgent {
  tool: 'claude' | 'codex';
  pid: number;
  command: string;
}

const PATTERNS: [RunningAgent['tool'], RegExp][] = [
  ['claude', /(^|[\\/\s])claude(\.exe)?(\s|$)|@anthropic-ai[\\/]claude-code/i],
  ['codex', /(^|[\\/\s])(codex|codex-cli|Codex)(\.exe)?(\s|$)|@openai[\\/]codex/i],
];

/**
 * Claude Code or Codex processes that are running now. They can overwrite
 * imported files or hold them locked, so import refuses while any are found.
 * Returns [] if the process list can't be read.
 */
export async function findRunningAgents(): Promise<RunningAgent[]> {
  let lines: { pid: number; command: string }[] = [];
  try {
    if (process.platform === 'win32') {
      const { stdout } = await run('tasklist', ['/fo', 'csv', '/nh'], { windowsHide: true, maxBuffer: 16 << 20 });
      lines = stdout
        .split(/\r?\n/)
        .map((l) => /^"([^"]+)","(\d+)"/.exec(l))
        .filter((m): m is RegExpExecArray => !!m)
        .map((m) => ({ pid: Number(m[2]), command: m[1]! }));
    } else {
      const { stdout } = await run('ps', ['-A', '-o', 'pid=', '-o', 'args='], { maxBuffer: 16 << 20 });
      lines = stdout
        .split('\n')
        .map((l) => /^\s*(\d+)\s+(.*)$/.exec(l))
        .filter((m): m is RegExpExecArray => !!m)
        .map((m) => ({ pid: Number(m[1]), command: m[2]! }));
    }
  } catch {
    return [];
  }
  const out: RunningAgent[] = [];
  for (const l of lines) {
    if (l.pid === process.pid || /agent-move/i.test(l.command)) continue;
    for (const [tool, re] of PATTERNS) {
      if (re.test(l.command)) {
        out.push({ tool, pid: l.pid, command: l.command.slice(0, 200) });
        break;
      }
    }
  }
  return out;
}
