import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);

export interface RunningAgent {
  tool: 'claude' | 'codex';
  pid: number;
  command: string;
}

const PATTERNS: [RunningAgent['tool'], RegExp][] = [
  // Windows command lines often quote the program: "C:\\...\\claude.exe" --resume
  ['claude', /(^|[\\/\s"])claude(\.exe)?(\s|"|$)|@anthropic-ai[\\/]claude-code/i],
  ['codex', /(^|[\\/\s"])(codex|codex-cli|Codex)(\.exe)?(\s|"|$)|@openai[\\/]codex/i],
  // The Codex desktop app ships as ChatGPT.exe (Windows package OpenAI.Codex / OpenAI.ChatGPT) or Codex.app.
  ['codex', /(^|[\\/"])ChatGPT(\.exe)?("|\s|$)|OpenAI\.(Codex|ChatGPT)|Codex\.app\/Contents\/MacOS\/|ChatGPT\.app\/Contents\/MacOS\/ChatGPT(\s|$)/i],
];

/** The process list could not be read, so it is unknown whether Claude Code or Codex is running. */
export class ProcessCheckError extends Error {
  constructor(cause: string) {
    super(`Couldn't check whether Claude Code or Codex is running (${cause}). Close them, then import again with --force (or "Import anyway" in the app).`);
    this.name = 'ProcessCheckError';
  }
}

/**
 * Claude Code or Codex processes that are running now. They can overwrite
 * imported files or hold them locked, so import refuses while any are found.
 * Returns [] if the process list can't be read; with `strict`, throws ProcessCheckError instead,
 * so an import never goes ahead on an unknown answer.
 */
export async function findRunningAgents(opts: { strict?: boolean } = {}): Promise<RunningAgent[]> {
  let lines: { pid: number; command: string }[] = [];
  try {
    if (process.platform === 'win32') {
      lines = await windowsProcesses();
    } else {
      const { stdout } = await run('ps', ['-A', '-o', 'pid=', '-o', 'args='], { maxBuffer: 16 << 20 });
      lines = stdout
        .split('\n')
        .map((l) => /^\s*(\d+)\s+(.*)$/.exec(l))
        .filter((m): m is RegExpExecArray => !!m)
        .map((m) => ({ pid: Number(m[1]), command: m[2]! }));
    }
  } catch (e) {
    if (opts.strict) throw new ProcessCheckError((e as NodeJS.ErrnoException).code ?? (e as Error).message.split('\n')[0]!);
    return [];
  }
  if (!lines.length && opts.strict) throw new ProcessCheckError('the process list was empty');
  const out: RunningAgent[] = [];
  for (const l of lines) {
    if (l.pid === process.pid || /agent-move/i.test(l.command)) continue;
    if (isClaudeDesktopApp(l.command)) continue;
    // A Windows service the ChatGPT app installs; it runs even with the app closed and can't be
    // stopped without admin rights. It only holds ~/.codex/.sandbox*, which import doesn't write.
    if (/codex-windows-sandbox-service/i.test(l.command)) continue;
    for (const [tool, re] of PATTERNS) {
      if (re.test(l.command)) {
        out.push({ tool, pid: l.pid, command: l.command.slice(0, 200) });
        break;
      }
    }
  }
  return out;
}

/**
 * The Claude desktop app (Claude.exe, Claude.app, "Claude Helper") is not Claude Code;
 * the Claude Code it runs shows up as its own lowercase `claude` process.
 */
function isClaudeDesktopApp(command: string): boolean {
  return /Claude\.app\/Contents\/(MacOS\/Claude(\s|$)|Frameworks\/)|(^|[\\/"])Claude(\.exe)?("|\s|$)|(^|[\\/])Claude Helper/.test(command) && !/@anthropic-ai[\\/]claude-code/i.test(command);
}

/**
 * Full command lines on Windows, so that Claude Code installed with npm (a node.exe
 * process) is found. Falls back to image names from tasklist.
 */
async function windowsProcesses(): Promise<{ pid: number; command: string }[]> {
  try {
    const ps =
      'Get-CimInstance Win32_Process | ForEach-Object { "$($_.ProcessId)`t$(if ($_.CommandLine) { $_.CommandLine } else { $_.Name })" }';
    const { stdout } = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], {
      windowsHide: true,
      maxBuffer: 64 << 20,
      timeout: 30_000,
    });
    const out = stdout
      .split(/\r?\n/)
      .map((l) => /^(\d+)\t(.*)$/.exec(l))
      .filter((m): m is RegExpExecArray => !!m)
      .map((m) => ({ pid: Number(m[1]), command: m[2]! }));
    if (out.length) return out;
  } catch {
    /* PowerShell unavailable or blocked: use tasklist */
  }
  const { stdout } = await run('tasklist', ['/fo', 'csv', '/nh'], { windowsHide: true, maxBuffer: 16 << 20 });
  return stdout
    .split(/\r?\n/)
    .map((l) => /^"([^"]+)","(\d+)"/.exec(l))
    .filter((m): m is RegExpExecArray => !!m)
    .map((m) => ({ pid: Number(m[2]), command: m[1]! }));
}
