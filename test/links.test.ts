// Linked skills: links inside ~/.claude that point elsewhere in the home folder.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import * as tar from 'tar';
import { exportBundle, importBundle, resolveLocations } from '../src/index.js';

async function write(p: string, data: string) {
  await fs.mkdir(path.dirname(p), { recursive: true });
  await fs.writeFile(p, data);
}

test('linked skills travel with their folder and are relinked on import', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'am-ln-'));
  try {
    const old = path.join(root, 'old');
    await write(path.join(old, '.agents', 'skills', 'design-audit', 'SKILL.md'), 'audit');
    await write(path.join(old, '.agents', 'hooks', 'h.json'), JSON.stringify({ cmd: `node ${path.join(old, '.agents', 'hooks', 'x.js')}` }));
    await write(path.join(old, '.claude', 'CLAUDE.md'), 'hi');
    await fs.mkdir(path.join(old, '.claude', 'skills'), { recursive: true });
    await fs.symlink(path.join(old, '.agents', 'skills', 'design-audit'), path.join(old, '.claude', 'skills', 'design-audit'), 'junction');
    await fs.mkdir(path.join(old, '.claude', 'plugins', 'x', 'node_modules'), { recursive: true });
    await fs.symlink(path.join(old, '.claude', 'plugins', 'x', 'node_modules'), path.join(old, '.claude', 'nm-link'), 'junction');
    const bundle = path.join(root, 'b.tgz');
    const res = await exportBundle(resolveLocations({ home: old }, {}), { out: bundle, claude: true, codex: false, history: true });
    assert.deepEqual(res.manifest.links, [{ tool: 'claude', path: 'skills/design-audit', target: '.agents/skills/design-audit', kind: 'dir' }]);
    assert.deepEqual(res.manifest.home?.roots, ['.agents']);

    const nh = path.join(root, 'new');
    const imp = await importBundle(bundle, resolveLocations({ home: nh }, {}), {
      maps: [], dryRun: false, allowRunning: true, backup: true, claude: true, codex: false,
    });
    const link = path.join(nh, '.claude', 'skills', 'design-audit');
    assert.ok((await fs.lstat(link)).isSymbolicLink(), 'recreated as a link');
    assert.equal(await fs.readFile(path.join(link, 'SKILL.md'), 'utf8'), 'audit');
    const hook = JSON.parse(await fs.readFile(path.join(nh, '.agents', 'hooks', 'h.json'), 'utf8'));
    assert.equal(hook.cmd, `node ${path.join(nh, '.agents', 'hooks', 'x.js')}`, 'paths inside linked folders are rewritten');
    assert.deepEqual(imp.plan.targets.home, [path.join(nh, '.agents')]);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('links with unsafe paths in a crafted manifest are not created', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'am-ln-'));
  try {
    const old = path.join(root, 'old');
    await write(path.join(old, '.agents', 'skills', 's', 'SKILL.md'), 's');
    await write(path.join(old, '.claude', 'CLAUDE.md'), 'hi');
    await fs.mkdir(path.join(old, '.claude', 'skills'), { recursive: true });
    await fs.symlink(path.join(old, '.agents', 'skills', 's'), path.join(old, '.claude', 'skills', 's'), 'junction');
    const bundle = path.join(root, 'b.tgz');
    await exportBundle(resolveLocations({ home: old }, {}), { out: bundle, claude: true, codex: false, history: true });
    // Rewrite the manifest: the link escapes the Claude folder.
    const x = path.join(root, 'x');
    await fs.mkdir(x);
    await tar.x({ file: bundle, cwd: x });
    const m = JSON.parse(await fs.readFile(path.join(x, 'manifest.json'), 'utf8'));
    m.links[0].path = '../.ssh/config';
    await fs.writeFile(path.join(x, 'manifest.json'), JSON.stringify(m));
    const crafted = path.join(root, 'c.tgz');
    await tar.c({ file: crafted, gzip: true, cwd: x }, await fs.readdir(x));
    const nh = path.join(root, 'new');
    const r = await importBundle(crafted, resolveLocations({ home: nh }, {}), { maps: [], dryRun: false, allowRunning: true, backup: true, claude: true, codex: false });
    assert.ok(r.warnings.some((w) => w.includes('unsafe path')));
    await assert.rejects(fs.lstat(path.join(nh, '.ssh', 'config')));
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
