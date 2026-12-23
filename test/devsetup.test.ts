// Developer setup: git, SSH, package managers, VS Code and shell profiles.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import * as tar from 'tar';
import { exportBundle, importBundle, importVault, resolveLocations, scrubText } from '../src/index.js';
import { vscodeUserDir } from '../src/devsetup.js';

async function write(p: string, data: string) {
  await fs.mkdir(path.dirname(p), { recursive: true });
  await fs.writeFile(p, data);
}
const PW = 'correct horse battery staple';
const opts = { maps: [], dryRun: false, allowRunning: true, backup: true, claude: true, codex: true };
const KEY = '-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAA\n-----END OPENSSH PRIVATE KEY-----\n';

async function oldMachine(root: string) {
  const old = path.join(root, 'old');
  await write(path.join(old, '.claude', 'settings.json'), '{}');
  await write(path.join(old, '.gitconfig'), `[user]\n\tname = Me\n[core]\n\texcludesfile = ${path.join(old, '.gitignore_global')}\n`);
  await write(path.join(old, '.gitignore_global'), '.DS_Store\n');
  await write(path.join(old, '.git-credentials'), 'https://me:ghp_secret123@github.com\n');
  await write(path.join(old, '.ssh', 'config'), `Host gh\n  IdentityFile ${path.join(old, '.ssh', 'id_ed25519')}\n`);
  await write(path.join(old, '.ssh', 'id_ed25519'), KEY);
  await write(path.join(old, '.ssh', 'id_ed25519.pub'), 'ssh-ed25519 AAAA me\n');
  await write(path.join(old, '.ssh', 'work_key'), KEY);
  await write(path.join(old, '.ssh', 'known_hosts'), 'github.com ssh-ed25519 AAAA1\n');
  await write(path.join(old, '.npmrc'), '//registry.npmjs.org/:_authToken=npm_abcdef123456\nsave-exact=true\n');
  await write(path.join(old, '.bashrc'), 'export PATH=$PATH:~/bin\nexport OPENAI_API_KEY=sk-live-123\nalias ll="ls -la"\n');
  const vs = vscodeUserDir(old);
  await write(path.join(vs, 'settings.json'), JSON.stringify({ 'editor.fontSize': 14, 'some.apiToken': 'tok-123' }, null, 2));
  await write(path.join(vs, 'snippets', 'ts.json'), '{}');
  await write(path.join(vs, 'workspaceStorage', 'x', 'state.vscdb'), 'big');
  await write(path.join(old, '.vscode', 'extensions', 'extensions.json'), JSON.stringify([{ identifier: { id: 'esbenp.prettier-vscode' } }, { identifier: { id: 'ms-python.python' } }]));
  return old;
}

async function bundleText(bundle: string): Promise<string> {
  const parts: string[] = [];
  await tar.t({ file: bundle, onReadEntry: async (e) => void parts.push(Buffer.from(await e.bytes()).toString('latin1')) });
  return parts.join('');
}

test('scrubText blanks keys in profiles and rc files and leaves the rest', () => {
  const r = scrubText([
    'export OPENAI_API_KEY="sk-abc123"',
    '$env:GITHUB_TOKEN = "ghp_xyz789"',
    'set -gx ANTHROPIC_API_KEY sk-ant-1',
    '//registry.npmjs.org/:_authToken=npm_tok',
    'export PATH=$PATH:/usr/local/bin',
    'export EDITOR=vim',
    'export MY_TOKEN=$OTHER',
    '# export SECRET=commented',
    'url = https://user:hunter2pass@git.example.com/repo',
    '\textraheader = AUTHORIZATION: basic dXNlcjpwYXNzd29yZA==',
  ].join('\n'));
  assert.deepEqual(r.text.split('\n'), [
    'export OPENAI_API_KEY=""',
    '$env:GITHUB_TOKEN = ""',
    'set -gx ANTHROPIC_API_KEY ',
    '//registry.npmjs.org/:_authToken=',
    'export PATH=$PATH:/usr/local/bin',
    'export EDITOR=vim',
    'export MY_TOKEN=$OTHER',
    '# export SECRET=commented',
    'url = https://user:@git.example.com/repo',
    '\textraheader = ',
  ]);
});

