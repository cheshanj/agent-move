#!/usr/bin/env node
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline/promises';
import { parseArgs } from 'node:util';
import { exportBundle } from './export.js';
import { importBundle, importVault, planImport, readManifest, type ImportPlan } from './import.js';
import { MIN_PASSWORD_LENGTH, checkPassword, generatePassword } from './vault.js';
import { resolveLocations, type LocationOverrides, type Locations } from './locations.js';
import { parseMapping, type Mapping } from './rewrite.js';
import { VERSION } from './version.js';
import { listBackups, restoreBackup } from './restore.js';
import { findRunningAgents } from './processes.js';
import { AgentsRunningError } from './import.js';
import { selfTest } from './selftest.js';
import { localDate } from './fsutil.js';

const HELP = `agent-move ${VERSION}
Move Claude Code and Codex CLI setup to a new computer. Sign-ins and keys travel only
in a password-protected vault (--vault); otherwise they are left out.

Usage:
  agent-move                Open the agent-move window in your browser
  agent-move ui [--port N] [--no-open]
  agent-move export [-o FILE] [--no-claude] [--no-codex] [--no-history] [--no-dev] [--vault]
  agent-move inspect FILE
  agent-move import FILE [--map OLD=NEW ...] [--dry-run] [--yes] [--no-backup]
                         [--no-claude] [--no-codex] [--no-dev] [--install-extensions]
                         [--replace]
  agent-move undo [BACKUP_DIR]

  agent-move repo init DIR          Create a backup folder (asks for its password)
  agent-move repo passwd            Change the backup folder's password
  agent-move snapshot               Take a snapshot now (only changes are stored)
  agent-move snapshots              List snapshots
  agent-move restore [ID|latest] [--map OLD=NEW ...] [--dry-run] [--yes] [--no-backup]
  agent-move restore [ID|latest] --path PATH ... [--to DIR]
  agent-move import --from-repo DIR [--snapshot ID] [--map OLD=NEW ...]
  agent-move export --from-snapshot ID|latest [-o FILE]
  agent-move prune [--keep-daily N] [--keep-weekly N] [--keep-monthly N] [--dry-run]
  agent-move verify [--full]
  agent-move vault export [-o FILE] [--no-logins] [--secret-files]
  agent-move vault import FILE [--map OLD=NEW ...]

Commands:
  ui        Open the point-and-click app (the default with no command).
  export    Pack ~/.claude, ~/.claude.json and ~/.codex into one .tgz file.
  inspect   Show what a bundle contains.
  import    Unpack a bundle on this computer, rewriting project paths.
  undo      Put back the files from before an import (latest backup by default).
            Current files are moved into the backup folder, not deleted.

  vault     Move only your keys, tokens and sign-ins, locked with a password.

Snapshots (backups that store only what changed):
  A backup folder holds encrypted snapshots of everything an export takes, sign-ins
  included. The first snapshot reads everything; later ones add only what changed.
  restore puts a snapshot back through the same steps as import (your current files
  are backed up first, so "undo" works); with --path it copies only those files or
  folders (home-relative, e.g. .claude/projects) into --to DIR and changes nothing else.
  prune keeps the newest snapshot of each of the last 7 days, 4 weeks and 6 months
  per computer; space is freed by a later prune at least a day after.
  verify checks every snapshot can be restored; --full also reads all the data.
  --repo DIR          Backup folder (remembered after "repo init" or the first use)
  --no-logins         Leave the Claude Code and Codex sign-ins out of the snapshot
  If the password is lost, the backups can't be opened by anyone.

Vault (keys and sign-ins locked with a password):
  --vault             On export: lock keys, tokens and your Claude/Codex sign-ins in an
                      encrypted vault inside the bundle (asks for a password). On import,
                      you're asked for the password; leave it empty to skip the vault.
  --generate-password Make a six-word password for the vault and show it once
  --no-logins         Don't put the Claude Code and Codex sign-ins in the vault
  --secret-files      Also put credential files (.npmrc, .env, creds.json...) in the vault
  Set AGENT_MOVE_PASSWORD to give the password without being asked (for scripts).
  "repo passwd" takes the current one from it and the new one from AGENT_MOVE_NEW_PASSWORD.

Options:
  -o, --out FILE      Bundle path (default: ./agent-move-<host>-<date>.agentmove.tgz)
  --no-history        Leave out conversation/session history (keeps settings, memory, skills)
  --keep-secrets      Keep API keys in MCP server settings (by default they are blanked)
  --no-claude         Skip Claude Code
  --no-codex          Skip Codex
  --no-dev            Skip the developer setup: git config, SSH keys and config, npm/Yarn/pip
                      settings, VS Code settings and extension list, shell and PowerShell
                      profiles (included by default; private keys travel only in the vault)
  --install-extensions On import: install the VS Code extensions with the "code" command
  --replace           On import: replace chats, prompt history and Codex's databases with the
                      bundle's copies. By default they are merged: chats on this computer are
                      kept, the bundle's are added, and for the same chat the newer one wins
  --map OLD=NEW       Rewrite paths under OLD to NEW (repeatable). The old home folder
                      is always mapped to this computer's home folder.
  --dry-run           Show the plan without writing anything
  -y, --yes           Don't ask for confirmation
  --no-backup         Don't back up existing files to ~/.agent-move-backups first
  --force             Import even while Claude Code or Codex is running (not recommended)
  --claude-dir DIR    Claude Code config dir (default: $CLAUDE_CONFIG_DIR or ~/.claude)
  --codex-dir DIR     Codex home (default: $CODEX_HOME or ~/.codex)
  -h, --help          Show help
  -v, --version       Show version

Bundles contain your conversation history and may contain secrets you pasted
into chats. Treat the file like a password and delete it after importing.
`;

