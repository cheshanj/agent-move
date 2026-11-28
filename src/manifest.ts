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
  /** Files or folders that could not be read. When non-empty the bundle is incomplete. */
  errors?: { path: string; message: string }[];
  /** Secret values (MCP API keys etc.) that were blanked; re-enter them on the new computer. */
  strippedSecrets?: string[];
  /** Every file in the bundle (bundle-relative, '/'-separated) with size and sha256. */
  files?: BundleFile[];
}

export interface BundleFile {
  path: string;
  size: number;
  sha256: string;
}
