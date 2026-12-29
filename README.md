# agent-move

[![QA branch CI](https://github.com/cheshanj/agent-move/actions/workflows/ci.yml/badge.svg?branch=qa&event=push)](https://github.com/cheshanj/agent-move/actions/workflows/ci.yml?query=branch%3Aqa) **qa** · [![Production branch CI](https://github.com/cheshanj/agent-move/actions/workflows/ci.yml/badge.svg?branch=prod&event=push)](https://github.com/cheshanj/agent-move/actions/workflows/ci.yml?query=branch%3Aprod) **prod** · [Apache 2.0](LICENSE)

Move Claude Code and OpenAI Codex CLI between computers without rebuilding your setup. Review the settings, skills, agents, MCP servers and chats to transfer. The importer rewrites project paths for the destination. Encrypted snapshots can also restore individual files.

**TypeScript · Node.js 22+ · macOS · Linux · Windows**

[Quick start](#quick-start) · [What moves](#what-moves) · [Vault](#the-vault) · [Changes in 0.4.0](CHANGELOG.md)

![The agent-move start screen with export, import and encrypted backup options](docs/preview.png)

*The local interface with sample file counts. No personal configuration or chats are shown.*

## Try a transfer with sample data

Clone the repository and run the self-test from its root. It uses synthetic files to check an export and import before you move your own data.

```sh
npm ci --ignore-scripts
npm run build
node dist/src/bin.js --self-test
```

API keys and tokens are omitted by default. Use the password-protected vault to transfer credentials. The legacy `--keep-secrets` option can store secrets in plain text. Avoid it. Treat exported chat history as sensitive even when credentials are omitted.

## Quick start

The easiest way is the app. Run this on both computers, starting with the old one:

```sh
npx github:cheshanj/agent-move
```

> **Not on npm.** Plain `npx agent-move` runs an unrelated package that happens to have the same
> name. Always use `npx github:cheshanj/agent-move` (add `#prod` for the released version).
>
> npm 12 refuses GitHub installs by default (`EALLOWGIT`). Then clone and run it instead:
> `git clone -b prod https://github.com/cheshanj/agent-move.git`, then in that folder
> `npm ci`, `npm run build` and `node dist/src/cli.js`.

A window opens in your browser. Pick "Move from this computer" on the old one and
"Move to this computer" on the new one, then follow the steps. The app runs only on
your computer (`127.0.0.1`), needs no internet after it starts, and stops a minute
after you close the window. Use `agent-move ui --no-open` to print the link instead.

### From the terminal

On the **old** computer:

```sh
npx github:cheshanj/agent-move export
# -> agent-move-<host>-<date>.agentmove.tgz
```

Copy the file to the **new** computer (USB stick, AirDrop, etc.), then:

```sh
npx github:cheshanj/agent-move import agent-move-myhost-2026-11-28.agentmove.tgz --dry-run   # preview
npx github:cheshanj/agent-move import agent-move-myhost-2026-11-28.agentmove.tgz
```

Then sign in: run `claude` and use `/login`, and run `codex login`.

## What moves

| Tool        | Copied                                                                                             | Left out                                                                                     |
|-------------|----------------------------------------------------------------------------------------------------|----------------------------------------------------------------------------------------------|
| Claude Code | `~/.claude/` (settings, CLAUDE.md, skills, agents, commands, plugins, hooks, project memory and history, todos) and `~/.claude.json` (projects, MCP servers, preferences) | `.credentials.json`, the `oauthAccount`/API key/user id fields of `~/.claude.json`, caches (`statsig`, `cache`, `cached*`), shell snapshots, IDE locks, running-session registry, logs |
| Codex       | `~/.codex/` (`config.toml`, `AGENTS.md`, prompts, `sessions/`, `history.jsonl`, `state_*.sqlite`) | `auth.json`, `auth.json.bak`, `.credentials.json` (MCP OAuth tokens), `.sandbox-secrets/`, `.sandbox*/`, `cache/`, `*-locks/`, `logs_*.sqlite`, `sandbox*.log`, `log/`, temp files |
| Everywhere  |                                                                                                    | `*.key`, `*.pem`, `.env*`, `*.lock`, `node_modules`, `.git` (outside `plugins/`)              |

Linked skills and folders (symlinks, or junctions on Windows, such as skills that point into
`~/.agents/skills`) are followed. The folder they point to is packed too, and the whole folder when
it belongs to agents (such as `~/.agents`) and is 200 MB or less. The links are rebuilt on the new
computer. Links to files that hold secrets are followed only into the vault. Links into
`node_modules` or inside the config folder are ignored, and links outside your home folder are
listed as warnings.

Codex's SQLite databases are copied as a consistent snapshot (Node.js 22.13+), even while Codex runs, and paths stored inside them (`threads.cwd`, `rollout_path`, project roots) are rewritten on import. Earlier `*.agentmove.tgz` bundles inside a config folder are never packed again.

API keys and tokens are blanked by default and listed, so you can re-enter them. That covers MCP server settings in `~/.claude.json`, `settings.json`, `.mcp.json` and Codex `config.toml` (secret-looking `env` values and headers, values after flags such as `--api-key` in `args`, URL passwords and key-like query values, and anything that looks like a token), `env` tokens such as `ANTHROPIC_AUTH_TOKEN` in `settings.json`, and Codex `[model_providers.*]` bearer tokens. `${VAR}` placeholders are kept; if the new computer already has a value for the same server, it is kept. To carry them over, use the vault (below). `--keep-secrets` still exists and keeps them in plain text, which is not recommended.

## Developer setup

Export also takes the setup around the agents, so a new laptop is ready to work (`--no-dev` to skip):

| Item | Files | Private parts (vault only) |
|------|-------|---------------------------|
| Git | `~/.gitconfig`, `~/.gitignore_global`, `~/.config/git/*` | `~/.git-credentials` |
| SSH | `~/.ssh/config`, `known_hosts`, `*.pub` | private keys (`id_*`, anything with a `PRIVATE KEY` block) |
| npm, Yarn, pip, Cargo | `~/.npmrc`, `~/.yarnrc(.yml)`, `~/.pypirc`, `pip.conf`, `~/.cargo/config.toml` | `~/.cargo/credentials.toml`; tokens inside the others |
| VS Code | `settings.json`, `keybindings.json`, `tasks.json`, `mcp.json`, snippets, profiles, and the extension list | keys inside the JSON files |
| Shell | `.bashrc`, `.zshrc`, `.profile`, fish, `.tmux.conf`, `.vimrc`, starship | `export NAME=token` lines |
| PowerShell | profiles in Documents (OneDrive too) or `~/.config/powershell` | `$env:NAME = "token"` lines |

Keys inside these files are blanked in the readable copy and kept whole in the vault. Without a vault,
private keys stay behind, and a copy with blanked keys never replaces a working file on the new
computer. Paths in the files are rewritten, `known_hosts` and `authorized_keys` are merged rather than
replaced, and SSH files get owner-only permissions. Add `--install-extensions` on import (or tick the box
in the app) to install the VS Code extensions with the `code` command; otherwise the command to run is printed.

## The vault

The vault keeps your API keys, tokens and sign-ins in the bundle, encrypted with a password
(scrypt and AES-256-GCM, using only Node's built-in crypto). The readable files in the bundle
keep the blanks, and import puts the original values back when you give the password, so you
don't have to rotate or re-enter anything.

```sh
agent-move export --vault                     # asks for a password (12+ characters)
agent-move export --vault --generate-password # makes a six-word password and shows it once
agent-move import FILE                        # asks for the vault password
```

- By default the vault also carries your Claude and Codex sign-ins (`.credentials.json`,
  `auth.json` and the login fields of `~/.claude.json`). Add `--no-logins` to leave them out.
- `--secret-files` also locks files such as `.npmrc` or `creds.json` (1 MB or less each) that
  are otherwise left out.
- Values from the vault replace values already on the new computer. The old files are backed up first.
- Import without the password and everything else is restored; the keys stay locked and you can
  unlock them later with `agent-move vault import FILE`.
- `agent-move vault export` makes a small keys-only bundle, handy for moving only credentials.
- `AGENT_MOVE_PASSWORD` sets the password for scripts. A wrong password writes nothing.

The app offers the same choice on the export screen ("Lock them in a vault") and asks for the password on import.

Export streams files straight from your folders into the bundle; only small config files and database snapshots are staged in the temp folder, so it doesn't need a second full copy of your data.

Use `--no-history` to leave out conversation history and keep only setup and memory.

`CLAUDE_CONFIG_DIR` and `CODEX_HOME` are respected, or pass `--claude-dir` / `--codex-dir`.

## Snapshots (backups that store only what changed)

Exporting again and again makes a full-size file each time. Snapshots keep everything an
export takes (history, settings, developer setup and, unless `--no-logins`, your sign-ins)
in one encrypted backup folder, and each snapshot after the first stores only what changed.
In the app (`npx github:cheshanj/agent-move`), click **Backups**; the commands below do the same.

```sh
agent-move repo init E:\agent-move-repo   # once; choose a password and write it down
agent-move snapshot                         # the first reads everything, later ones are quick
agent-move snapshots                        # list them
agent-move verify --full                    # prove they can be restored
agent-move restore latest                   # put one back (your current files are backed up first)
agent-move restore latest --path .claude/projects --to ./restored   # copy some files out only
agent-move import --from-repo E:\agent-move-repo                   # set up a new computer from it
agent-move export --from-snapshot latest -o move.tgz                # make a classic bundle
agent-move prune                            # keep 7 daily, 4 weekly, 6 monthly per computer
```

- Files are cut into pieces at content-defined points (about 1 MB), so a long chat that grew
  adds only its new pieces. Pieces are compressed, encrypted with AES-256-GCM and stored in
  packs of about 64 MB. The password unlocks a random master key (scrypt); changing the
  password (**Change the password** in the app, or `agent-move repo passwd`) doesn't rewrite the
  backups. Give the new password to any scheduled task too.
- Nothing in the folder is readable without the password, including file names. **If the
  password is lost, the backups can't be opened by anyone.**
- Files are written once and never changed; a snapshot exists only once its file list is
  written, so a crash or Ctrl+C never damages earlier snapshots. Cleanup is two-phase: unused
  packs are marked and deleted by a later `prune` at least a day after.
- In the app, **Get files** copies single files or folders out of a snapshot, and **Restore** lets
  you check the project folders first. **Save as file** makes a move file from a snapshot.
- If files go missing from the backup folder, `verify` says so, and the next snapshot stores again
  whatever this computer still has.
- A restore uses the same steps as `import`: the running-app check, a backup of what is there
  now (so `undo` works), path rewriting with `--map`, and rollback if anything fails.
- Keep the backup folder on a local or USB drive for now; a cloud-synced folder can copy a
  file while it is half-written.

## Path rewriting

Claude Code and Codex remember absolute project paths (trusted folders, history
folder names, `cwd` in each session). On import:

- The old home folder is always mapped to the new one (`/Users/alice` → `C:\Users\alice`).
- Add `--map OLD=NEW` (repeatable) when code lives somewhere else, e.g.
  `--map /Users/alice/code=D:\src`. The longest matching prefix wins.
- Claude's `~/.claude/projects/<encoded-path>/` folders are renamed to match the new paths.
- Paths inside config (e.g. a hook command `node /Users/alice/.claude/hooks/x.js`) are rewritten.
  In conversation history only whole-path values (`cwd`, `file_path`, …) are rewritten;
  the text of your messages is left as it was.

The import preview lists every project and flags paths that don't exist on the new computer.

### Importing onto a computer that already has chats

Import merges chats instead of replacing them:
- Chats that only exist on this computer are kept, and chats that only exist in the bundle are added.
- When both have the same chat, the copy with the latest message wins.
- Prompt history (`history.jsonl`) and Codex's session index get the lines from both, without duplicates.
- Codex's databases (`state_*.sqlite`, `thread_history_*.sqlite`) are merged row by row. Rows only here are kept, rows only in the bundle are added, and for the same row the newer one (by its `updated_at`) wins. Merging needs Node.js 22.13 or later; on 22.0 to 22.12, this computer's databases are kept.

Settings files (`settings.json`, `config.toml`, `CLAUDE.md`, `AGENTS.md`, skills) are replaced by the bundle's copies, and the old ones go into the undo backup. Pass `--replace`, or tick "Replace the chats on this computer" in the app, to replace chats and history too.

## Safety

- Import refuses to run while Claude Code or Codex is open (they could overwrite or lock files), including the Codex desktop app. If the process list can't be read, it refuses too. Close them first, or pass `--force`.
- Every file in the bundle has a sha256 checksum; a damaged or truncated bundle is rejected before anything is written.
- Import checks free disk space before it unpacks and before it backs up, and refuses to start if Claude Code or Codex is running.
- If an import (or a `vault import`) fails or is cancelled partway (including with Ctrl+C), the backup is moved back into place automatically.
- Export writes to a temporary file and renames it into place only when it is complete, so a cancelled or failed export never removes an earlier bundle of the same name.
- Import never writes through a link or junction that is already on the new computer (that would change files outside the backup): those files are skipped with a warning, and a tool folder that is itself a link is refused.
- JSON files with comments get the same key check as plain JSON. A JSON file that can't be read at all is left out of the readable part (it goes into the vault, if you use one).
- Files that can't be read during export are listed instead of silently dropped, and files whose names Windows can't create are skipped with a warning.
- Existing files are backed up to `~/.agent-move-backups/<timestamp>/` before import
  (`--no-backup` to skip), and `agent-move undo` puts them back. Undo moves the current files into the backup folder rather than deleting them. Files on the new computer that are not in the bundle are left alone.
- The new computer's own login in `~/.claude.json` and `~/.codex/auth.json` is kept, unless the vault carries sign-ins and you unlock it.
- Export warns about secret-looking values it keeps, such as API keys in MCP server `env`
  blocks, so you can decide whether to rotate them.
- **The bundle contains your chat history**, which may include anything you pasted into a
  chat. It is written readable by your account only: owner-only permissions on macOS and Linux, and
  an access list for your account alone on Windows (set with `icacls`). FAT/exFAT USB drives and some
  network shares have no permissions, so anyone with the file can read it there; export warns when
  that happens. Don't share it, and delete it after importing.

## Commands

```
agent-move export  [-o FILE] [--no-claude] [--no-codex] [--no-history] [--no-dev]
                   [--vault [--generate-password] [--no-logins] [--secret-files]]
agent-move inspect FILE
agent-move import  FILE [--map OLD=NEW ...] [--dry-run] [--yes] [--no-backup] [--no-claude] [--no-codex]
                   [--no-dev] [--install-extensions]
agent-move vault export [-o FILE] [--generate-password] [--no-logins] [--secret-files]
agent-move vault import FILE      # unlock only the keys and sign-ins
agent-move undo    [BACKUP_DIR]   # put back what was there before the last import

agent-move repo init DIR | repo passwd
agent-move snapshot  [--repo DIR] [--no-claude] [--no-codex] [--no-dev] [--no-logins]
agent-move snapshots [--repo DIR]
agent-move restore   [ID|latest] [--map OLD=NEW ...] [--dry-run] [--yes] [--no-backup]
agent-move restore   [ID|latest] --path PATH ... [--to DIR]
agent-move import    --from-repo DIR [--snapshot ID] [--map OLD=NEW ...]
agent-move export    --from-snapshot ID|latest [-o FILE]
agent-move prune     [--keep-daily N] [--keep-weekly N] [--keep-monthly N] [--dry-run]
agent-move verify    [--full]
```

Set `AGENT_MOVE_PASSWORD` to give a password without being asked (for scripts and schedules).
`repo passwd` takes the new one from `AGENT_MOVE_NEW_PASSWORD`.

## Use as a library

The engine is importable, so a GUI or script can drive it without the CLI:

```ts
import { resolveLocations, exportBundle, planImport, unpack, importBundle } from 'agent-move';

const loc = resolveLocations();
await exportBundle(loc, { out: 'move.agentmove.tgz', claude: true, codex: true, history: true, log: console.log });
const preview = await importBundle('move.agentmove.tgz', loc, { maps: [], dryRun: true, backup: true, claude: true, codex: true });
console.log(preview.plan.projects);
```

Also available: `detect(loc)` (what's on this computer, file counts and sizes, without packing), an `onProgress({ phase, tool, done, total, path })` option on export and import, and `listBackups` / `restoreBackup` for undo.

## Development

```sh
npm install
npm test        # builds with tsc and runs node:test
node dist/src/cli.js --self-test   # synthetic export/import round trip (CI runs it from the packed tarball)
node dist/src/cli.js --help
```
