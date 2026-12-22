/**
 * Library entry point. The CLI (src/cli.ts) and any GUI call these same functions.
 */
export { exportBundle, type ExportOptions, type ExportResult } from './export.js';
export {
  importBundle,
  planImport,
  unpack,
  readManifest,
  mergeClaudeJson,
  importVault,
  checkVaultPassword,
  type VaultImportResult,
  type ImportOptions,
  type ImportPlan,
  type ImportResult,
  type ProjectPlan,
} from './import.js';
export { resolveLocations, type Locations, type LocationOverrides } from './locations.js';
export { PathRewriter, parseMapping, detectStyle, currentStyle, type Mapping, type PathStyle } from './rewrite.js';
export type { Manifest, ClaudeProject } from './manifest.js';
export { VERSION } from './version.js';
export { detect, type Detection, type ToolSummary } from './detect.js';
export { deleteBackup, listBackups, restoreBackup, type BackupEntry, type RestoreResult, type RestoreOptions } from './restore.js';
export { BACKUP_INFO, type BackupInfo } from './import.js';
export type { ProgressEvent, ProgressFn, ProgressPhase } from './progress.js';
export { findRunningAgents, type RunningAgent } from './processes.js';
export { AgentsRunningError, NotEnoughSpaceError, LinkedTargetError } from './import.js';
export { ProcessCheckError } from './processes.js';
export { selfTest } from './selftest.js';
export { encryptVault, decryptVault, generatePassword, checkPassword, VaultPasswordError, MIN_PASSWORD_LENGTH, type VaultData } from './vault.js';
export type { LinkRecord, DevItemRecord } from './manifest.js';
export { findDevSetup, scrubText, vscodeExtensions, DEV_LABELS, type DevSource, type DevItemId } from './devsetup.js';
export { initRepo, openRepo, changeRepoPassword, RepoPasswordError, RepoBusyError, REPO_HEADER } from './snapshot/repo.js';
export {
  takeSnapshot,
  listSnapshots,
  restoreSnapshot,
  restorePaths,
  exportFromSnapshot,
  prune,
  verify,
  snapshotsToKeep,
  rememberRepo,
  rememberedRepo,
  latestSnapshot,
  snapshotFiles,
  DEFAULT_KEEP,
  type SnapshotSummary,
  type SnapshotStats,
  type SnapshotResult,
  type KeepRule,
  type PruneResult,
  type VerifyResult,
} from './snapshot/snapshot.js';
