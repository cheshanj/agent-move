/**
 * Library entry point. The CLI (src/cli.ts) and any GUI call these same functions.
 */
export { exportBundle, type ExportOptions, type ExportResult } from './export.js';
export {
  importBundle,
  planImport,
  unpack,
  mergeClaudeJson,
  type ImportOptions,
  type ImportPlan,
  type ImportResult,
  type ProjectPlan,
} from './import.js';
export { resolveLocations, type Locations, type LocationOverrides } from './locations.js';
export { PathRewriter, parseMapping, detectStyle, currentStyle, type Mapping, type PathStyle } from './rewrite.js';
export type { Manifest, ClaudeProject } from './manifest.js';
export { VERSION } from './version.js';
