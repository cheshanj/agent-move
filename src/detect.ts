import fsp from 'node:fs/promises';
import path from 'node:path';
import { exists, mapLimit, walk } from './fsutil.js';
import type { Locations } from './locations.js';
import {
  CLAUDE_EXCLUDE_TOP,
  CODEX_EXCLUDE_TOP,
  codexProjectsFromToml,
  isClaudeHistoryFile,
  isCodexHistoryFile,
  shouldSkip,
} from './rules.js';

export interface ToolSummary {
  found: boolean;
  dir: string;
  /** Files that an export would include (with history). */
  fileCount: number;
  totalBytes: number;
  /** Part of totalBytes that is conversation history (dropped with history: false). */
  historyBytes: number;
  historyFileCount: number;
  projectCount: number;
}

export interface Detection {
  claude: ToolSummary & { claudeJson: string; hasClaudeJson: boolean };
  codex: ToolSummary;
}

/** Look at what is on this computer without copying or packing anything. */
export async function detect(loc: Locations): Promise<Detection> {
  const [claude, codex] = await Promise.all([
    summarize(loc.claudeDir, CLAUDE_EXCLUDE_TOP, isClaudeHistoryFile, loc.claudeJson),
    summarize(loc.codexDir, CODEX_EXCLUDE_TOP, isCodexHistoryFile),
  ]);
  try {
    claude.projectCount = (await fsp.readdir(path.join(loc.claudeDir, 'projects'), { withFileTypes: true })).filter((d) =>
      d.isDirectory(),
    ).length;
  } catch {
    /* none */
  }
  const hasClaudeJson = await exists(loc.claudeJson);
  if (hasClaudeJson) {
    claude.found = true;
    claude.fileCount++;
    claude.totalBytes += (await fsp.stat(loc.claudeJson)).size;
  }

  try {
    codex.projectCount = codexProjectsFromToml(await fsp.readFile(path.join(loc.codexDir, 'config.toml'), 'utf8')).length;
  } catch {
    /* no config */
  }
  return { claude: { ...claude, claudeJson: loc.claudeJson, hasClaudeJson }, codex };
}

async function summarize(
  dir: string,
  excludeTop: Set<string>,
  isHistory: (rel: string) => boolean,
  skipAbs?: string,
): Promise<ToolSummary> {
  const s: ToolSummary = {
    found: await exists(dir),
    dir,
    fileCount: 0,
    totalBytes: 0,
    historyBytes: 0,
    historyFileCount: 0,
    projectCount: 0,
  };
  if (!s.found) return s;
  const { files } = await walk(dir, (rel, isDir) => shouldSkip(rel, excludeTop, isDir));
  const sizes = await mapLimit(files, 32, (f) => fsp.stat(f.abs).then((st) => st.size, () => null));
  for (const [i, f] of files.entries()) {
    const size = sizes[i]!;
    if (size === null || (skipAbs && path.resolve(f.abs) === path.resolve(skipAbs))) continue;
    s.fileCount++;
    s.totalBytes += size;
    if (isHistory(f.rel)) {
      s.historyBytes += size;
      s.historyFileCount++;
    }
  }
  return s;
}
