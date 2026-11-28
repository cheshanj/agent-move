import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { detect, exportBundle, importBundle, listBackups, resolveLocations, restoreBackup, type ProgressEvent } from '../src/index.js';

async function write(p: string, data: string) {
  await fs.mkdir(path.dirname(p), { recursive: true });
  await fs.writeFile(p, data);
}

async function fixture(home: string) {
  await write(path.join(home, '.claude', 'CLAUDE.md'), 'rules');
  await write(path.join(home, '.claude', '.credentials.json'), 'SECRET');
  await write(path.join(home, '.claude', 'projects', '-p', 's.jsonl'), '{"cwd":"/p"}\n');
  await write(path.join(home, '.claude.json'), '{}');
  await write(path.join(home, '.codex', 'config.toml'), '[projects."/a"]\n[projects."/b"]\n');
  await write(path.join(home, '.codex', 'auth.json'), 'SECRET');
  await write(path.join(home, '.codex', 'sessions', '2026', 'r.jsonl'), '{}\n');
}

test('detect summarizes without packing and ignores excluded files', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'am-eng-'));
  try {
    await fixture(root);
    const d = await detect(resolveLocations({ home: root }, {}));
    assert.equal(d.claude.found, true);
    assert.equal(d.claude.fileCount, 3); // CLAUDE.md, s.jsonl, .claude.json
    assert.equal(d.claude.historyFileCount, 1);
    assert.equal(d.claude.projectCount, 1);
    assert.equal(d.codex.fileCount, 2); // config.toml, sessions/…
    assert.equal(d.codex.projectCount, 2);
    assert.ok(d.codex.historyBytes > 0 && d.codex.historyBytes < d.codex.totalBytes);
    const none = await detect(resolveLocations({ home: path.join(root, 'nobody') }, {}));
    assert.equal(none.claude.found, false);
    assert.equal(none.codex.found, false);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('export and import report structured progress', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'am-eng-'));
  try {
    const oldHome = path.join(root, 'old');
    await fixture(oldHome);
    const bundle = path.join(root, 'b.tgz');
    const ex: ProgressEvent[] = [];
    await exportBundle(resolveLocations({ home: oldHome }, {}), {
      out: bundle, claude: true, codex: true, history: true, onProgress: (e) => ex.push(e),
    });
    assert.deepEqual([...new Set(ex.map((e) => e.phase))], ['collect', 'pack']);
    const lastClaude = ex.filter((e) => e.phase === 'collect' && e.tool === 'claude').at(-1)!;
    assert.equal(lastClaude.done, lastClaude.total);

    const im: ProgressEvent[] = [];
    await importBundle(bundle, resolveLocations({ home: path.join(root, 'new') }, {}), {
      maps: [], dryRun: false, allowRunning: true, backup: true, claude: true, codex: true, onProgress: (e) => im.push(e),
    });
    assert.deepEqual([...new Set(im.map((e) => e.phase))], ['unpack', 'backup', 'write']);
    assert.ok(im.some((e) => e.phase === 'write' && e.tool === 'codex' && e.done === e.total));
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('undo restores the previous state and keeps the replaced files', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'am-eng-'));
  try {
    const oldHome = path.join(root, 'old');
    await fixture(oldHome);
    const bundle = path.join(root, 'b.tgz');
    await exportBundle(resolveLocations({ home: oldHome }, {}), { out: bundle, claude: true, codex: true, history: true });

    const newHome = path.join(root, 'new');
    await write(path.join(newHome, '.claude', 'CLAUDE.md'), 'mine');
    const loc = resolveLocations({ home: newHome }, {});
    const res = await importBundle(bundle, loc, { maps: [], dryRun: false, allowRunning: true, backup: true, claude: true, codex: true });
    assert.equal(await fs.readFile(path.join(newHome, '.claude', 'CLAUDE.md'), 'utf8'), 'rules');

    const backups = await listBackups(loc);
    assert.equal(backups[0]?.dir, res.backupDir);
    const r = await restoreBackup(res.backupDir!);
    assert.equal(await fs.readFile(path.join(newHome, '.claude', 'CLAUDE.md'), 'utf8'), 'mine');
    // ~/.codex did not exist before the import, so after undo it is gone again…
    await assert.rejects(fs.access(path.join(newHome, '.codex')));
    // …but nothing was deleted: the imported files are set aside.
    assert.equal(await fs.readFile(path.join(r.setAsideDir, 'claude', 'CLAUDE.md'), 'utf8'), 'rules');
    await fs.access(path.join(r.setAsideDir, 'codex', 'config.toml'));
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
