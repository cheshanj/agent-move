import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import * as tar from 'tar';
import { exportBundle, importBundle, resolveLocations, PathRewriter } from '../src/index.js';
import { loadSqlite } from '../src/sqlite.js';
import { windowsNameProblem } from '../src/rules.js';

async function write(p: string, data: string) {
  await fs.mkdir(path.dirname(p), { recursive: true });
  await fs.writeFile(p, data);
}
const exists = (p: string) => fs.access(p).then(() => true, () => false);
async function bundleNames(bundle: string) {
  const names: string[] = [];
  await tar.t({ file: bundle, onReadEntry: (e) => names.push(e.path) });
  return names;
}
async function withRoot(fn: (root: string) => Promise<void>) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'am-les-'));
  try {
    await fn(root);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}

test('Codex secrets, sandboxes, locks and log databases stay out of the bundle', () =>
  withRoot(async (root) => {
    const x = path.join(root, '.codex');
    for (const f of ['auth.json', 'auth.json.bak', '.sandbox-secrets/k', '.sandbox/s', '.sandbox-bin/b', 'cache/c',
      'mcp-oauth-locks/l', 'thread-writer-locks/l', 'logs_2.sqlite', 'logs_2.sqlite-wal', 'sandbox-1.log',
      '.codex-provisioning-x.guard', 'old.agentmove.tgz', 'installation_id', 'cap_sid',
      '..codex-global-state.json.tmp-123', '.codex-global-state.json.bak.tmp-9']) await write(path.join(x, f), 'x');
    await write(path.join(x, 'AGENTS.md'), 'keep');
    const bundle = path.join(root, 'b.tgz');
    await exportBundle(resolveLocations({ home: root }, {}), { out: bundle, claude: false, codex: true, history: true });
    const names = (await bundleNames(bundle)).filter((n) => n.startsWith('codex/') && !n.endsWith('/'));
    assert.deepEqual(names, ['codex/AGENTS.md']);
  }));

test('export does not pack its own output when saved inside a config folder', () =>
  withRoot(async (root) => {
    await write(path.join(root, '.claude', 'CLAUDE.md'), 'x');
    const out = path.join(root, '.claude', 'move.tgz');
    await write(out, 'stale');
    await exportBundle(resolveLocations({ home: root }, {}), { out, claude: true, codex: false, history: true });
    assert.ok(!(await bundleNames(out)).some((n) => n.endsWith('move.tgz')));
  }));

test('Codex SQLite is snapshotted without sidecars and its paths are remapped', async (t) => {
  const sqlite = await loadSqlite();
  if (!sqlite) return t.skip('node:sqlite not available on this Node');
  await withRoot(async (root) => {
    const oldHome = path.join(root, 'old');
    const proj = path.join(oldHome, 'code', 'app');
    const dbFile = path.join(oldHome, '.codex', 'state_5.sqlite');
    await fs.mkdir(path.dirname(dbFile), { recursive: true });
    const db = new sqlite.DatabaseSync(dbFile);
    db.exec('PRAGMA journal_mode=WAL; CREATE TABLE threads(id INTEGER PRIMARY KEY, cwd TEXT, rollout_path TEXT, title TEXT)');
    db.prepare('INSERT INTO threads(cwd, rollout_path, title) VALUES (?, ?, ?)').run(proj, path.join(oldHome, '.codex', 'sessions', 'r.jsonl'), `about ${proj}`);
    // Keep the connection open so the WAL is live, as while Codex runs.
    const bundle = path.join(root, 'b.tgz');
    await exportBundle(resolveLocations({ home: oldHome }, {}), { out: bundle, claude: false, codex: true, history: true });
    db.close();
    const names = await bundleNames(bundle);
    assert.ok(names.includes('codex/state_5.sqlite'));
    assert.ok(!names.some((n) => /-(wal|shm)$/.test(n)), names.join(','));

    const newHome = path.join(root, 'new');
    const res = await importBundle(bundle, resolveLocations({ home: newHome }, {}), {
      maps: [], dryRun: false, allowRunning: true, backup: false, claude: false, codex: true,
    });
    assert.deepEqual(res.warnings, []);
    const out = new sqlite.DatabaseSync(path.join(newHome, '.codex', 'state_5.sqlite'), { readOnly: true });
    const row = out.prepare('SELECT cwd, rollout_path, title FROM threads').get() as Record<string, string>;
    out.close();
    assert.equal(row.cwd, path.join(newHome, 'code', 'app'));
    assert.equal(row.rollout_path, path.join(newHome, '.codex', 'sessions', 'r.jsonl'));
    assert.equal(row.title, `about ${proj}`, 'non-path columns are untouched');
  });
});

test('a damaged bundle is rejected before anything is written', () =>
  withRoot(async (root) => {
    await write(path.join(root, 'old', '.claude', 'CLAUDE.md'), 'original');
    const bundle = path.join(root, 'b.tgz');
    await exportBundle(resolveLocations({ home: path.join(root, 'old') }, {}), { out: bundle, claude: true, codex: false, history: true });
    const x = path.join(root, 'x');
    await fs.mkdir(x);
    await tar.x({ file: bundle, cwd: x });
    await fs.writeFile(path.join(x, 'claude', 'config', 'CLAUDE.md'), 'tampered');
    const bad = path.join(root, 'bad.tgz');
    await tar.c({ gzip: true, file: bad, cwd: x }, ['manifest.json', 'claude']);
    const newHome = path.join(root, 'new');
    await assert.rejects(
      importBundle(bad, resolveLocations({ home: newHome }, {}), { maps: [], dryRun: false, allowRunning: true, backup: true, claude: true, codex: false }),
      /damaged/,
    );
    assert.equal(await exists(newHome), false);
  }));