/** Where to write a bundle: the given file, or the usual name in the given (or current) folder. */
async function outFile(given: string | undefined, prefix: string, what = `${os.hostname().replace(/[^A-Za-z0-9_-]/g, '')}-${localDate()}`): Promise<string> {
  const name = `${prefix}-${what}.agentmove.tgz`;
  if (!given) return name;
  const out = expandHome(given);
  return (await fsp.stat(out).catch(() => null))?.isDirectory() ? path.join(out, name) : out;
}

/** --map values; the new path may start with "~" or be relative to the current folder. */
const parseMaps = (args: string[] | undefined): Mapping[] =>
  (args ?? []).map(parseMapping).map((m) => ({ from: m.from, to: path.resolve(expandHome(m.to)) }));

function expandHome(p: string): string {
  return p === '~' || p.startsWith('~/') || p.startsWith('~\\') ? path.join(os.homedir(), p.slice(1)) : p;
}

async function main(argv: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      out: { type: 'string', short: 'o' },
      'no-claude': { type: 'boolean', default: false },
      'no-codex': { type: 'boolean', default: false },
      'no-history': { type: 'boolean', default: false },
      'no-backup': { type: 'boolean', default: false },
      'no-open': { type: 'boolean', default: false },
      port: { type: 'string' },
      'keep-secrets': { type: 'boolean', default: false },
      vault: { type: 'boolean', default: false },
      'no-dev': { type: 'boolean', default: false },
      'install-extensions': { type: 'boolean', default: false },
      replace: { type: 'boolean', default: false },
      'generate-password': { type: 'boolean', default: false },
      'no-logins': { type: 'boolean', default: false },
      repo: { type: 'string' },
      'from-repo': { type: 'string' },
      'from-snapshot': { type: 'string' },
      snapshot: { type: 'string' },
      path: { type: 'string', multiple: true, default: [] },
      to: { type: 'string' },
      full: { type: 'boolean', default: false },
      'keep-daily': { type: 'string' },
      'keep-weekly': { type: 'string' },
      'keep-monthly': { type: 'string' },
      'secret-files': { type: 'boolean', default: false },
      map: { type: 'string', multiple: true, default: [] },
      'dry-run': { type: 'boolean', default: false },
      yes: { type: 'boolean', short: 'y', default: false },
      force: { type: 'boolean', default: false },
      'self-test': { type: 'boolean', default: false },
      'claude-dir': { type: 'string' },
      'codex-dir': { type: 'string' },
      home: { type: 'string' }, // for testing
      help: { type: 'boolean', short: 'h', default: false },
      version: { type: 'boolean', short: 'v', default: false },
    },
  });

  if (values['self-test']) {
    await selfTest();
    console.log('agent-move self-test OK');
    return 0;
  }
  if (values.version) {
    console.log(VERSION);
    return 0;
  }
  const [cmd, sub, subFile] = positionals;
  // PowerShell passes "~" on as it is.
  let file = sub && expandHome(sub);
  if (values.help) {
    console.log(HELP);
    return 0;
  }

  const overrides: LocationOverrides = {
    ...(values.home ? { home: path.resolve(expandHome(values.home)) } : {}),
    ...(values['claude-dir'] ? { claudeDir: path.resolve(expandHome(values['claude-dir'])) } : {}),
    ...(values['codex-dir'] ? { codexDir: path.resolve(expandHome(values['codex-dir'])) } : {}),
  };
  const loc = resolveLocations(overrides);
  const log = (m: string) => console.error(m);

  const snap = await snapshotCommand(cmd, positionals.slice(1), values, loc);
  if (snap !== null) return snap;

  switch (cmd ?? 'ui') {
    case 'ui': {
      const { startUi } = await import('./ui/server.js');
      const port = values.port ? Number(values.port) : undefined;
      if (port !== undefined && !(Number.isInteger(port) && port >= 0 && port < 65536)) throw new Error(`Invalid --port "${values.port}".`);
      const ui = await startUi({ loc, port, open: !values['no-open'], log: (m) => console.error(m) });
      console.log(`agent-move is open in your browser.\nIf it didn't open, go to: ${ui.url}\n\nPress Ctrl+C to stop. It also stops on its own a minute after you close the window.`);
      // Closing cancels a running export/import and waits for its cleanup or rollback.
      // A second Ctrl+C quits at once.
      const stop = () => {
        console.error('Stopping... (a running import is rolled back first; press Ctrl+C again to quit at once)');
        process.once('SIGINT', () => process.exit(130));
        void ui.close();
      };
      process.once('SIGINT', stop);
      process.once('SIGTERM', stop);
      await ui.done;
      return 0;
    }
    case 'export': {
      const out =
        await outFile(values.out, 'agent-move');
      const vault = values.vault || values['generate-password'] ? await newVaultPassword(values['generate-password']) : null;
      const res = await exportBundle(loc, {
        out,
        claude: !values['no-claude'],
        codex: !values['no-codex'],
        history: !values['no-history'],
        keepSecrets: values['keep-secrets'],
        dev: !values['no-dev'],
        ...(vault ? { vault: { password: vault, logins: !values['no-logins'], secretFiles: values['secret-files'] } } : {}),
        log,
        signal: cancelOnCtrlC(),
      });
      const m = res.manifest;
      console.log(`\nWrote ${res.out}`);
      if (m.claude) console.log(`  Claude Code: ${m.claude.fileCount} files, ${m.claude.projects.length} projects`);
      if (m.codex) console.log(`  Codex:       ${m.codex.fileCount} files, ${m.codex.projects.length} trusted projects`);
      console.log(`  History:     ${m.includesHistory ? 'included' : 'left out'}`);
      if (m.dev) {
        for (const i of m.dev.items) {
          const n = i.files.length + i.vaulted.length;
          const ext = i.id === 'vscode' && m.dev.vscodeExtensions?.length ? `, ${m.dev.vscodeExtensions.length} extensions` : '';
          console.log(`  Dev setup:   ${i.label}: ${n} file(s)${i.vaulted.length ? ` (${i.vaulted.length} in the vault)` : ''}${ext}`);
        }
      }
      console.log(`  Left out:    login tokens, caches and per-machine state (${res.skipped.length} items)`);
      for (const w of m.warnings) console.log(`  Warning:     ${w}`);
      for (const e of m.errors ?? []) console.log(`  Not read:    ${e.path} (${e.message})`);
      if (m.vault) {
        console.log(`  Vault:       ${m.vault.files.length} file(s) with keys${m.vault.logins ? ' and sign-ins' : ''}, locked with your password`);
      } else if (m.strippedSecrets?.length) {
        console.log(`  Secrets:     ${m.strippedSecrets.length} API key(s) or token(s) were left out. Re-enter them on the new computer:`);
        for (const p of m.strippedSecrets) console.log(`                 ${p}`);
      }
      console.log('\nCopy this file to the new computer and run: npx github:cheshanj/agent-move#prod import <file>');
      console.log(
        m.includesHistory
          ? 'It contains your chat history. Keep it private and delete it when done.'
          : 'It contains your settings, memory and project list. Keep it private and delete it when done.',
      );
      return 0;
    }
    case 'inspect': {
      if (!file) throw new Error('Usage: agent-move inspect FILE');
      const manifest = await readManifest(file);
      const plan = await planImport(manifest, loc, { maps: [], claude: true, codex: true });
      printPlan(plan, false);
      return 0;
    }
    case 'import': {
      if (!file) throw new Error('Usage: agent-move import FILE [--map OLD=NEW]');
      const maps: Mapping[] = parseMaps(values.map);
      const opts = {
        maps,
        claude: !values['no-claude'],
        codex: !values['no-codex'],
        dev: !values['no-dev'],
        installExtensions: values['install-extensions'],
        replace: !!values.replace,
        backup: !values['no-backup'],
        allowRunning: values.force,
        log,
      };
      const preview = await importBundle(file, loc, { ...opts, dryRun: true });
      printPlan(preview.plan, true);
      if (values['dry-run']) {
        console.log('\nDry run: nothing was written.');
        return 0;
      }
      if (!values.yes) {
        if (!process.stdin.isTTY) throw new Error('Refusing to import without confirmation. Re-run with --yes.');
        const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
        const answer = (await rl.question('\nImport now? Settings with the same names are replaced; chats are merged (use --replace to replace them too). [y/N] ')).trim();
        rl.close();
        if (!/^y(es)?$/i.test(answer)) {
          console.log('Cancelled.');
          return 1;
        }
      }
      const vaultPassword = preview.plan.manifest.vault ? await askVaultPassword(preview.plan.manifest.vault.logins) : undefined;
      let res;
      try {
        res = await importBundle(file, loc, { ...opts, dryRun: false, signal: cancelOnCtrlC(), ...(vaultPassword ? { vaultPassword } : {}) });
      } catch (e) {
        if (e instanceof AgentsRunningError) {
          for (const r of e.running) console.error(`  running: ${r.command} (pid ${r.pid})`);
          throw new Error(`${e.message} (Or re-run with --force.)`);
        }
        throw e;
      }
      console.log(`\nDone. Wrote ${res.filesWritten} files.`);
      if (res.extensionsInstalled?.length) console.log(`Installed ${res.extensionsInstalled.length} VS Code extension(s).`);
      for (const w of res.warnings) console.log(`Warning: ${w}`);
      if (res.backupDir && res.backedUp.length) console.log(`Previous files were backed up to ${res.backupDir}`);
      if (res.fromVault.length) console.log(`Restored ${res.fromVault.length} file(s) with keys${res.plan.manifest.vault?.logins ? ' and sign-ins' : ''} from the vault.`);
      else if (res.plan.manifest.strippedSecrets?.length && !res.plan.manifest.vault)
        console.log(`Re-enter ${res.plan.manifest.strippedSecrets.length} API key(s) or token(s) that were left out of the bundle (see the export summary).`);
      const older = (await listBackups(loc)).filter((b) => b.dir !== res.backupDir);
      if (older.length)
        console.log(`Note: ${older.length} older backup(s) are in ${path.join(loc.home, '.agent-move-backups')}. Delete the ones you no longer need to free space.`);
      if (!(res.fromVault.length && res.plan.manifest.vault?.logins)) {
        console.log('\nNext: sign in again on this computer.');
        if (res.plan.targets.claudeDir || res.plan.targets.claudeJson) console.log('  Claude Code: run `claude` and use /login');
        if (res.plan.targets.codexDir) console.log('  Codex:       run `codex login`');
      }
      return 0;
    }
    case 'vault': {
      if (sub === 'export') {
        const out = await outFile(values.out, 'agent-move-keys');
        const password = await newVaultPassword(values['generate-password']);
        const res = await exportBundle(loc, {
          out,
          claude: !values['no-claude'],
          codex: !values['no-codex'],
          history: false,
          dev: !values['no-dev'],
          vault: { password, logins: !values['no-logins'], secretFiles: values['secret-files'] },
          vaultOnly: true,
          log,
          signal: cancelOnCtrlC(),
        });
        console.log(`\nWrote ${res.out}: ${res.manifest.vault?.files.length ?? 0} file(s) with keys${res.manifest.vault?.logins ? ' and sign-ins' : ''}, locked with your password.`);
        console.log('On the other computer run: npx github:cheshanj/agent-move#prod vault import <file>');
        return 0;
      }
      if (sub === 'import') {
        if (!subFile) throw new Error('Usage: agent-move vault import FILE');
        file = expandHome(subFile);
        const maps: Mapping[] = parseMaps(values.map);
        const password = await askVaultPassword(true, true);
        if (!password) throw new Error('A password is needed to open the vault.');
        if (!values.force) {
          const running = await findRunningAgents({ strict: true });
          if (running.length) throw new Error('Close Claude Code and Codex first, so they don\'t overwrite the restored keys. (Or re-run with --force.)');
        }
        const r = await importVault(file, loc, { password, maps, log });
        console.log(`\nRestored ${r.written.length} file(s) from the vault.`);
        for (const w of r.warnings) console.log(`Warning: ${w}`);
        if (r.backedUp.length) console.log(`The files they replaced are copied in ${r.backupDir}; "agent-move undo" puts them back.`);
        return 0;
      }
      throw new Error('Usage: agent-move vault export | vault import FILE');
    }
    case 'undo': {
      const dir = file ? path.resolve(expandHome(file)) : (await listBackups(loc))[0]?.dir;
      if (!dir) throw new Error('No backups found in ~/.agent-move-backups.');
      if (!values.yes) {
        if (!process.stdin.isTTY) throw new Error('Refusing to undo without confirmation. Re-run with --yes.');
        const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
        const answer = (await rl.question(`Restore the backup in ${dir}? [y/N] `)).trim();
        rl.close();
        if (!/^y(es)?$/i.test(answer)) {
          console.log('Cancelled.');
          return 1;
        }
      }
      if (!values.force) {
        const running = await findRunningAgents({ strict: true });
        if (running.length) {
          for (const r of running) console.error(`  running: ${r.command} (pid ${r.pid})`);
          throw new Error('Close Claude Code and Codex before undoing, so none of their files are in use. (Or re-run with --force.)');
        }
      }
      const res = await restoreBackup(dir);
      console.log(`Restored: ${res.restored.join(', ')}`);
      console.log(`The files that were there are kept in ${res.setAsideDir}`);
      if (res.leftInUse.length) console.log(`Left as they were because they're in use: ${res.leftInUse.slice(0, 5).join(', ')}${res.leftInUse.length > 5 ? ` and ${res.leftInUse.length - 5} more` : ''}`);
      return 0;
    }
    default:
      console.error(`Unknown command "${cmd}".\n`);
      console.log(HELP);
      return 1;
  }
}

