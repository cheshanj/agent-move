// Fixes from the review of 6a950e9: commented JSON, links on the import path, safe export
// publishing, unpack-folder cleanup and vault import rollback.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import * as tar from 'tar';
import { exportBundle, importBundle, importVault, resolveLocations, LinkedTargetError } from '../src/index.js';
import { parseJsonc } from '../src/rules.js';

async function write(p: string, data: string) {
  await fs.mkdir(path.dirname(p), { recursive: true });
  await fs.writeFile(p, data);
}
const PW = 'correct horse battery staple';
const opts = { maps: [], dryRun: false, allowRunning: true, backup: true, claude: true, codex: true };
const tmp = () => fs.mkdtemp(path.join(os.tmpdir(), 'am-hard-'));

async function bundleText(bundle: string): Promise<string> {
  const parts: string[] = [];
  await tar.t({ file: bundle, onReadEntry: async (e) => void parts.push(Buffer.from(await e.bytes()).toString('latin1')) });
  return parts.join('');
}

test('parseJsonc reads comments and trailing commas but keeps strings intact', () => {
  assert.deepEqual(parseJsonc('{\n // c\n "a": "http://x//y", /* b */ "b": [1, 2,],\n}'), { a: 'http://x//y', b: [1, 2] });
  assert.throws(() => parseJsonc('{ "a": '));
  // Commas inside strings are data, even before a bracket.
  assert.deepEqual(parseJsonc('{/*c*/"pattern":"[,}]", "list": ["a,]", "b", /* x */ ], "token":"s",}'), { pattern: '[,}]', list: ['a,]', 'b'], token: 's' });
});

