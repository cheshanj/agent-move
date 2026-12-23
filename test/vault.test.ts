// The password-protected vault for keys, tokens and sign-ins.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import * as tar from 'tar';
import {
  exportBundle, importBundle, importVault, restoreBackup, resolveLocations, encryptVault, decryptVault, generatePassword, VaultPasswordError,
} from '../src/index.js';

async function write(p: string, data: string) {
  await fs.mkdir(path.dirname(p), { recursive: true });
  await fs.writeFile(p, data);
}
const PW = 'correct horse battery staple';
const opts = { maps: [], dryRun: false, allowRunning: true, backup: true, claude: true, codex: true };

async function oldMachine(root: string) {
  const old = path.join(root, 'old');
  await write(path.join(old, '.claude.json'), JSON.stringify({
    oauthAccount: { emailAddress: 'me@example.com' }, userID: 'u1', theme: 'dark',
    mcpServers: { n8n: { command: 'n8n', env: { N8N_API_KEY: 'n8n-secret-123' } } },
  }));
  await write(path.join(old, '.claude', '.credentials.json'), '{"claudeAiOauth":{"accessToken":"at-1"}}');
  await write(path.join(old, '.claude', 'settings.json'), JSON.stringify({ env: { ANTHROPIC_API_KEY: 'sk-ant-xyz' }, hooks: {} }));
  await write(path.join(old, '.codex', 'auth.json'), '{"tokens":{"refresh_token":"rt-1"}}');
  await write(path.join(old, '.codex', 'config.toml'), `# mine\n[mcp_servers.d.env]\nDATAVERSE_CLIENT_SECRET = "dv-secret"\n[projects."${path.join(old, 'code').replace(/\\/g, '\\\\')}"]\ntrust_level = "trusted"\n`);
  await write(path.join(old, '.codex', 'plugins', 'wa', '.npmrc'), '//registry/:_authToken=npm_abc');
  return old;
}

async function bundleText(bundle: string): Promise<string> {
  const parts: string[] = [];
  await tar.t({ file: bundle, onReadEntry: async (e) => void parts.push(Buffer.from(await e.bytes()).toString('latin1')) });
  return parts.join('');
}

test('encrypt and decrypt round trip; a wrong password is refused', async () => {
  const buf = await encryptVault({ files: { 'codex/auth.json': Buffer.from('x').toString('base64') } }, PW);
  assert.deepEqual(await decryptVault(buf, PW), { files: { 'codex/auth.json': 'eA==' } });
  await assert.rejects(decryptVault(buf, 'wrong password here'), VaultPasswordError);
  const env = JSON.parse(buf.toString());
  env.data = Buffer.from('tampered').toString('base64');
  await assert.rejects(decryptVault(Buffer.from(JSON.stringify(env)), PW), VaultPasswordError);
  await assert.rejects(encryptVault({ files: {} }, 'short'), /at least 12/);
  assert.match(generatePassword(), /^[a-z]+(-[a-z]+){5}$/);
});

