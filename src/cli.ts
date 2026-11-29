#!/usr/bin/env node
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline/promises';
import { parseArgs } from 'node:util';
import { exportBundle } from './export.js';
import { importBundle, planImport, readManifest, type ImportPlan } from './import.js';
import { resolveLocations, type LocationOverrides } from './locations.js';
import { parseMapping, type Mapping } from './rewrite.js';
import { VERSION } from './version.js';
import { listBackups, restoreBackup } from './restore.js';
import { findRunningAgents } from './processes.js';
import { AgentsRunningError } from './import.js';
import { selfTest } from './selftest.js';

const HELP = `agent-move ${VERSION}
Move Claude Code and Codex CLI setup to a new computer. Login tokens are never included.

Usage:
  agent-move                Open the agent-move window in your browser
  agent-move ui [--port N] [--no-open]
  agent-move export [-o FILE] [--no-claude] [--no-codex] [--no-history] [--keep-secrets]
  agent-move inspect FILE
  agent-move import FILE [--map OLD=NEW ...] [--dry-run] [--yes] [--no-backup]
                         [--no-claude] [--no-codex]
  agent-move undo [BACKUP_DIR]

Commands:
  ui        Open the point-and-click app (the default with no command).
  export    Pack ~/.claude, ~/.claude.json and ~/.codex into one .tgz file.
  inspect   Show what a bundle contains.
  import    Unpack a bundle on this computer, rewriting project paths.
  undo      Put back the files from before an import (latest backup by default).
            Current files are moved into the backup folder, not deleted.

Options:
  -o, --out FILE      Bundle path (default: ./agent-move-<host>-<date>.agentmove.tgz)
  --no-history        Leave out conversation/session history (keeps settings, memory, skills)
  --keep-secrets      Keep API keys in MCP server settings (by default they are blanked)
  --no-claude         Skip Claude Code
  --no-codex          Skip Codex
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
  const [cmd, file] = positionals;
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
        values.out ??
        `agent-move-${os.hostname().replace(/[^A-Za-z0-9_-]/g, '')}-${new Date().toISOString().slice(0, 10)}.agentmove.tgz`;
      const res = await exportBundle(loc, {
        out: expandHome(out),
        claude: !values['no-claude'],
        codex: !values['no-codex'],
        history: !values['no-history'],
        keepSecrets: values['keep-secrets'],
        log,
        signal: cancelOnCtrlC(),
      });
      const m = res.manifest;
      console.log(`\nWrote ${res.out}`);
      if (m.claude) console.log(`  Claude Code: ${m.claude.fileCount} files, ${m.claude.projects.length} projects`);
      if (m.codex) console.log(`  Codex:       ${m.codex.fileCount} files, ${m.codex.projects.length} trusted projects`);
      console.log(`  History:     ${m.includesHistory ? 'included' : 'left out'}`);
      console.log(`  Left out:    login tokens, caches and per-machine state (${res.skipped.length} items)`);
      for (const w of m.warnings) console.log(`  Warning:     ${w}`);
      for (const e of m.errors ?? []) console.log(`  Not read:    ${e.path} (${e.message})`);
      if (m.strippedSecrets?.length) {
        console.log(`  Secrets:     ${m.strippedSecrets.length} API key(s) or token(s) were left out. Re-enter them on the new computer:`);
        for (const p of m.strippedSecrets) console.log(`                 ${p}`);
      }
      console.log('\nCopy this file to the new computer and run: npx agent-move import <file>');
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
      const maps: Mapping[] = (values.map ?? []).map(parseMapping).map((m) => ({ from: m.from, to: path.resolve(expandHome(m.to)) }));
      const opts = { maps, claude: !values['no-claude'], codex: !values['no-codex'], backup: !values['no-backup'], allowRunning: values.force, log };
      const preview = await importBundle(file, loc, { ...opts, dryRun: true });
      printPlan(preview.plan, true);
      if (values['dry-run']) {
        console.log('\nDry run: nothing was written.');
        return 0;
      }
      if (!values.yes) {
        if (!process.stdin.isTTY) throw new Error('Refusing to import without confirmation. Re-run with --yes.');
        const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
        const answer = (await rl.question('\nImport now? Existing files with the same names are replaced. [y/N] ')).trim();
        rl.close();
        if (!/^y(es)?$/i.test(answer)) {
          console.log('Cancelled.');
          return 1;
        }
      }
      let res;
      try {
        res = await importBundle(file, loc, { ...opts, dryRun: false, signal: cancelOnCtrlC() });
      } catch (e) {
        if (e instanceof AgentsRunningError) {
          for (const r of e.running) console.error(`  running: ${r.command} (pid ${r.pid})`);
          throw new Error(`${e.message} (Or re-run with --force.)`);
        }
        throw e;
      }
      console.log(`\nDone. Wrote ${res.filesWritten} files.`);
      for (const w of res.warnings) console.log(`Warning: ${w}`);
      if (res.backupDir && res.backedUp.length) console.log(`Previous files were backed up to ${res.backupDir}`);
      if (res.plan.manifest.strippedSecrets?.length)
        console.log(`Re-enter ${res.plan.manifest.strippedSecrets.length} API key(s) or token(s) that were left out of the bundle (see the export summary).`);
      const older = (await listBackups(loc)).filter((b) => b.dir !== res.backupDir);
      if (older.length)
        console.log(`Note: ${older.length} older backup(s) are in ${path.join(loc.home, '.agent-move-backups')}. Delete the ones you no longer need to free space.`);
      console.log('\nNext: sign in again on this computer.');
      if (res.plan.targets.claudeDir || res.plan.targets.claudeJson) console.log('  Claude Code: run `claude` and use /login');
      if (res.plan.targets.codexDir) console.log('  Codex:       run `codex login`');
      return 0;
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
        const running = await findRunningAgents();
        if (running.length) {
          for (const r of running) console.error(`  running: ${r.command} (pid ${r.pid})`);
          throw new Error('Close Claude Code and Codex before undoing, so none of their files are in use. (Or re-run with --force.)');
        }
      }
      const res = await restoreBackup(dir);
      console.log(`Restored: ${res.restored.join(', ')}`);
      console.log(`The files that were there are kept in ${res.setAsideDir}`);
      return 0;
    }
    default:
      console.error(`Unknown command "${cmd}".\n`);
      console.log(HELP);
      return 1;
  }
}

function printPlan(plan: ImportPlan, forImport: boolean): void {
  const m = plan.manifest;
  console.log(`Bundle from ${m.source.platform} (${m.source.home}), created ${m.createdAt}`);
  if (m.claude) console.log(`  Claude Code: ${m.claude.fileCount} files${m.claude.hasClaudeJson ? ' + .claude.json' : ''}`);
  if (m.codex) console.log(`  Codex:       ${m.codex.fileCount} files`);
  console.log(`  History:     ${m.includesHistory ? 'included' : 'not included'}`);
  for (const w of m.warnings) console.log(`  Warning:     ${w}`);
  if (forImport) {
    console.log('\nWill write to:');
    for (const t of Object.values(plan.targets)) console.log(`  ${t}`);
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
