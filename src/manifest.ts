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
  /**
   * Links inside ~/.claude or ~/.codex (e.g. skills that are junctions into ~/.agents) that point
   * elsewhere in the home folder. Their targets travel under "home/", and import recreates the links.
   */
  links?: LinkRecord[];
  /** Folders from the home folder packed under "home/" because links point into them. */
  home?: { roots: string[]; fileCount: number } | null;
  /**
   * Present when keys were locked in a password-protected vault (vault.enc). Lists bundle paths
   * only, never values. `files` are config files whose blanked copy the vault replaces, plus
   * sign-in and secret files that travel only inside the vault.
   */
  vault?: { files: string[]; logins: boolean };
  /**
   * Developer setup (git, SSH, package managers, VS Code, shell profiles) under "dev/<id>/".
   * `files` travel readable; `vaulted` (private keys, credential files) only inside the vault;
   * `blanked` are readable files whose keys were blanked (the vault, if any, has them whole).
   */
  dev?: { items: DevItemRecord[]; vscodeExtensions?: string[] };
  /** A keys-only bundle (agent-move vault export): just the vault, no settings or history. */
  vaultOnly?: boolean;
  /** Every file in the bundle (bundle-relative, '/'-separated) with size and sha256. */
  files?: BundleFile[];
}

export interface BundleFile {
  path: string;
  size: number;
  sha256: string;
}

export interface LinkRecord {
  tool: 'claude' | 'codex';
  /** '/'-separated path of the link inside the tool's folder. */
  path: string;
  /** '/'-separated target, relative to the home folder. */
  target: string;
  kind: 'dir' | 'file';
}

export interface DevItemRecord {
  id: string;
  label: string;
  /** Source platform's root folder, for display. */
  root: string;
  files: string[];
  vaulted: string[];
  blanked: string[];
}
