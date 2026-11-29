# agent-move

Move your **Claude Code** and **OpenAI Codex CLI** setup to a new computer: settings,
`CLAUDE.md` / `AGENTS.md`, memory, skills, agents, plugins, MCP servers and
conversation history. Project paths are rewritten for the new machine, and
**login tokens are never copied** — you just sign in again.

Works on macOS, Linux and Windows (Node.js 18.17+), including moves between them.

## Quick start

The easiest way is the app. Run this on both computers, starting with the old one:

```sh
npx github:cheshanj/agent-move
```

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
| Everywhere  |                                                                                                    | `*.key`, `*.pem`, `.env*`, `*.lock`, `node_modules`, `.git` (outside `plugins/`), symlinks   |

Codex's SQLite databases are copied as a consistent snapshot (Node.js 22.5+), even while Codex runs, and paths stored inside them (`threads.cwd`, `rollout_path`, project roots) are rewritten on import. Earlier `*.agentmove.tgz` bundles inside a config folder are never packed again.

API keys and tokens are blanked by default and listed, so you can re-enter them. That covers MCP server settings in `~/.claude.json`, `settings.json`, `.mcp.json` and Codex `config.toml` (secret-looking `env` values and headers, values after flags such as `--api-key` in `args`, URL passwords and key-like query values, and anything that looks like a token), `env` tokens such as `ANTHROPIC_AUTH_TOKEN` in `settings.json`, and Codex `[model_providers.*]` bearer tokens. `${VAR}` placeholders are kept; if the new computer already has a value for the same server, it is kept. Use `--keep-secrets` to carry them over.

Export streams files straight from your folders into the bundle; only small config files and database snapshots are staged in the temp folder, so it doesn't need a second full copy of your data.

Use `--no-history` to leave out conversation history and keep only setup and memory.

`CLAUDE_CONFIG_DIR` and `CODEX_HOME` are respected, or pass `--claude-dir` / `--codex-dir`.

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

## Safety

- Import refuses to run while Claude Code or Codex is open (they could overwrite or lock files). Close them first, or pass `--force`.
- Every file in the bundle has a sha256 checksum; a damaged or truncated bundle is rejected before anything is written.
- Import checks free disk space before it unpacks and before it backs up, and refuses to start if Claude Code or Codex is running.
- If an import fails or is cancelled partway (including with Ctrl+C), the backup is moved back into place automatically. Ctrl+C during export removes the partial bundle.
- Files that can't be read during export are listed instead of silently dropped, and files whose names Windows can't create are skipped with a warning.
- Existing files are backed up to `~/.agent-move-backups/<timestamp>/` before import
  (`--no-backup` to skip), and `agent-move undo` puts them back. Undo moves the current files into the backup folder rather than deleting them. Files on the new computer that are not in the bundle are left alone.
- The new computer's own login in `~/.claude.json` and `~/.codex/auth.json` is kept.
- Export warns about secret-looking values it keeps, such as API keys in MCP server `env`
  blocks, so you can decide whether to rotate them.
- **The bundle contains your chat history**, which may include anything you pasted into a
  chat. It is written with owner-only permissions. Don't share it, and delete it after importing.

## Commands

```
agent-move export  [-o FILE] [--no-claude] [--no-codex] [--no-history]
agent-move inspect FILE
agent-move import  FILE [--map OLD=NEW ...] [--dry-run] [--yes] [--no-backup] [--no-claude] [--no-codex]
agent-move undo    [BACKUP_DIR]   # put back what was there before the last import
```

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
