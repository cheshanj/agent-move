import os from 'node:os';
import path from 'node:path';

export interface Locations {
  home: string;
  /** Claude Code config dir (~/.claude, or $CLAUDE_CONFIG_DIR). */
  claudeDir: string;
  /** Claude Code global state file (~/.claude.json). */
  claudeJson: string;
  /** Codex home (~/.codex, or $CODEX_HOME). */
  codexDir: string;
}

export interface LocationOverrides {
  home?: string;
  claudeDir?: string;
  codexDir?: string;
}

export function resolveLocations(o: LocationOverrides = {}, env = process.env): Locations {
  const home = o.home ?? os.homedir();
  // A variable that is set but empty counts as not set, as it does for the tools themselves.
  const claudeDir = o.claudeDir ?? (env.CLAUDE_CONFIG_DIR || path.join(home, '.claude'));
  // When CLAUDE_CONFIG_DIR is set, Claude Code keeps .claude.json inside it.
  const claudeJson =
    o.claudeDir || env.CLAUDE_CONFIG_DIR
      ? path.join(claudeDir, '.claude.json')
      : path.join(home, '.claude.json');
  const codexDir = o.codexDir ?? (env.CODEX_HOME || path.join(home, '.codex'));
  return { home, claudeDir, claudeJson, codexDir };
}
