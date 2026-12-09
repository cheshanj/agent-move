// The failed import of 2026-12-09: Codex's plugin cache holds git object files, which git keeps
// read-only, and Windows refuses to overwrite them (EPERM). The rollback then tripped over a
// target that had never existed, on a folder-redirected (network) Documents path.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { exportBundle, importBundle, resolveLocations, restoreBackup } from '../src/index.js';
import { copyFile, writeFile } from '../src/fsutil.js';

const tmp = () => fs.mkdtemp(path.join(os.tmpdir(), 'am-ro-'));
async function write(p: string, data: string) {
  await fs.mkdir(path.dirname(p), { recursive: true });
  await fs.writeFile(p, data);
}
const opts = { maps: [], dryRun: false, allowRunning: true, backup: true, claude: true, codex: true };
const OBJ = ['plugins', 'cache', 'openai-curated', 'runpod', '1.1.2', '.git', 'objects', '02', '93d9'];

test('copy and write replace a read-only file', async () => {
  const root = await tmp();
  try {
    const src = path.join(root, 'src');
    const dest = path.join(root, 'dest');
    await write(src, 'new');
    await write(dest, 'old');
    await fs.chmod(dest, 0o444);
    await copyFile(src, dest);
    assert.equal(await fs.readFile(dest, 'utf8'), 'new');
    await fs.chmod(dest, 0o444);
    await writeFile(dest, 'newer');
    assert.equal(await fs.readFile(dest, 'utf8'), 'newer');
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('import replaces read-only git objects in the Codex plugin cache, and undo puts them back', async () => {
  const root = await tmp();
  try {
    const oldHome = path.join(root, 'old');
    const newHome = path.join(root, 'new');
    await write(path.join(oldHome, '.codex', 'config.toml'), 'model = "x"\n');
    await write(path.join(oldHome, '.codex', ...OBJ), 'from the old computer');
    await fs.chmod(path.join(oldHome, '.codex', ...OBJ), 0o444);
    const bundle = path.join(root, 'b.tgz');
    await exportBundle(resolveLocations({ home: oldHome }, {}), { out: bundle, claude: false, codex: true, history: true });
    // The new computer already has Codex with the same plugin cached.
    const dest = path.join(newHome, '.codex', ...OBJ);
    await write(dest, 'already here');
    await fs.chmod(dest, 0o444);
    const res = await importBundle(bundle, resolveLocations({ home: newHome }, {}), { ...opts, claude: false });
    assert.equal(await fs.readFile(dest, 'utf8'), 'from the old computer');
    await restoreBackup(res.backupDir!);
    assert.equal(await fs.readFile(dest, 'utf8'), 'already here');
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("undo skips a target that wasn't there before and isn't there now", async () => {
  const root = await tmp();
  try {
    const target = path.join(root, '.claude');
    await write(path.join(target, 'CLAUDE.md'), 'current');
    const backup = path.join(root, 'bk');
    await write(path.join(backup, 'claude', 'CLAUDE.md'), 'old');
    // Its folder can't even be created (stands in for an offline network share).
    await write(path.join(root, 'not-a-folder'), '');
    const unreachable = path.join(root, 'not-a-folder', 'WindowsPowerShell', 'profile.ps1');
    await write(
      path.join(backup, 'backup.json'),
      JSON.stringify({ createdAt: '', targets: [{ name: 'claude', path: target, existed: true }, { name: 'file-2', path: unreachable, existed: false }] }),
    );
    const r = await restoreBackup(backup, { move: true });
    assert.deepEqual(r.restored, [target]);
    assert.equal(await fs.readFile(path.join(target, 'CLAUDE.md'), 'utf8'), 'old');
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
