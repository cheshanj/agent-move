import type { PathStyle } from './rewrite.js';

export const FORMAT_VERSION = 1;

export interface ClaudeProject {
  /** Folder name under ~/.claude/projects (encoded path). */
  dir: string;
  /** Original absolute project path, if it could be determined. */
  path: string | null;
}

export interface Manifest {
  format: number;
  tool: 'agent-move';
  toolVersion: string;
  createdAt: string;
  source: {
    platform: NodeJS.Platform;
    style: PathStyle;
    home: string;
    claudeDir: string;
    codexDir: string;
  };
  includesHistory: boolean;
  claude: { included: boolean; hasClaudeJson: boolean; fileCount: number; projects: ClaudeProject[] } | null;
  codex: { included: boolean; fileCount: number; projects: string[] } | null;
  /** Things the user should know, e.g. secret-looking values that were kept. */
  warnings: string[];
}