test('developer setup moves with the vault: keys locked, paths rewritten, extensions listed', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'am-dev-'));
  try {
    const old = await oldMachine(root);
    const bundle = path.join(root, 'b.tgz');
    const res = await exportBundle(resolveLocations({ home: old }, {}), {
      out: bundle, claude: true, codex: true, history: true, dev: true, vault: { password: PW },
    });
    const dev = res.manifest.dev!;
    const ssh = dev.items.find((i) => i.id === 'ssh')!;
    assert.deepEqual(ssh.vaulted.sort(), ['id_ed25519', 'work_key']);
    assert.deepEqual(ssh.files.sort(), ['config', 'id_ed25519.pub', 'known_hosts']);
    assert.deepEqual(dev.items.find((i) => i.id === 'git')!.vaulted, ['.git-credentials']);
    assert.deepEqual(dev.vscodeExtensions, ['esbenp.prettier-vscode', 'ms-python.python']);
    assert.ok(!dev.items.find((i) => i.id === 'vscode')!.files.some((f) => f.includes('workspaceStorage')));
    const text = await bundleText(bundle);
    for (const secret of ['PRIVATE KEY', 'ghp_secret123', 'npm_abcdef123456', 'sk-live-123', 'tok-123'])
      assert.ok(!text.includes(secret), `${secret} must not be readable in the bundle`);

    const home = path.join(root, 'new');
    await write(path.join(home, '.ssh', 'known_hosts'), 'gitlab.com ssh-ed25519 BBBB\n');
    const r = await importBundle(bundle, resolveLocations({ home }, {}), { ...opts, vaultPassword: PW });
    assert.equal(await fs.readFile(path.join(home, '.ssh', 'id_ed25519'), 'utf8'), KEY);
    assert.equal(await fs.readFile(path.join(home, '.git-credentials'), 'utf8'), 'https://me:ghp_secret123@github.com\n');
    assert.match(await fs.readFile(path.join(home, '.npmrc'), 'utf8'), /_authToken=npm_abcdef123456/);
    assert.match(await fs.readFile(path.join(home, '.bashrc'), 'utf8'), /OPENAI_API_KEY=sk-live-123/);
    // Paths inside config point at the new home folder.
    assert.ok((await fs.readFile(path.join(home, '.gitconfig'), 'utf8')).includes(path.join(home, '.gitignore_global')));
    assert.ok((await fs.readFile(path.join(home, '.ssh', 'config'), 'utf8')).includes(path.join(home, '.ssh', 'id_ed25519')));
    // known_hosts keeps this computer's lines and adds the old one's.
    assert.equal(await fs.readFile(path.join(home, '.ssh', 'known_hosts'), 'utf8'), 'gitlab.com ssh-ed25519 BBBB\ngithub.com ssh-ed25519 AAAA1\n');
    const vs = JSON.parse(await fs.readFile(path.join(vscodeUserDir(home), 'settings.json'), 'utf8'));
    assert.equal(vs['some.apiToken'], 'tok-123');
    if (process.platform !== 'win32') assert.equal((await fs.stat(path.join(home, '.ssh', 'id_ed25519'))).mode & 0o777, 0o600);
    assert.ok(r.warnings.some((w) => w.includes('code --install-extension esbenp.prettier-vscode')));
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('without a vault, private keys stay behind and blanked copies never replace working files', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'am-dev-'));
  try {
    const old = await oldMachine(root);
    const bundle = path.join(root, 'b.tgz');
    const res = await exportBundle(resolveLocations({ home: old }, {}), { out: bundle, claude: true, codex: true, history: true, dev: true });
    assert.deepEqual(res.manifest.dev!.items.find((i) => i.id === 'ssh')!.vaulted, []);
    assert.ok(res.skipped.some((s) => s.includes('id_ed25519 (private key')));
    const home = path.join(root, 'new');
    await write(path.join(home, '.npmrc'), '//registry.npmjs.org/:_authToken=npm_existing\n');
    const r = await importBundle(bundle, resolveLocations({ home }, {}), opts);
    assert.equal(await fs.readFile(path.join(home, '.npmrc'), 'utf8'), '//registry.npmjs.org/:_authToken=npm_existing\n');
    assert.ok(r.warnings.some((w) => w.includes('.npmrc') && w.includes('locked')));
    await assert.rejects(fs.stat(path.join(home, '.ssh', 'id_ed25519')));
    // A new .bashrc arrives with the key blanked.
    assert.match(await fs.readFile(path.join(home, '.bashrc'), 'utf8'), /OPENAI_API_KEY=\n/);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('a keys-only vault carries SSH keys and puts them in place', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'am-dev-'));
  try {
    const old = await oldMachine(root);
    const bundle = path.join(root, 'k.tgz');
    await exportBundle(resolveLocations({ home: old }, {}), {
      out: bundle, claude: true, codex: true, history: false, dev: true, vault: { password: PW }, vaultOnly: true,
    });
    const home = path.join(root, 'new');
    const r = await importVault(bundle, resolveLocations({ home }, {}), { password: PW });
    assert.ok(r.fromVault.includes('dev/ssh/id_ed25519'));
    assert.equal(await fs.readFile(path.join(home, '.ssh', 'work_key'), 'utf8'), KEY);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