test('a failed import is rolled back automatically', () =>
  withRoot(async (root) => {
    const oldHome = path.join(root, 'old');
    await write(path.join(oldHome, '.codex', 'AGENTS.md'), 'from bundle');
    await write(path.join(oldHome, '.codex', 'config.toml'), 'model = "x"\n');
    const bundle = path.join(root, 'b.tgz');
    await exportBundle(resolveLocations({ home: oldHome }, {}), { out: bundle, claude: false, codex: true, history: true });
    const newHome = path.join(root, 'new');
    // A folder where a file must go makes the write fail partway.
    await write(path.join(newHome, '.codex', 'config.toml', 'blocker'), 'x');
    await write(path.join(newHome, '.codex', 'mine.txt'), 'mine');
    await assert.rejects(
      importBundle(bundle, resolveLocations({ home: newHome }, {}), { maps: [], dryRun: false, allowRunning: true, backup: true, claude: false, codex: true }),
    );
    assert.equal(await fs.readFile(path.join(newHome, '.codex', 'mine.txt'), 'utf8'), 'mine');
    assert.equal(await exists(path.join(newHome, '.codex', 'AGENTS.md')), false, 'partial writes were undone');
  }));

test('cancelling an import restores the backup and rejects with AbortError', () =>
  withRoot(async (root) => {
    const oldHome = path.join(root, 'old');
    for (let i = 0; i < 5; i++) await write(path.join(oldHome, '.claude', `f${i}.md`), 'new');
    const bundle = path.join(root, 'b.tgz');
    await exportBundle(resolveLocations({ home: oldHome }, {}), { out: bundle, claude: true, codex: false, history: true });
    const newHome = path.join(root, 'new');
    await write(path.join(newHome, '.claude', 'f0.md'), 'old');
    const ac = new AbortController();
    await assert.rejects(
      importBundle(bundle, resolveLocations({ home: newHome }, {}), {
        maps: [], dryRun: false, allowRunning: true, backup: true, claude: true, codex: false, signal: ac.signal,
        onProgress: (e) => { if (e.phase === 'write') ac.abort(); /* f0 is written, then it stops */ },
      }),
      { name: 'AbortError' },
    );
    assert.equal(await fs.readFile(path.join(newHome, '.claude', 'f0.md'), 'utf8'), 'old');
    assert.equal(await exists(path.join(newHome, '.claude', 'f1.md')), false);
  }));

test('cancelling an export removes the partial bundle', () =>
  withRoot(async (root) => {
    for (let i = 0; i < 5; i++) await write(path.join(root, '.claude', `f${i}.md`), 'x');
    const out = path.join(root, 'out', 'b.tgz');
    const ac = new AbortController();
    await assert.rejects(
      exportBundle(resolveLocations({ home: root }, {}), {
        out, claude: true, codex: false, history: true, signal: ac.signal,
        onProgress: (e) => { if (e.phase === 'pack') ac.abort(); },
      }),
      { name: 'AbortError' },
    );
    assert.equal(await exists(out), false);
  }));

test('Windows-illegal names are detected', () => {
  assert.match(windowsNameProblem('codex/CON')!, /reserved/);
  assert.match(windowsNameProblem('a/com1.txt')!, /reserved/);
  assert.match(windowsNameProblem('a/what?.md')!, /character/);
  assert.match(windowsNameProblem('a/trailing. ')!, /space or dot/);
  assert.equal(windowsNameProblem('a/console.md'), null);
});

test('TOML comments are left alone and long-path prefixes are understood', () => {
  const rw = new PathRewriter([{ from: '/old', to: '/new' }], 'posix');
  assert.equal(rw.rewriteToml('# was "/old/x"\ncwd = "/old/x" # "/old/y"\n'), '# was "/old/x"\ncwd = "/new/x" # "/old/y"\n');
  const win = new PathRewriter([{ from: 'C:\\Users\\a', to: 'D:\\a' }], 'win32');
  assert.equal(win.rewrite('\\\\?\\C:\\Users\\a\\x'), 'D:\\a\\x');
});

test('git worktree pointer files are rewritten', () =>
  withRoot(async (root) => {
    const oldHome = path.join(root, 'old');
    await write(path.join(oldHome, '.codex', 'worktrees', 'w1', 'repo', '.git'), `gitdir: ${path.join(oldHome, 'code', 'repo', '.git', 'worktrees', 'w1')}\n`);
    const bundle = path.join(root, 'b.tgz');
    await exportBundle(resolveLocations({ home: oldHome }, {}), { out: bundle, claude: false, codex: true, history: true });
    const newHome = path.join(root, 'new');
    await importBundle(bundle, resolveLocations({ home: newHome }, {}), { maps: [], dryRun: false, allowRunning: true, backup: false, claude: false, codex: true });
    const text = await fs.readFile(path.join(newHome, '.codex', 'worktrees', 'w1', 'repo', '.git'), 'utf8');
    assert.equal(text, `gitdir: ${path.join(newHome, 'code', 'repo', '.git', 'worktrees', 'w1')}\n`);
  }));

test('--no-history leaves out the Codex thread history database', () =>
  withRoot(async (root) => {
    await write(path.join(root, '.codex', 'thread_history_1.sqlite'), 'x');
    await write(path.join(root, '.codex', 'state_5.sqlite'), 'x');
    const bundle = path.join(root, 'b.tgz');
    await exportBundle(resolveLocations({ home: root }, {}), { out: bundle, claude: false, codex: true, history: false });
    const names = await bundleNames(bundle);
    assert.ok(names.includes('codex/state_5.sqlite'));
    assert.ok(!names.some((n) => n.includes('thread_history')));
  }));
