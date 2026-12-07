# Changelog

## 0.2.1 (2026-12-07)

### Added
- **Backups screen in the app**: create or open a backup folder, take a snapshot, see the
  list, restore one, check them (`verify --full`) and clean up old ones, without the command
  line. The app remembers the folder; the password is asked each time and never saved. (#12)

## 0.2.0 (2026-12-05)

### Added
- **Snapshots**: `repo init`, `snapshot`, `snapshots`, `restore` (whole snapshot or `--path`),
  `import --from-repo`, `export --from-snapshot`, `prune`, `verify [--full]` and `repo passwd`.
  An encrypted backup folder (AES-256-GCM, scrypt-wrapped master key) where each snapshot
  after the first stores only what changed (content-defined chunking). Restores go through
  the normal import, so they are backed up first and `undo` works. (#7, #8)
- **Vault**: keys, tokens and Claude Code / Codex sign-ins travel in a password-locked
  `vault.enc` inside the bundle; `vault export` / `vault import` move only those. (#3)
- **Linked skills**: links and junctions into `~/.agents` are packed and recreated. (#3)
- **Developer setup**: git, SSH (private keys vault-only), npm/Yarn/pip, VS Code settings
  and extension list, shell and PowerShell profiles. `--no-dev`, `--install-extensions`. (#3)
- Apache-2.0 licence and NOTICE. (#7)

### Changed
- JSON with comments or trailing commas is checked for keys too; JSON that can't be read
  only travels inside the vault. (#4)
- Export writes to a temporary file and renames it into place, so a cancelled export never
  replaces an earlier bundle. Bundles are limited to your account on Windows. (#4)
- The running-app check also finds the ChatGPT desktop app and fails safe when it can't tell. (#4)
- Files an app deletes while a snapshot runs are listed as skipped, not as errors. (#8)

### Fixed
- Import never writes through a link or junction, and refuses a linked tool folder. (#4)
- Only abandoned unpack folders are cleaned up. (#4)
- A failed vault import puts the earlier files back. (#4)
- Backing up `~/.claude\skills` junctions no longer fails on a normal Windows account. (#5)

## 0.1.0 (2026-11-29)

- First version: `export`, `import`, `inspect`, `undo`, with project path rewriting across
  macOS, Linux and Windows, SQLite-safe copies, MCP keys blanked by default, and the
  point-and-click app (`agent-move` / `agent-move ui`). (#1, #2)
