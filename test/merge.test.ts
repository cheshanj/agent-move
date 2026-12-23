// Import merges with what the computer already has (2026-12-09): chats here are kept, the
// bundle's are added, and for the same chat the newer copy wins.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { exportBundle, importBundle, resolveLocations } from '../src/index.js';
import { mergeJsonlText, incomingChatIsNewer } from '../src/merge.js';
import { restoreInPlace } from '../src/restore.js';
import { loadSqlite } from '../src/sqlite.js';

const tmp = () => fs.mkdtemp(path.join(os.tmpdir(), 'am-mg-'));
async function write(p: string, data: string) {
  await fs.mkdir(path.dirname(p), { recursive: true });
  await fs.writeFile(p, data);
}
const read = (p: string) => fs.readFile(p, 'utf8');
const opts = { maps: [], dryRun: false, allowRunning: true, backup: true, claude: true, codex: true, dev: false };
const chat = (...times: string[]) => times.map((t, i) => JSON.stringify({ timestamp: t, type: 'message', n: i })).join('\n') + '\n';
const S = (name: string) => path.join('sessions', '2026', '12', '01', `rollout-${name}.jsonl`);

async function homes(root: string) {
  const oldHome = path.join(root, 'old');
  const newHome = path.join(root, 'new');
  // Old computer: chat A (last message Dec 1), chat B only there.
  await write(path.join(oldHome, '.codex', S('A')), chat('2026-12-01T10:00:00Z'));
  await write(path.join(oldHome, '.codex', S('B')), chat('2026-12-01T11:00:00Z'));
  await write(path.join(oldHome, '.codex', S('D')), chat('2026-12-01T09:00:00Z', '2026-12-05T09:00:00Z'));
  await write(path.join(oldHome, '.codex', 'history.jsonl'), '{"session_id":"A","ts":100,"text":"old one"}\n{"session_id":"B","ts":300,"text":"old two"}\n');
  await write(path.join(oldHome, '.claude', 'history.jsonl'), '{"display":"from old","timestamp":1000}\n');
  // New computer: chat A continued later, chat C only here, chat D older here.
  await write(path.join(newHome, '.codex', S('A')), chat('2026-12-01T10:00:00Z', '2026-12-08T10:00:00Z'));
  await write(path.join(newHome, '.codex', S('C')), chat('2026-12-07T10:00:00Z'));
  await write(path.join(newHome, '.codex', S('D')), chat('2026-12-01T09:00:00Z'));
  await write(path.join(newHome, '.codex', 'history.jsonl'), '{"session_id":"C","ts":200,"text":"new one"}\n{"session_id":"A","ts":100,"text":"old one"}\n');
  await write(path.join(newHome, '.claude', 'history.jsonl'), '{"display":"from new","timestamp":2000}\n');
  const bundle = path.join(root, 'b.tgz');
  await exportBundle(resolveLocations({ home: oldHome }, {}), { out: bundle, claude: true, codex: true, history: true, dev: false });
  return { oldHome, newHome, bundle };
}