type Values = Record<string, string | boolean | string[] | undefined>;

/** Snapshot commands; null when `cmd` isn't one. */
async function snapshotCommand(cmd: string | undefined, args: string[], values: Values, loc: Locations): Promise<number | null> {
  const s = await import('./snapshot/snapshot.js');
  const r = await import('./snapshot/repo.js');
  const str = (k: string) => (typeof values[k] === 'string' ? (values[k] as string) : undefined);
  const repoDir = async (given?: string): Promise<string> => {
    const dir = given ?? str('repo') ?? (await s.rememberedRepo(loc.home));
    if (!dir) throw new Error('Which backup folder? Give --repo DIR, or create one with "agent-move repo init DIR".');
    return path.resolve(expandHome(dir));
  };
  const password = async () => {
    const env = process.env.AGENT_MOVE_PASSWORD;
    if (env) return env;
    const pw = await askHidden('Backup folder password: ');
    if (!pw) throw new Error('The password is needed to open the backup folder.');
    return pw;
  };
  const mb = (n: number) => `${(n / 1024 / 1024).toFixed(1)} MB`;
  const maps = () => parseMaps(values.map as string[]);

  if (cmd === 'repo') {
    if (args[0] === 'init') {
      if (!args[1]) throw new Error('Usage: agent-move repo init DIR');
      const dir = path.resolve(expandHome(args[1]));
      console.log('Choose a password for the backup folder. Without it the backups can\'t be opened by anyone, so write it down.');
      const pw = await newVaultPassword(!!values['generate-password']);
      await r.initRepo(dir, pw);
      await s.rememberRepo(loc.home, dir);
      console.log(`Created a backup folder in ${dir}. Take the first snapshot with "agent-move snapshot".`);
      return 0;
    }
    if (args[0] === 'passwd') {
      const dir = await repoDir();
      const old = await password();
      // AGENT_MOVE_PASSWORD is the current one here, so it can't be the new one as well.
      console.log('New password:');
      const pw = await newVaultPassword(!!values['generate-password'], 'AGENT_MOVE_NEW_PASSWORD');
      await r.changeRepoPassword(dir, old, pw);
      console.log('Password changed. The backups themselves were not rewritten.');
      return 0;
    }
    throw new Error('Usage: agent-move repo init DIR | repo passwd');
  }
  if (cmd === 'snapshot') {
    const dir = await repoDir();
    const started = Date.now();
    const res = await s.takeSnapshot(dir, loc, {
      password: await password(),
      claude: !values['no-claude'],
      codex: !values['no-codex'],
      dev: !values['no-dev'],
      logins: !values['no-logins'],
      log: (m) => console.error(m),
      signal: cancelOnCtrlC(),
    });
    await s.rememberRepo(loc.home, dir);
    const st = res.stats;
    console.log(`\nSnapshot ${res.id}: ${st.files} files, ${mb(st.bytes)}; ${st.unchangedFiles} unchanged; added ${mb(st.newBytes)} in ${Math.round((Date.now() - started) / 1000)}s.`);
    for (const w of res.warnings) console.log(`Warning: ${w}`);
    return 0;
  }
  if (cmd === 'snapshots') {
    const repo = await r.openRepo(await repoDir(), await password());
    const list = await s.listSnapshots(repo);
    if (!list.length) console.log('No snapshots yet.');
    for (const x of list) console.log(`${x.id}  ${new Date(x.createdAt).toLocaleString()}  ${x.host}  ${x.stats.files} files, ${mb(x.stats.bytes)} (added ${mb(x.stats.newBytes)})`);
    return 0;
  }
  if (cmd === 'restore' || (cmd === 'import' && str('from-repo'))) {
    const dir = await repoDir(str('from-repo'));
    const ref = cmd === 'restore' ? args[0] : str('snapshot');
    const pw = await password();
    const paths = (values.path as string[]) ?? [];
    if (paths.length) {
      const to = path.resolve(expandHome(str('to') ?? `agent-move-restore-${localDate()}`));
      const res = await s.restorePaths(dir, ref, paths, to, { password: pw, signal: cancelOnCtrlC() });
      console.log(`Copied ${res.written.length} file(s) from snapshot ${res.snapshot} into ${to}. Your current files were not changed.`);
      return 0;
    }
    const base = {
      maps: maps(),
      backup: !values['no-backup'],
      allowRunning: !!values.force,
      claude: !values['no-claude'],
      codex: !values['no-codex'],
      dev: !values['no-dev'],
      installExtensions: !!values['install-extensions'],
      replace: !!values.replace,
      log: (m: string) => console.error(m),
      password: pw,
    };
    const preview = await s.restoreSnapshot(dir, ref, loc, { ...base, dryRun: true });
    console.log(`Snapshot ${preview.snapshot.id} from ${preview.snapshot.host}, ${new Date(preview.snapshot.createdAt).toLocaleString()}\n`);
    printPlan(preview.plan, true);
    if (values['dry-run']) return 0;
    if (!values.yes) {
      if (!process.stdin.isTTY) throw new Error('Refusing to restore without confirmation. Re-run with --yes.');
      const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
      const answer = (await rl.question(`\nReplace your current files with this snapshot?${base.backup ? ' (they are backed up first)' : ''} [y/N] `)).trim();
      rl.close();
      if (!/^y(es)?$/i.test(answer)) {
        console.log('Cancelled.');
        return 1;
      }
    }
    let res;
    try {
      res = await s.restoreSnapshot(dir, ref, loc, { ...base, dryRun: false, signal: cancelOnCtrlC() });
    } catch (e) {
      if (e instanceof AgentsRunningError) {
        for (const a of e.running) console.error(`  running: ${a.command} (pid ${a.pid})`);
      }
      throw e;
    }
    console.log(`\nRestored ${res.filesWritten} file(s) from snapshot ${res.snapshot.id}.`);
    for (const w of res.warnings) console.log(`Warning: ${w}`);
    if (res.backupDir) console.log(`Your earlier files are in ${res.backupDir}; "agent-move undo" puts them back.`);
    return 0;
  }
  if (cmd === 'export' && str('from-snapshot')) {
    const out = path.resolve(await outFile(str('out'), 'agent-move', str('from-snapshot')));
    const res = await s.exportFromSnapshot(await repoDir(), str('from-snapshot'), out, { password: await password(), signal: cancelOnCtrlC() });
    console.log(`Wrote ${res.out} from snapshot ${res.snapshot}. Its vault password is the backup folder's password.`);
    return 0;
  }
  if (cmd === 'prune') {
    const n = (k: string, d: number) => {
      const v = str(k);
      if (v === undefined) return d;
      const x = Number(v);
      if (!Number.isInteger(x) || x < 0) throw new Error(`--${k} needs a whole number.`);
      return x;
    };
    const keep = { daily: n('keep-daily', s.DEFAULT_KEEP.daily), weekly: n('keep-weekly', s.DEFAULT_KEEP.weekly), monthly: n('keep-monthly', s.DEFAULT_KEEP.monthly) };
    const res = await s.prune(await repoDir(), { password: await password(), keep, dryRun: !!values['dry-run'], log: (m) => console.error(m), signal: cancelOnCtrlC() });
    if (values['dry-run']) {
      console.log(`Would remove ${res.forgotten.length} snapshot(s) and keep ${res.kept.length}.`);
      for (const id of res.forgotten) console.log(`  remove ${id}`);
      return 0;
    }
    console.log(`Removed ${res.forgotten.length} snapshot(s), kept ${res.kept.length}. Freed ${mb(res.bytesFreed)}; ${res.packsMarked} pack(s) will be freed by a cleanup a day or more from now.`);
    return 0;
  }
  if (cmd === 'verify') {
    const res = await s.verify(await repoDir(), { password: await password(), full: !!values.full, signal: cancelOnCtrlC() });
    console.log(`Checked ${res.snapshots} snapshot(s), ${res.piecesChecked} piece(s)${values.full ? ', reading all data' : ''}.`);
    if (res.ok) {
      console.log('All snapshots can be restored.');
      return 0;
    }
    for (const id of res.unreadableSnapshots) console.log(`Snapshot ${id}: its file list can't be read.`);
    if (res.unreadableIndexes.length) console.log(`${res.unreadableIndexes.length} index file(s) can't be read.`);
    if (res.missingPacks.length) console.log(`${res.missingPacks.length} pack file(s) are missing.`);
    for (const p of res.problems) {
      console.log(`Snapshot ${p.snapshot}: ${p.files.length} file(s) can't be restored, e.g. ${p.files.slice(0, 3).join(', ')}`);
    }
    return 2;
  }
  return null;
}

