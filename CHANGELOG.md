# Changelog

## Unreleased

### Added
- App: **Get files** on a snapshot. Browse or search it, pick files or folders, and copy them into
  a new folder without touching the ones in use.
- App: **Restore** now shows the same check as an import first: where each project lives on this
  computer (editable), merge or replace chats, and the space needed. Before, a restore from the app
  could not change project folders.
- App: the copies made before each import or restore are listed with their size, and can be deleted.
- App: the start screen shows when the last snapshot was taken, or that the backup drive isn't connected.
- App: the browser's Back button moves between screens, the tab title shows a job's progress,
  password boxes have a Show button, and keyboard focus stays put when a screen updates.
- The backup step of an import or restore shows its progress and can be cancelled part-way.

### Changed
- Snapshots, full checks and restores use several processor cores. On a 488 MB test folder with 4
  cores: first snapshot 13.1 s to 6.7 s, full check 5.4 s to 2.7 s, restore 13.9 s to 10.0 s.
- Copies are instant on drives that support cloning (APFS, Btrfs, ReFS).

### Fixed
- When the backup drive failed or filled up during a snapshot, the error was first recorded against
  whichever file was being read. The snapshot now stops with the real reason.
- App: undoing an import from the start screen took one click; it now asks first.
- App: "Login tokens never leave this computer" was shown even when a vault carried them.

## 0.3.0 (2026-12-09)

### Changed
- Import merges chats with what the computer already has, instead of replacing them. Chats here
  are kept, the bundle's are added, and for the same chat the copy with the latest message wins.
  Prompt history and Codex's session index are combined, and Codex's databases are merged row by
  row (local chats used to disappear from the Codex app's list). `--replace`, or the
  "Replace the chats on this computer" box in the app, gives the old behaviour.

### Fixed
- Undo puts a folder back file by file when it can't be swapped whole. On Windows, the ChatGPT app's
  `codex-windows-sandbox-service` keeps files in ~/.codex open even with the app closed. That
  service no longer counts as Codex running.
- Import failed with EPERM on Windows when the new computer already had read-only files at the
  same place (git object files in Codex's plugin cache). They are now replaced.
- A file held for a moment by antivirus or an app that just closed (EBUSY) is retried for a few
  seconds before the import or undo gives up.
- Undo no longer fails on a file that wasn't there before the import and still isn't (e.g. a
  PowerShell profile on a redirected network Documents folder).

## 0.2.2 (2026-12-09)

### Fixed
- Cancelling a save could hang for ever when it was in the middle of a large file, leaving the
  app stuck on "another job is still running". It now stops at once and removes the half-written file.
- A job no longer disappears when the page is refreshed or opened in a second tab: the app shows
  it again with its progress and a Cancel button. Starting a second job shows the running one.

### Added
- Progress moves within large files, and the progress screen shows how long the job has run and
  says it is still working when a file takes a while.
- "Choose folder…" buttons for Save to and the backup folder.
- Cleaning up old snapshots can be cancelled (it stops before deleting anything).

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