test('import keeps chats here, adds the bundle\'s, and keeps the newer copy of the same chat', async () => {
  const root = await tmp();
  try {
    const { oldHome, newHome, bundle } = await homes(root);
    await importBundle(bundle, resolveLocations({ home: newHome }, {}), opts);
    const cx = (n: string) => read(path.join(newHome, '.codex', S(n)));
    assert.equal(await cx('A'), chat('2026-12-01T10:00:00Z', '2026-12-08T10:00:00Z'), 'newer local copy kept');
    assert.equal(await cx('B'), await read(path.join(oldHome, '.codex', S('B'))), 'bundle-only chat added');
    assert.equal(await cx('C'), chat('2026-12-07T10:00:00Z'), 'local-only chat kept');
    assert.equal(await cx('D'), chat('2026-12-01T09:00:00Z', '2026-12-05T09:00:00Z'), 'newer bundle copy wins');
    assert.equal(
      await read(path.join(newHome, '.codex', 'history.jsonl')),
      '{"session_id":"A","ts":100,"text":"old one"}\n{"session_id":"C","ts":200,"text":"new one"}\n{"session_id":"B","ts":300,"text":"old two"}\n',
    );
    assert.equal(await read(path.join(newHome, '.claude', 'history.jsonl')), '{"display":"from old","timestamp":1000}\n{"display":"from new","timestamp":2000}\n');
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('--replace puts the bundle\'s chats and history in place', async () => {
  const root = await tmp();
  try {
    const { oldHome, newHome, bundle } = await homes(root);
    await importBundle(bundle, resolveLocations({ home: newHome }, {}), { ...opts, replace: true });
    assert.equal(await read(path.join(newHome, '.codex', S('A'))), await read(path.join(oldHome, '.codex', S('A'))));
    assert.equal(await read(path.join(newHome, '.codex', 'history.jsonl')), await read(path.join(oldHome, '.codex', 'history.jsonl')));
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("Codex's databases are merged row by row", async () => {
  const sqlite = await loadSqlite();
  if (!sqlite) return; // node:sqlite needs Node 22.13+
  const root = await tmp();
  try {
    const oldHome = path.join(root, 'old');
    const newHome = path.join(root, 'new');
    const make = (home: string, rows: [string, number, string, string][], logs: string[]) => {
      const file = path.join(home, '.codex', 'state_5.sqlite');
      const db = new sqlite.DatabaseSync(file);
      db.exec(`PRAGMA journal_mode=WAL;
        CREATE TABLE threads(id TEXT PRIMARY KEY, updated_at INTEGER, cwd TEXT, title TEXT);
        CREATE TABLE logs(id INTEGER PRIMARY KEY, msg TEXT);
        CREATE TABLE _sqlx_migrations(version INTEGER PRIMARY KEY, description TEXT);`);
      for (const r of rows) db.prepare('INSERT INTO threads VALUES (?, ?, ?, ?)').run(...r);
      for (const m of logs) db.prepare('INSERT INTO logs(msg) VALUES (?)').run(m);
      db.prepare('INSERT INTO _sqlx_migrations VALUES (1, ?)').run(home);
      db.close();
    };
    await fs.mkdir(path.join(oldHome, '.codex'), { recursive: true });
    await fs.mkdir(path.join(newHome, '.codex'), { recursive: true });
    make(oldHome, [['t1', 100, path.join(oldHome, 'p1'), 'old t1'], ['t2', 100, path.join(oldHome, 'p2'), 'old t2'], ['t4', 500, path.join(oldHome, 'p4'), 'old t4 newer']], ['old log']);
    make(newHome, [['t1', 200, path.join(newHome, 'p1'), 'new t1 newer'], ['t3', 100, path.join(newHome, 'p3'), 'new t3'], ['t4', 300, path.join(newHome, 'p4'), 'new t4']], ['new log']);
    const bundle = path.join(root, 'b.tgz');
    await exportBundle(resolveLocations({ home: oldHome }, {}), { out: bundle, claude: false, codex: true, history: true, dev: false });
    const res = await importBundle(bundle, resolveLocations({ home: newHome }, {}), { ...opts, claude: false });
    const db = new sqlite.DatabaseSync(path.join(newHome, '.codex', 'state_5.sqlite'));
    const rows = db.prepare('SELECT id, cwd, title FROM threads ORDER BY id').all();
    const logs = db.prepare('SELECT msg FROM logs').all().map((r) => (r as { msg: string }).msg);
    const migrations = db.prepare('SELECT description FROM _sqlx_migrations').all().map((r) => (r as { description: string }).description);
    db.close();
    assert.deepEqual(
      rows.map((r) => ({ ...r })),
      [
        { id: 't1', cwd: path.join(newHome, 'p1'), title: 'new t1 newer' },
        { id: 't2', cwd: path.join(newHome, 'p2'), title: 'old t2' },
        { id: 't3', cwd: path.join(newHome, 'p3'), title: 'new t3' },
        { id: 't4', cwd: path.join(newHome, 'p4'), title: 'old t4 newer' },
      ],
    );
    assert.deepEqual(logs, ['new log'], 'rows with no key to match by are kept as they are');
    assert.deepEqual(migrations, [newHome], "this computer's schema record is kept");
    assert.ok(res.warnings.some((w) => w.includes('logs')));
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('merge helpers', async () => {
  // The session index has one line per id; the newer one is kept.
  assert.equal(
    mergeJsonlText('{"id":"a","updated_at":"2026-12-01T00:00:00Z","name":"here"}\n', '{"id":"a","updated_at":"2026-12-02T00:00:00Z","name":"there"}\n{"id":"b","updated_at":"2026-11-01T00:00:00Z"}\n'),
    '{"id":"b","updated_at":"2026-11-01T00:00:00Z"}\n{"id":"a","updated_at":"2026-12-02T00:00:00Z","name":"there"}\n',
  );
  const root = await tmp();
  try {
    await write(path.join(root, 'a'), chat('2026-12-01T00:00:00Z'));
    await write(path.join(root, 'b'), chat('2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z'));
    assert.equal(await incomingChatIsNewer(path.join(root, 'b'), path.join(root, 'a')), true, 'same time: the longer one');
    assert.equal(await incomingChatIsNewer(path.join(root, 'a'), path.join(root, 'a')), false, 'identical: keep this one');
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('undo can put a folder back file by file when the folder itself is in use', async () => {
  const root = await tmp();
  try {
    const src = path.join(root, 'backup');
    const dest = path.join(root, '.codex');
    const aside = path.join(root, 'aside');
    await write(path.join(src, 'config.toml'), 'old');
    await write(path.join(src, 'sessions', 'a.jsonl'), 'a');
    await write(path.join(dest, 'config.toml'), 'imported');
    await write(path.join(dest, 'sessions', 'a.jsonl'), 'a');
    await write(path.join(dest, 'sessions', 'added.jsonl'), 'added by import');
    await write(path.join(dest, 'added.sqlite'), 'x');
    const left: string[] = [];
    await restoreInPlace(src, dest, aside, left);
    assert.deepEqual(left, []);
    assert.equal(await read(path.join(dest, 'config.toml')), 'old');
    assert.deepEqual((await fs.readdir(dest)).sort(), ['config.toml', 'sessions']);
    assert.deepEqual(await fs.readdir(path.join(dest, 'sessions')), ['a.jsonl']);
    assert.equal(await read(path.join(aside, 'sessions', 'added.jsonl')), 'added by import', 'nothing is deleted');
    assert.equal(await read(path.join(aside, 'config.toml')), 'imported');
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