test('commented JSON gets the full key check; JSON that cannot be read never travels readable', async () => {
  const root = await tmp();
  try {
    const old = path.join(root, 'old');
    await write(path.join(old, '.claude', 'settings.json'), '{\n  // my servers\n  "mcpServers": { "x": { "command": "x", "args": ["--api-key", "secret-arg-value-1"] } },\n}\n');
    await write(path.join(old, '.claude', 'broken.json'), '{ "token": "broken-secret-2", ');
    const out = path.join(root, 'b.tgz');
    const res = await exportBundle(resolveLocations({ home: old }, {}), { out, claude: true, codex: false, history: true });
    const text = await bundleText(out);
    assert.ok(!text.includes('secret-arg-value-1'), 'args in commented JSON are blanked');
    assert.ok(!text.includes('broken-secret-2'), 'unreadable JSON is left out');
    assert.ok(res.manifest.warnings.some((w) => w.includes('broken.json') && w.includes('left out')));

    // With a vault, both come back whole.
    const out2 = path.join(root, 'v.tgz');
    await exportBundle(resolveLocations({ home: old }, {}), { out: out2, claude: true, codex: false, history: true, vault: { password: PW } });
    assert.ok(!(await bundleText(out2)).includes('secret-arg-value-1'));
    const home = path.join(root, 'new');
    await importBundle(out2, resolveLocations({ home }, {}), { ...opts, vaultPassword: PW });
    assert.match(await fs.readFile(path.join(home, '.claude', 'settings.json'), 'utf8'), /secret-arg-value-1/);
    assert.match(await fs.readFile(path.join(home, '.claude', 'broken.json'), 'utf8'), /broken-secret-2/);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('a cancelled export leaves an existing file at the destination untouched', async () => {
  const root = await tmp();
  try {
    const old = path.join(root, 'old');
    await write(path.join(old, '.claude', 'CLAUDE.md'), 'x'.repeat(10000));
    const out = path.join(root, 'out', 'b.tgz');
    await write(out, 'the earlier bundle');
    const ac = new AbortController();
    await assert.rejects(
      exportBundle(resolveLocations({ home: old }, {}), {
        out, claude: true, codex: false, history: true, signal: ac.signal,
        onProgress: (e) => { if (e.phase === 'pack') ac.abort(); },
      }),
    );
    assert.equal(await fs.readFile(out, 'utf8'), 'the earlier bundle');
    assert.deepEqual(await fs.readdir(path.dirname(out)), ['b.tgz'], 'no partial file left behind');
    // A finished export replaces it.
    await exportBundle(resolveLocations({ home: old }, {}), { out, claude: true, codex: false, history: true });
    assert.notEqual(await fs.readFile(out, 'utf8'), 'the earlier bundle');
    assert.deepEqual(await fs.readdir(path.dirname(out)), ['b.tgz']);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('import never writes through a link, and refuses a linked tool folder', async () => {
  const root = await tmp();
  try {
    const old = path.join(root, 'old');
    await write(path.join(old, '.claude', 'skills', 'shared', 'SKILL.md'), 'from the bundle');
    await write(path.join(old, '.claude', 'CLAUDE.md'), 'hi');
    const out = path.join(root, 'b.tgz');
    await exportBundle(resolveLocations({ home: old }, {}), { out, claude: true, codex: false, history: true });

    const home = path.join(root, 'new');
    const elsewhere = path.join(root, 'elsewhere');
    await write(path.join(elsewhere, 'SKILL.md'), 'shared copy');
    await fs.mkdir(path.join(home, '.claude', 'skills'), { recursive: true });
    await fs.symlink(elsewhere, path.join(home, '.claude', 'skills', 'shared'), 'junction');
    const r = await importBundle(out, resolveLocations({ home }, {}), opts);
    assert.equal(await fs.readFile(path.join(elsewhere, 'SKILL.md'), 'utf8'), 'shared copy');
    assert.ok(r.warnings.some((w) => w.includes('is a link to another place')));
    assert.equal(await fs.readFile(path.join(home, '.claude', 'CLAUDE.md'), 'utf8'), 'hi');

    const home2 = path.join(root, 'new2');
    const real = path.join(root, 'real-claude');
    await fs.mkdir(real, { recursive: true });
    await fs.mkdir(home2, { recursive: true });
    await fs.symlink(real, path.join(home2, '.claude'), 'junction');
    await assert.rejects(importBundle(out, resolveLocations({ home: home2 }, {}), opts), LinkedTargetError);
    assert.deepEqual(await fs.readdir(real), []);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('cleanup removes only abandoned unpack folders', async () => {
  const root = await tmp();
  try {
    const old = path.join(root, 'old');
    await write(path.join(old, '.claude', 'CLAUDE.md'), 'hi');
    const out = path.join(root, 'b.tgz');
    await exportBundle(resolveLocations({ home: old }, {}), { out, claude: true, codex: false, history: true });
    const home = path.join(root, 'new');
    const hour = new Date(Date.now() - 3600_000);
    const make = async (name: string, owner?: object) => {
      const d = path.join(home, name);
      await fs.mkdir(d, { recursive: true });
      if (owner) await fs.writeFile(path.join(d, '.agent-move-owner.json'), JSON.stringify(owner));
      await fs.utimes(d, hour, hour);
      return d;
    };
    const busy = await make('.agent-move-unpack-aaaaaa', { pid: process.pid, host: os.hostname() });
    const dead = await make('.agent-move-unpack-bbbbbb', { pid: 2 ** 22 + 12345, host: os.hostname() });
    const noOwner = await make('.agent-move-unpack-cccccc');
    const mine = await make('.agent-move-unpack-my-notes');
    await importBundle(out, resolveLocations({ home }, {}), opts);
    const left = await fs.readdir(home);
    assert.ok(left.includes(path.basename(busy)), 'a running import keeps its folder');
    assert.ok(!left.includes(path.basename(dead)), "a dead import's folder is removed");
    assert.ok(left.includes(path.basename(noOwner)), 'no owner and less than a day old: kept');
    assert.ok(left.includes(path.basename(mine)), 'other names are never touched');
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('a vault import that fails part-way puts the earlier files back', async () => {
  const root = await tmp();
  try {
    const old = path.join(root, 'old');
    await write(path.join(old, '.claude.json'), JSON.stringify({ theme: 'dark', mcpServers: { n: { command: 'n', env: { N_API_KEY: 'n-secret-1' } } } }));
    await write(path.join(old, '.claude', 'CLAUDE.md'), 'hi');
    await write(path.join(old, '.codex', 'config.toml'), '[mcp_servers.d.env]\nD_API_KEY = "d-secret-2"\n');
    const out = path.join(root, 'k.tgz');
    await exportBundle(resolveLocations({ home: old }, {}), { out, claude: true, codex: true, history: false, vault: { password: PW }, vaultOnly: true });

    const home = path.join(root, 'new');
    await write(path.join(home, '.claude.json'), '{"theme":"light"}');
    // config.toml can't be written: a folder is in its place.
    await fs.mkdir(path.join(home, '.codex', 'config.toml'), { recursive: true });
    await assert.rejects(importVault(out, resolveLocations({ home }, {}), { password: PW }));
    assert.equal(await fs.readFile(path.join(home, '.claude.json'), 'utf8'), '{"theme":"light"}');
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