test('keys and sign-ins travel only inside the vault and come back with the password', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'am-vault-'));
  try {
    const old = await oldMachine(root);
    const bundle = path.join(root, 'b.tgz');
    const res = await exportBundle(resolveLocations({ home: old }, {}), {
      out: bundle, claude: true, codex: true, history: true, vault: { password: PW, logins: true, secretFiles: true },
    });
    assert.deepEqual(res.manifest.vault?.files, [
      'claude/claude.json', 'claude/config/.credentials.json', 'claude/config/settings.json', 'codex/auth.json', 'codex/config.toml', 'codex/plugins/wa/.npmrc',
    ]);
    const raw = await bundleText(bundle);
    for (const secret of ['n8n-secret-123', 'at-1', 'sk-ant-xyz', 'rt-1', 'dv-secret', 'npm_abc', 'me@example.com'])
      assert.ok(!raw.includes(secret), `${secret} must not be readable in the bundle`);

    // Without the password: everything else imports, keys stay blank, the login stays out.
    const h1 = path.join(root, 'h1');
    const r1 = await importBundle(bundle, resolveLocations({ home: h1 }, {}), opts);
    assert.deepEqual(r1.fromVault, []);
    assert.ok(r1.warnings.some((w) => w.includes('locked in the vault')));
    await assert.rejects(fs.access(path.join(h1, '.codex', 'auth.json')));
    // ...and the keys can be added afterwards with vault import.
    await assert.rejects(importVault(bundle, resolveLocations({ home: h1 }, {}), { password: 'wrong password!!' }), VaultPasswordError);
    const v = await importVault(bundle, resolveLocations({ home: h1 }, {}), { password: PW });
    assert.equal(v.fromVault.length, 6);
    assert.equal(await fs.readFile(path.join(h1, '.codex', 'auth.json'), 'utf8'), '{"tokens":{"refresh_token":"rt-1"}}');

    // With the password: values restored, paths still rewritten, sign-in kept.
    const h2 = path.join(root, 'h2');
    await write(path.join(h2, '.claude.json'), JSON.stringify({ userID: 'new-machine', mcpServers: { n8n: { env: { N8N_API_KEY: 'old-value' } } } }));
    await assert.rejects(importBundle(bundle, resolveLocations({ home: h2 }, {}), { ...opts, vaultPassword: 'not the password' }), VaultPasswordError);
    assert.equal(JSON.parse(await fs.readFile(path.join(h2, '.claude.json'), 'utf8')).mcpServers.n8n.env.N8N_API_KEY, 'old-value', 'wrong password writes nothing');
    const r2 = await importBundle(bundle, resolveLocations({ home: h2 }, {}), { ...opts, vaultPassword: PW });
    assert.equal(r2.fromVault.length, 6);
    const cj = JSON.parse(await fs.readFile(path.join(h2, '.claude.json'), 'utf8'));
    assert.equal(cj.mcpServers.n8n.env.N8N_API_KEY, 'n8n-secret-123', 'the vault wins');
    assert.deepEqual(cj.oauthAccount, { emailAddress: 'me@example.com' });
    assert.equal(cj.userID, 'new-machine', 'machine ids stay local');
    assert.equal(await fs.readFile(path.join(h2, '.claude', '.credentials.json'), 'utf8'), '{"claudeAiOauth":{"accessToken":"at-1"}}');
    assert.equal(JSON.parse(await fs.readFile(path.join(h2, '.claude', 'settings.json'), 'utf8')).env.ANTHROPIC_API_KEY, 'sk-ant-xyz');
    const toml = await fs.readFile(path.join(h2, '.codex', 'config.toml'), 'utf8');
    assert.ok(toml.includes('dv-secret') && toml.startsWith('# mine'), toml);
    assert.ok(toml.includes(path.join(h2, 'code').replace(/\\/g, '\\\\')), 'project paths rewritten in the vaulted file');
    assert.equal(await fs.readFile(path.join(h2, '.codex', 'plugins', 'wa', '.npmrc'), 'utf8'), '//registry/:_authToken=npm_abc');
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('a keys-only vault export is small and imports on its own', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'am-vault-'));
  try {
    const old = await oldMachine(root);
    await write(path.join(old, '.claude', 'projects', '-p', 'a.jsonl'), '{"cwd":"/p"}\n'.repeat(1000));
    const bundle = path.join(root, 'keys.tgz');
    const res = await exportBundle(resolveLocations({ home: old }, {}), {
      out: bundle, claude: true, codex: true, history: true, vault: { password: PW, logins: false }, vaultOnly: true,
    });
    assert.equal(res.manifest.vaultOnly, true);
    assert.deepEqual(res.manifest.files?.map((f) => f.path), ['vault.enc']);
    assert.ok(!res.manifest.vault?.files.includes('codex/auth.json'), 'no sign-ins without logins');
    const h = path.join(root, 'h');
    await assert.rejects(importBundle(bundle, resolveLocations({ home: h }, {}), opts), /password/);
    const r = await importBundle(bundle, resolveLocations({ home: h }, {}), { ...opts, vaultPassword: PW });
    assert.ok(r.fromVault.includes('codex/config.toml'));
    assert.ok((await fs.readFile(path.join(h, '.codex', 'config.toml'), 'utf8')).includes('dv-secret'));
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('credential files without sign-ins leave the login files out; a vault import can be undone', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'am-vault-'));
  try {
    const old = await oldMachine(root);
    const bundle = path.join(root, 'b.tgz');
    const res = await exportBundle(resolveLocations({ home: old }, {}), {
      out: bundle, claude: true, codex: true, history: false, vault: { password: PW, logins: false, secretFiles: true },
    });
    const files = res.manifest.vault!.files;
    assert.ok(files.includes('codex/plugins/wa/.npmrc'));
    assert.ok(!files.includes('codex/auth.json') && !files.includes('claude/config/.credentials.json'), 'sign-ins stay behind');

    const h = path.join(root, 'h');
    await write(path.join(h, '.codex', 'config.toml'), 'model = "mine"\n');
    const r = await importVault(bundle, resolveLocations({ home: h }, {}), { password: PW });
    assert.ok(r.backedUp.some((p) => p.endsWith('config.toml')));
    assert.ok((await fs.readFile(path.join(h, '.codex', 'config.toml'), 'utf8')).includes('dv-secret'));
    await restoreBackup(r.backupDir!);
    assert.equal(await fs.readFile(path.join(h, '.codex', 'config.toml'), 'utf8'), 'model = "mine"\n');
    // A file the vault added is moved aside on undo.
    await assert.rejects(fs.stat(path.join(h, '.claude', 'settings.json')));
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