function printPlan(plan: ImportPlan, forImport: boolean): void {
  const m = plan.manifest;
  console.log(`Bundle from ${m.source.platform} (${m.source.home}), created ${m.createdAt}`);
  if (m.claude) console.log(`  Claude Code: ${m.claude.fileCount} files${m.claude.hasClaudeJson ? ' + .claude.json' : ''}`);
  if (m.codex) console.log(`  Codex:       ${m.codex.fileCount} files`);
  console.log(`  History:     ${m.includesHistory ? 'included' : 'not included'}`);
  for (const i of m.dev?.items ?? []) console.log(`  Dev setup:   ${i.label} (${i.files.length + i.vaulted.length} file(s))`);
  if (m.dev?.vscodeExtensions?.length) console.log(`  Dev setup:   ${m.dev.vscodeExtensions.length} VS Code extension(s)`);
  for (const w of m.warnings) console.log(`  Warning:     ${w}`);
  if (forImport) {
    console.log('\nWill write to:');
    const t = plan.targets;
    for (const p of [t.claudeDir, t.claudeJson, t.codexDir, ...(t.home ?? [])]) if (p) console.log(`  ${p}`);
    for (const d of t.dev ?? []) console.log(`  ${d.dest}`);
  }
  if (plan.projects.length) {
    console.log('\nProject paths:');
    for (const p of plan.projects) {
      const arrow = p.from === p.to ? '(unchanged)' : `-> ${p.to}`;
      const missing = p.existsOnThisMachine ? '' : '   [not found on this computer]';
      console.log(`  [${p.tool}] ${p.from} ${arrow}${missing}`);
    }
    if (plan.projects.some((p) => !p.existsOnThisMachine)) {
      console.log('\n  Tip: if your code lives somewhere else here, add --map OLD=NEW, e.g.');
      console.log('       --map /Users/me/code=D:\\code');
    }
  }
  if (plan.invalidNames.length) {
    console.log(`\n  ${plan.invalidNames.length} file(s) can't be created on this computer and will be skipped:`);
    for (const n of plan.invalidNames) console.log(`    ${n.path}: ${n.problem}`);
  }
  if (plan.unknownClaudeProjects.length) {
    console.log(`\n  ${plan.unknownClaudeProjects.length} Claude history folder(s) have no known path and keep their names:`);
    for (const d of plan.unknownClaudeProjects) console.log(`    ${d}`);
  }
}

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (err: unknown) => {
    console.error(`agent-move: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  },
);

/**
 * Ctrl+C stops the export or import cleanly: the partial bundle or unpacked files are
 * removed and, once writing has started, the backup is put back. A second Ctrl+C quits.
 */
function cancelOnCtrlC(): AbortSignal {
  const ac = new AbortController();
  const onSignal = () => {
    if (ac.signal.aborted) process.exit(130);
    console.error('\nStopping... (press Ctrl+C again to quit immediately)');
    ac.abort(new Error('Cancelled.'));
  };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);
  ac.signal.addEventListener('abort', () => process.once('SIGINT', onSignal));
  return ac.signal;
}

/** Read a line without echoing it (for passwords). */
async function askHidden(question: string, envName = 'AGENT_MOVE_PASSWORD'): Promise<string> {
  if (!process.stdin.isTTY) throw new Error(`No terminal to ask for the password. Set ${envName} instead.`);
  return new Promise((resolve) => {
    process.stdout.write(question);
    const stdin = process.stdin;
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');
    let buf = '';
    const onData = (ch: string) => {
      for (const c of ch) {
        if (c === '\r' || c === '\n') {
          stdin.setRawMode(false);
          stdin.pause();
          stdin.off('data', onData);
          process.stdout.write('\n');
          return resolve(buf);
        }
        if (c === '\u0003') process.exit(130);
        if (c === '\u007f' || c === '\b') buf = buf.slice(0, -1);
        else buf += c;
      }
    };
    stdin.on('data', onData);
  });
}

/** A new password: generated, from the environment variable, or typed twice. */
async function newVaultPassword(generate: boolean, envName = 'AGENT_MOVE_PASSWORD'): Promise<string> {
  if (generate) {
    const pw = generatePassword();
    console.log(`\nPassword: ${pw}\nWrite it down now. It is shown only once and can't be recovered.\n`);
    return pw;
  }
  const env = process.env[envName];
  if (env) {
    checkPassword(env);
    return env;
  }
  for (;;) {
    const a = await askHidden(`Password (at least ${MIN_PASSWORD_LENGTH} characters): `, envName);
    try {
      checkPassword(a);
    } catch (e) {
      console.error((e as Error).message);
      continue;
    }
    if ((await askHidden('Type it again: ', envName)) === a) return a;
    console.error("The passwords don't match. Try again.");
  }
}

/** The password for an existing vault; empty means skip it. */
async function askVaultPassword(logins: boolean, required = false): Promise<string | undefined> {
  const env = process.env.AGENT_MOVE_PASSWORD;
  if (env) return env;
  if (!process.stdin.isTTY) return undefined;
  const what = logins ? 'keys and sign-ins' : 'keys';
  const pw = await askHidden(`This bundle has your ${what} locked in a vault. Password${required ? '' : ' (Enter to skip)'}: `);
  return pw || undefined;
}
