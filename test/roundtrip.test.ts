import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { exportBundle } from '../src/export.js';
import { importBundle } from '../src/import.js';
import { resolveLocations } from '../src/locations.js';
import { encodeClaudeProjectDir } from '../src/rules.js';

async function write(p: string, data: string) {
  await fs.mkdir(path.dirname(p), { recursive: true });
  await fs.writeFile(p, data);
}
const read = (p: string) => fs.readFile(p, 'utf8');
/** Paths written into config on this OS use its own separators. */
const nat = (s: string) => (process.platform === 'win32' ? s.replace(/\//g, '\\') : s);
const tomlStr = (s: string) => s.replace(/\\/g, '\\\\');
const exists = (p: string) => fs.access(p).then(() => true, () => false);

async function makeOldMachine(home: string) {
  const proj = path.join(home, 'code', 'shop');
  await fs.mkdir(proj, { recursive: true });
  const enc = encodeClaudeProjectDir(proj);
  const c = path.join(home, '.claude');
  await write(path.join(c, 'settings.json'), JSON.stringify({ hooks: { Stop: [{ command: `node ${home}/.claude/hooks/done.js` }] } }));
  await write(path.join(c, 'CLAUDE.md'), '# my rules\n');
  await write(path.join(c, 'skills', 'deploy', 'SKILL.md'), '---\nname: deploy\n---\n');
  await write(path.join(c, 'agents', 'reviewer.md'), 'reviewer');
  await write(path.join(c, '.credentials.json'), '{"claudeAiOauth":{"accessToken":"SECRET"}}');
  await write(path.join(c, 'statsig', 'cache'), 'x');
  await write(path.join(c, 'sessions', '12.json'), '{}');
  await write(path.join(c, 'projects', enc, 'memory', 'MEMORY.md'), 'remember');
  await write(
    path.join(c, 'projects', enc, 'abc.jsonl'),
    [
      JSON.stringify({ type: 'user', cwd: proj, message: { content: `look at ${proj}/x.ts` } }),
      JSON.stringify({ type: 'tool', input: { file_path: `${proj}/src/a.ts` } }),
      'not json',
    ].join('\n') + '\n',
  );
  await write(
    path.join(home, '.claude.json'),
    JSON.stringify({
      oauthAccount: { emailAddress: 'old@example.com' },
      userID: 'old',
      numStartups: 5,
      projects: { [proj]: { allowedTools: ['Bash'] } },
      mcpServers: { gh: { command: 'gh-mcp', env: { GITHUB_TOKEN: 'ghp_x' } } },
    }),
  );
  const x = path.join(home, '.codex');
  await write(path.join(x, 'auth.json'), '{"OPENAI_API_KEY":"sk-SECRET"}');
  await write(path.join(x, 'AGENTS.md'), 'codex rules');
  await write(path.join(x, 'config.toml'), `model = "gpt-5"\n\n[projects."${tomlStr(proj)}"]\ntrust_level = "trusted"\n`);
  await write(
    path.join(x, 'sessions', '2026', '11', '01', 'rollout-1.jsonl'),
    JSON.stringify({ type: 'session_meta', payload: { cwd: proj } }) + '\n',
  );
  await write(path.join(x, 'log', 'codex-tui.log'), 'log');
  return { proj, enc };
}

test('export then import onto a machine with a different home and code folder', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'am-test-'));
  try {
    const oldHome = path.join(root, 'old', 'alice');
    const newHome = path.join(root, 'new', 'alice2');
    const { proj, enc } = await makeOldMachine(oldHome);
    const bundle = path.join(root, 'b.agentmove.tgz');

    const oldLoc = resolveLocations({ home: oldHome }, {});
    const res = await exportBundle(oldLoc, { out: bundle, claude: true, codex: true, history: true });
    assert.equal(res.manifest.claude?.projects[0]?.path, proj);
    assert.deepEqual(res.manifest.codex?.projects, [proj]);
    assert.deepEqual(res.manifest.strippedSecrets, ['~/.claude.json mcpServers.gh.env.GITHUB_TOKEN']);

    // New machine already logged in.
    await write(path.join(newHome, '.claude.json'), JSON.stringify({ oauthAccount: { emailAddress: 'new@example.com' }, userID: 'new' }));
    await write(path.join(newHome, '.codex', 'auth.json'), '{"tokens":"NEW"}');

    const newProj = path.join(newHome, 'work', 'shop');
    const newLoc = resolveLocations({ home: newHome }, {});
    const out = await importBundle(bundle, newLoc, {
      maps: [{ from: path.join(oldHome, 'code'), to: path.join(newHome, 'work') }],
      dryRun: false, allowRunning: true,
      backup: true,
      claude: true,
      codex: true,
    });
    assert.ok(out.backupDir && (await exists(path.join(out.backupDir, 'claude.json'))));

    const nc = path.join(newHome, '.claude');
    // Tokens and machine state never travel.
    assert.equal(await exists(path.join(nc, '.credentials.json')), false);
    assert.equal(await exists(path.join(nc, 'statsig')), false);
    assert.equal(await exists(path.join(nc, 'sessions')), false);
    assert.equal(await read(path.join(newHome, '.codex', 'auth.json')), '{"tokens":"NEW"}');
    assert.equal(await exists(path.join(newHome, '.codex', 'log')), false);

    // Content moved.
    assert.equal(await read(path.join(nc, 'CLAUDE.md')), '# my rules\n');
    assert.ok(await exists(path.join(nc, 'skills', 'deploy', 'SKILL.md')));
    assert.equal(await read(path.join(newHome, '.codex', 'AGENTS.md')), 'codex rules');

    // Hook path rewritten (home mapping).
    const settings = JSON.parse(await read(path.join(nc, 'settings.json')));
    assert.equal(settings.hooks.Stop[0].command, `node ${nat(`${newHome}/.claude/hooks/done.js`)}`);

    // Project history folder renamed and cwd rewritten.
    const newEnc = encodeClaudeProjectDir(newProj);
    assert.equal(await exists(path.join(nc, 'projects', enc)), false);
    assert.equal(await read(path.join(nc, 'projects', newEnc, 'memory', 'MEMORY.md')), 'remember');
    const lines = (await read(path.join(nc, 'projects', newEnc, 'abc.jsonl'))).trim().split('\n');
    const first = JSON.parse(lines[0]!);
    assert.equal(first.cwd, newProj);
    assert.equal(first.message.content, `look at ${proj}/x.ts`, 'prose in history is not edited');
    assert.equal(JSON.parse(lines[1]!).input.file_path, nat(`${newProj}/src/a.ts`));
    assert.equal(lines[2], 'not json');

    // ~/.claude.json merged: keeps new login, gets projects + settings.
    const cj = JSON.parse(await read(path.join(newHome, '.claude.json')));
    assert.equal(cj.oauthAccount.emailAddress, 'new@example.com');
    assert.equal(cj.userID, 'new');
    assert.equal(cj.numStartups, 5);
    // Claude Code on Windows keys projects as C:/Users/...
    assert.deepEqual(Object.keys(cj.projects), [process.platform === 'win32' ? newProj.replace(/\\/g, '/') : newProj]);

    // Codex trusted project + session cwd rewritten.
    const toml = await read(path.join(newHome, '.codex', 'config.toml'));
    assert.ok(toml.includes(`[projects."${tomlStr(newProj)}"]`), toml);
    const sess = JSON.parse(await read(path.join(newHome, '.codex', 'sessions', '2026', '11', '01', 'rollout-1.jsonl')));
    assert.equal(sess.payload.cwd, newProj);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('--no-history keeps memory but drops transcripts', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'am-test-'));
  try {
    const oldHome = path.join(root, 'old');
    const newHome = path.join(root, 'new');
    const { enc } = await makeOldMachine(oldHome);
    const bundle = path.join(root, 'b.tgz');
    await exportBundle(resolveLocations({ home: oldHome }, {}), { out: bundle, claude: true, codex: true, history: false });
    await importBundle(bundle, resolveLocations({ home: newHome }, {}), {
      maps: [], dryRun: false, allowRunning: true, backup: false, claude: true, codex: true,
    });
    const projDirs = await fs.readdir(path.join(newHome, '.claude', 'projects'));
    assert.equal(projDirs.length, 1);
    assert.notEqual(projDirs[0], enc);
    assert.ok(await exists(path.join(newHome, '.claude', 'projects', projDirs[0]!, 'memory', 'MEMORY.md')));
    assert.equal(await exists(path.join(newHome, '.claude', 'projects', projDirs[0]!, 'abc.jsonl')), false);
    assert.equal(await exists(path.join(newHome, '.codex', 'sessions')), false);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('dry run writes nothing', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'am-test-'));
  try {
    const oldHome = path.join(root, 'old');
    await makeOldMachine(oldHome);
    const bundle = path.join(root, 'b.tgz');
    await exportBundle(resolveLocations({ home: oldHome }, {}), { out: bundle, claude: true, codex: true, history: true });
    const newHome = path.join(root, 'new');
    const r = await importBundle(bundle, resolveLocations({ home: newHome }, {}), {
      maps: [], dryRun: true, backup: true, claude: true, codex: true,
    });
    assert.equal(r.filesWritten, 0);
    assert.equal(await exists(newHome), false);
    assert.equal(r.plan.projects.length, 2);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('with CLAUDE_CONFIG_DIR the state file is never copied raw and the destination login is kept', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'am-test-'));
  try {
    const oldCfg = path.join(root, 'old', 'cfg');
    await write(path.join(oldCfg, 'CLAUDE.md'), 'rules');
    await write(path.join(oldCfg, '.claude.json'), JSON.stringify({ oauthAccount: { emailAddress: 'old@example.com' }, numStartups: 2 }));
    const bundle = path.join(root, 'b.tgz');
    const oldLoc = resolveLocations({ home: path.join(root, 'old') }, { CLAUDE_CONFIG_DIR: oldCfg });
    await exportBundle(oldLoc, { out: bundle, claude: true, codex: false, history: true });

    const tar = await import('tar');
    const names: string[] = [];
    await tar.t({ file: bundle, onReadEntry: (e) => names.push(e.path) });
    assert.ok(!names.some((n) => n.endsWith('config/.claude.json')), names.join('\n'));
    assert.ok(names.some((n) => n.endsWith('claude/claude.json')));

    const newCfg = path.join(root, 'new', 'cfg');
    await write(path.join(newCfg, '.claude.json'), JSON.stringify({ oauthAccount: { emailAddress: 'new@example.com' } }));
    const newLoc = resolveLocations({ home: path.join(root, 'new') }, { CLAUDE_CONFIG_DIR: newCfg });
    await importBundle(bundle, newLoc, { maps: [], dryRun: false, allowRunning: true, backup: false, claude: true, codex: false });
    const cj = JSON.parse(await read(path.join(newCfg, '.claude.json')));
    assert.equal(cj.oauthAccount.emailAddress, 'new@example.com');
    assert.equal(cj.numStartups, 2);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
