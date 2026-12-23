// The December 2026 review of the whole project: one test per problem found.
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { test } from 'node:test';
import {
  PathRewriter, decryptVault, encryptVault, exportBundle, exportFromSnapshot, importBundle, importVault, initRepo, openRepo,
  readManifest, resolveLocations, restorePaths, scrubText, snapshotFiles, takeSnapshot, verify,
} from '../src/index.js';
import { storageError } from '../src/archive.js';
import { findDevSetup, vscodeUserDir } from '../src/devsetup.js';
import { localDate } from '../src/fsutil.js';
import { stripMcpSecretsToml, stripSecretsJson } from '../src/rules.js';
import { startUi } from '../src/ui/server.js';

const PW = 'correct horse battery staple';
const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'cli.js');
const FAST = { chunker: { min: 256, bits: 8, max: 4096 }, packSize: 16 * 1024, kdf: { N: 1 << 10, r: 8, p: 1 } };
const posix = process.platform !== 'win32';
const loc = (home: string) => resolveLocations({ home }, {});
const all = { claude: true, codex: true, history: true };
const imp = { maps: [], dryRun: false, allowRunning: true, backup: true, claude: true, codex: true };
const GH = 'ghp_' + 'abcdefghij0123456789abcdefghij012345';

async function write(p: string, data: string, mode?: number) {
  await fs.mkdir(path.dirname(p), { recursive: true });
  await fs.writeFile(p, data);
  if (mode && posix) await fs.chmod(p, mode);
}
async function inTemp(fn: (root: string) => Promise<void>) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'am-audit-'));
  try {
    await fn(root);
  } finally {
    await fs.rm(root, { recursive: true, force: true, maxRetries: 5 });
  }
}

test('between Mac and Linux, escaped spaces in paths stay escaped', () => {
  const rw = new PathRewriter([{ from: '/Users/a', to: '/home/b' }], 'posix');
  assert.equal(rw.rewriteEmbedded('export P="$P:/Users/a/Library/Application\\ Support/x"'), 'export P="$P:/home/b/Library/Application\\ Support/x"');
  assert.equal(rw.rewrite('/Users/a/odd\\name'), '/home/b/odd\\name');
  assert.equal(new PathRewriter([{ from: 'C:\\Users\\a', to: '/home/b' }], 'posix').rewrite('C:\\Users\\a\\x\\y'), '/home/b/x/y');
});

test('a project mapped to the same path stays there even though the home folder moves', () => {
  const rw = new PathRewriter([{ from: '/home/a/keep', to: '/home/a/keep' }, { from: '/home/a', to: '/home/b' }], 'posix');
  assert.equal(rw.rewrite('/home/a/keep/x'), '/home/a/keep/x');
  assert.equal(rw.rewriteEmbedded('run /home/a/keep/x /home/a/other'), 'run /home/a/keep/x /home/b/other');
  assert.equal(rw.rewrite('/home/a/keeper'), '/home/b/keeper');
  assert.ok(new PathRewriter([{ from: '/home/a', to: '/home/a' }], 'posix').isEmpty, 'nothing to do when nothing moves');
});

test('keys are blanked in places they were missed', () => {
  for (const line of [
    '_auth=dXNlcjpwYXNz', '//r.io/:_auth=dXNlcjpwYXNz', 'npmAuthIdent: "user:pass"', `[url "https://${GH}@github.com/"]`, `url = https://${GH}:x-oauth-basic@github.com/x`,
    `# export GH_TOKEN=${GH}`, `[Environment]::SetEnvironmentVariable("X","${GH}","User")`, `export A=1 B=${GH}`,
  ]) {
    const r = scrubText(line);
    assert.ok(r.stripped.length, line);
    assert.doesNotMatch(r.text, /ghp_|dXNl|user:pass/, line);
  }
  const plain = '# see https://github.com/x\nurl = https://me@example.com/x\nsk-ecdsa-sha2-nistp256@openssh.com AAAA\ncd ~/sk-learn-notebooks-folder\n';
  assert.deepEqual(scrubText(plain), { text: plain, stripped: [] });

  const toml = stripMcpSecretsToml(`[shell_environment_policy]\nset = { MY_TOKEN = "abc123" }\n[otel.exporter.otlp-http.headers]\n"x-api-key" = "abc123"\n# old = "${GH}"\n`);
  assert.doesNotMatch(toml.text, /abc123|ghp_/);
  assert.equal(toml.stripped.length, 3);
  const url = stripSecretsJson({ mcpServers: { a: { url: `https://${GH}@host/x` } } });
  assert.equal(JSON.stringify(url.value).includes('ghp_'), false);
});

test('chats, configs and sign-ins keep their owner-only permissions', { skip: !posix }, () =>
  inTemp(async (root) => {
    const old = path.join(root, 'old');
    const now = path.join(root, 'new');
    await fs.mkdir(path.join(old, 'p'), { recursive: true });
    await write(path.join(old, '.claude', '.credentials.json'), '{"t":"x"}', 0o600);
    await write(path.join(old, '.claude', 'projects', '-x', 'a.jsonl'), JSON.stringify({ cwd: path.join(old, 'p') }) + '\n', 0o600);
    await write(path.join(old, '.claude', 'hooks.json'), `{"p":"${old}/p"}`, 0o644);
    await write(path.join(old, '.claude.json'), '{"oauthAccount":{}}', 0o600);
    await write(path.join(old, '.codex', 'auth.json'), '{}', 0o600);
    await write(path.join(old, '.codex', 'config.toml'), `x = "${old}/a"\n`, 0o600);
    await write(path.join(old, '.git-credentials'), 'https://a:b@c\n', 0o600);
    await write(path.join(old, '.npmrc'), '//r/:_authToken=abc\n', 0o600);
    const out = path.join(root, 'b.agentmove.tgz');
    await exportBundle(loc(old), { out, ...all, dev: true, vault: { password: PW, logins: true } });
    await importBundle(out, loc(now), { ...imp, vaultPassword: PW });
    const mode = async (f: string) => ((await fs.stat(path.join(now, f))).mode & 0o777).toString(8);
    const chat = `.claude/projects/${(await fs.readdir(path.join(now, '.claude', 'projects')))[0]}/a.jsonl`;
    for (const f of ['.claude/.credentials.json', chat, '.claude.json', '.codex/auth.json', '.codex/config.toml', '.git-credentials', '.npmrc']) assert.equal(await mode(f), '600', f);
    assert.equal(await mode('.claude/hooks.json'), '644');
    // The same through a keys-only import.
    const third = path.join(root, 'third');
    await importVault(out, loc(third), { password: PW });
    assert.equal(((await fs.stat(path.join(third, '.codex', 'auth.json'))).mode & 0o777).toString(8), '600');
  }));

test('links to secrets are not followed, and ~/.config does not travel because of a linked skill', () =>
  inTemp(async (root) => {
    const home = path.join(root, 'h');
    await write(path.join(home, '.claude', 'CLAUDE.md'), 'x');
    await write(path.join(home, '.config', 'claude', 'skills', 's', 'SKILL.md'), 'x');
    await write(path.join(home, '.config', 'gh', 'hosts.yml'), 'oauth_token: secret');
    await fs.mkdir(path.join(home, '.claude', 'skills'));
    await fs.symlink(path.join(home, '.config', 'claude', 'skills', 's'), path.join(home, '.claude', 'skills', 's'), 'junction');
    if (posix) {
      await write(path.join(home, 'dot', 'env'), 'A_TOKEN=hunter2');
      await fs.symlink(path.join(home, 'dot', 'env'), path.join(home, '.claude', '.env'));
    }
    const out = path.join(root, 'b.agentmove.tgz');
    const names = async () => (await readManifest(out)).files!.map((f) => f.path);
    await exportBundle(loc(home), { out, ...all });
    assert.deepEqual(await names(), ['claude/config/CLAUDE.md', 'home/.config/claude/skills/s/SKILL.md']);
    if (posix) {
      const r = await exportBundle(loc(home), { out, ...all, vault: { password: PW, secretFiles: true } });
      assert.deepEqual(r.manifest.vault!.files, ['claude/config/.env'], 'the vault may take it');
    }
  }));

test('settings with comments get their paths rewritten, and indentation is kept', () =>
  inTemp(async (root) => {
    const old = path.join(root, 'old');
    const now = path.join(root, 'new');
    const py = JSON.stringify(path.join(old, 'py'));
    await write(path.join(old, '.claude', 'settings.json'), `{\n\t"p": ${py}\n}\n`);
    await write(path.join(vscodeUserDir(old), 'settings.json'), `{\n  // mine\n  "python": ${py},\n}\n`);
    const out = path.join(root, 'b.agentmove.tgz');
    await exportBundle(loc(old), { out, ...all, dev: true });
    await importBundle(out, loc(now), imp);
    const want = JSON.stringify(path.join(now, 'py'));
    assert.equal(await fs.readFile(path.join(now, '.claude', 'settings.json'), 'utf8'), `{\n\t"p": ${want}\n}\n`);
    assert.equal(await fs.readFile(path.join(vscodeUserDir(now), 'settings.json'), 'utf8'), `{\n  // mine\n  "python": ${want},\n}\n`);
  }));

test('importing keys keeps a ~/.claude.json that starts with a byte-order mark', () =>
  inTemp(async (root) => {
    const old = path.join(root, 'old');
    const now = path.join(root, 'new');
    await write(path.join(old, '.claude.json'), JSON.stringify({ mcpServers: { a: { env: { K_TOKEN: 'zzz' } } } }));
    await write(path.join(now, '.claude.json'), '\ufeff' + JSON.stringify({ projects: { '/mine': {} }, mcpServers: { b: {} } }));
    const out = path.join(root, 'k.agentmove.tgz');
    await exportBundle(loc(old), { out, ...all, vault: { password: PW }, vaultOnly: true });
    await importVault(out, loc(now), { password: PW });
    const r = JSON.parse(await fs.readFile(path.join(now, '.claude.json'), 'utf8')) as { projects: object; mcpServers: object };
    assert.deepEqual([Object.keys(r.projects), Object.keys(r.mcpServers).sort()], [['/mine'], ['a', 'b']]);
  }));

test('an odd chat folder does not stop the export, and saving onto a folder fails at once', () =>
  inTemp(async (root) => {
    await write(path.join(root, '.claude', 'projects', '-x', 'a.jsonl', 'z'), '1');
    await write(path.join(root, '.claude', 'projects', '-x', 'b.jsonl'), 'not json\n');
    const out = path.join(root, 'b.agentmove.tgz');
    const r = await exportBundle(loc(root), { out, ...all });
    assert.deepEqual(r.manifest.claude!.projects, [{ dir: '-x', path: null }]);
    await assert.rejects(exportBundle(loc(root), { out: root, ...all }), /is a folder/);
    await write(path.join(root, 'file'), 'x');
    await assert.rejects(exportBundle(loc(root), { out: path.join(root, 'file', 'b.agentmove.tgz'), ...all }), /is not a folder/);
    assert.deepEqual((await fs.readdir(root)).filter((n) => n.endsWith('.partial')), []);
  }));

test('a drive that fills up ends the export with a clear message instead of hanging', { skip: !posix }, () =>
  inTemp(async (root) => {
    for (let i = 0; i < 4; i++) await write(path.join(root, '.claude', `f${i}`), (await import('node:crypto')).randomBytes(2e6).toString('latin1'));
    // A limit on file size stands in for a full drive.
    const p = spawn('sh', ['-c', `ulimit -f 1024; exec "${process.execPath}" "${CLI}" export --no-dev --home "${root}" -o "${root}/b.agentmove.tgz"`]);
    let err = '';
    p.stderr.on('data', (d: Buffer) => (err += d.toString()));
    const timer = setTimeout(() => p.kill('SIGKILL'), 30_000);
    const code = await new Promise((r) => p.on('close', r));
    clearTimeout(timer);
    assert.equal(code, 1);
    assert.match(err, /isn't enough room/);
    assert.deepEqual((await fs.readdir(root)).filter((n) => n.includes('agentmove')), [], 'no half-written file is left');
    assert.match(storageError(Object.assign(new Error('x'), { code: 'ENOSPC' }), '/d').message, /FAT32/);
  }));

test('SSH keys are found whatever they are called, and a read-only one can be replaced', () =>
  inTemp(async (root) => {
    const KEY = '-----BEGIN OPENSSH PRIVATE KEY-----\nAAAA\n-----END OPENSSH PRIVATE KEY-----\n';
    const old = path.join(root, 'old');
    const now = path.join(root, 'new');
    await write(path.join(old, '.claude', 'CLAUDE.md'), 'x');
    for (const n of ['master-prod', 'agent_key', 'control-room']) await write(path.join(old, '.ssh', n), KEY, 0o400);
    const ssh = (await findDevSetup(old)).find((d) => d.id === 'ssh')!;
    assert.deepEqual(ssh.files.map((f) => [f.rel, f.vaultOnly]), [['agent_key', true], ['control-room', true], ['master-prod', true]]);
    const out = path.join(root, 'b.agentmove.tgz');
    await exportBundle(loc(old), { out, ...all, dev: true, vault: { password: PW } });
    await write(path.join(now, '.ssh', 'agent_key'), 'older', 0o400);
    await fs.chmod(path.join(now, '.ssh', 'agent_key'), 0o400);
    await importBundle(out, loc(now), { ...imp, vaultPassword: PW });
    assert.equal(await fs.readFile(path.join(now, '.ssh', 'agent_key'), 'utf8'), KEY);
  }));

test('a vault with a shortened check tag is refused; empty config variables count as not set', async () => {
  const env = JSON.parse((await encryptVault({ files: {} }, PW)).toString()) as { tag: string };
  env.tag = Buffer.from(env.tag, 'base64').subarray(0, 4).toString('base64');
  await assert.rejects(decryptVault(Buffer.from(JSON.stringify(env)), PW), /Wrong password/);
  assert.equal(resolveLocations({ home: '/h' }, { CLAUDE_CONFIG_DIR: '', CODEX_HOME: '' }).claudeDir, path.join('/h', '.claude'));
  assert.equal(localDate(new Date(2026, 11, 31, 23, 30)), '2026-12-31');
});

test('the next snapshot repairs data that was lost from the backup folder', () =>
  inTemp(async (root) => {
    const home = path.join(root, 'h');
    const dir = path.join(root, 'repo');
    await write(path.join(home, '.claude', 'big.txt'), Array.from({ length: 9000 }, (_, i) => `line ${i * 7919}`).join('\n'));
    await initRepo(dir, PW, FAST);
    await takeSnapshot(dir, loc(home), { password: PW });
    const packs = await (await openRepo(dir, PW)).listPacks();
    const file = (n: string) => path.join(dir, 'packs', n.slice(0, 2), `${n}.pack`);
    await fs.rm(file(packs[0]!.name));
    await fs.truncate(file(packs[1]!.name), 50);
    assert.equal((await verify(dir, { password: PW })).ok, false);
    const { id } = await takeSnapshot(dir, loc(home), { password: PW });
    const { problems } = await verify(dir, { password: PW, full: true });
    assert.equal(problems.some((p) => p.snapshot === id), false, 'the new snapshot is whole');
    // The older one gets its files back too. Only its own vault can be gone for good: each snapshot encrypts it afresh.
    assert.deepEqual(problems.flatMap((p) => p.files).filter((f) => f !== 'vault.enc'), []);
  }));

test('git, SSH and shell files can be copied out of a snapshot, and a snapshot saved as a file imports', () =>
  inTemp(async (root) => {
    const home = path.join(root, 'h');
    const dir = path.join(root, 'repo');
    await write(path.join(home, '.claude', 'CLAUDE.md'), 'rules');
    await write(path.join(home, '.claude', 'empty'), '');
    await write(path.join(home, '.gitconfig'), '[user]\n\tname = Me\n');
    await write(path.join(home, '.ssh', 'id_ed25519'), '-----BEGIN OPENSSH PRIVATE KEY-----\nAAAA\n');
    await write(path.join(vscodeUserDir(home), 'settings.json'), '{}');
    await initRepo(dir, PW, FAST);
    const { id } = await takeSnapshot(dir, loc(home), { password: PW });
    const listed = await snapshotFiles(await openRepo(dir, PW), id);
    const names = listed.files.map(([p]) => p);
    const vs = path.relative(home, vscodeUserDir(home)).split(path.sep).join('/');
    for (const f of ['.gitconfig', '.ssh/id_ed25519', `${vs}/settings.json`]) assert.ok(names.includes(f), f);
    assert.ok(listed.keys.includes('.ssh/id_ed25519'));
    const to = path.join(root, 'out');
    await restorePaths(dir, id, ['.gitconfig', '.ssh'], to, { password: PW });
    assert.match(await fs.readFile(path.join(to, '.ssh', 'id_ed25519'), 'utf8'), /BEGIN OPENSSH/);

    const out = path.join(root, 's.agentmove.tgz');
    await exportFromSnapshot(dir, id, out, { password: PW });
    const now = path.join(root, 'new');
    await importBundle(out, loc(now), { ...imp, vaultPassword: PW });
    assert.equal(await fs.readFile(path.join(now, '.claude', 'CLAUDE.md'), 'utf8'), 'rules');
    assert.equal(await fs.readFile(path.join(now, '.claude', 'empty'), 'utf8'), '');
  }));

test('command line: a new backup password really is new, and --map in restore understands ~ and relative paths', () =>
  inTemp(async (root) => {
    const home = path.join(root, 'h');
    const dir = path.join(root, 'repo');
    await write(path.join(home, '.claude', 'CLAUDE.md'), 'x');
    await write(path.join(home, '.claude.json'), JSON.stringify({ projects: { '/old/app': {} } }));
    await write(path.join(home, '.claude', 'projects', '-old-app', 'a.jsonl'), JSON.stringify({ cwd: '/old/app' }) + '\n');
    const run = (args: string[], env: Record<string, string> = {}) =>
      promisify(execFile)(process.execPath, [CLI, ...args, '--home', home], { cwd: root, env: { ...process.env, AGENT_MOVE_PASSWORD: PW, AGENT_MOVE_NEW_PASSWORD: '', ...env } });
    await initRepo(dir, PW, FAST);
    await takeSnapshot(dir, loc(home), { password: PW });
    await assert.rejects(run(['repo', 'passwd', '--repo', dir]), /AGENT_MOVE_NEW_PASSWORD/, 'the current password is not silently kept');
    const next = 'another good password';
    await run(['repo', 'passwd', '--repo', dir], { AGENT_MOVE_NEW_PASSWORD: next });
    await assert.rejects(openRepo(dir, PW), /Wrong password/);
    const { stdout } = await run(['restore', 'latest', '--repo', dir, '--dry-run', '--map', '/old/app=~/code/app'], { AGENT_MOVE_PASSWORD: next });
    assert.ok(stdout.includes(path.join(os.homedir(), 'code', 'app')), stdout);
    // A folder as the output gets the usual file name inside it.
    await run(['export', '--no-dev', '-o', root]);
    assert.equal((await fs.readdir(root)).filter((n) => n.endsWith('.agentmove.tgz')).length, 1);
  }));

test('local app: a malformed address does not stop it, passwords keep their spaces, and backups can be saved and re-keyed', () =>
  inTemp(async (root) => {
    const home = path.join(root, 'h');
    const dir = path.join(root, 'repo');
    await write(path.join(home, '.claude', 'CLAUDE.md'), 'x');
    const ui = await startUi({ loc: loc(home), port: 0, open: false, idleExitMs: 0 });
    const base = `http://127.0.0.1:${ui.port}`;
    const call = async (p: string, body: unknown) => {
      const res = await fetch(base + p, { method: 'POST', headers: { 'x-agent-move-token': ui.token }, body: JSON.stringify(body) });
      return { status: res.status, data: (await res.json()) as Record<string, unknown> };
    };
    const job = async (p: string, body: unknown) => {
      const r = await call(p, body);
      assert.equal(r.status, 200, JSON.stringify(r.data));
      const text = await (await fetch(`${base}/api/jobs/${String(r.data.job)}?t=${ui.token}`)).text();
      assert.match(text, /event: done/, text);
      return JSON.parse(/event: done\ndata: (.*)/.exec(text)![1]!) as Record<string, unknown>;
    };
    try {
      assert.equal((await fetch(`${base}/%`)).status, 404);
      const spaced = ' spaces around it ';
      await initRepo(dir, spaced, FAST);
      const open = (password: string) => call('/api/repo/open', { dir, password });
      assert.equal((await open(spaced)).status, 200);
      assert.equal((await open(spaced.trim())).status, 400);
      const snap = await job('/api/repo/snapshot', { dir, password: spaced });
      assert.equal((await call('/api/repo/password', { dir, password: spaced, newPassword: 'short' })).status, 400);
      assert.equal((await call('/api/repo/password', { dir, password: 'wrong password!', newPassword: PW })).status, 400);
      assert.equal((await call('/api/repo/password', { dir, password: spaced, newPassword: PW })).status, 200);
      assert.equal((await open(spaced)).status, 400);
      // Folders made by an earlier version had the spaces taken off.
      assert.equal((await open(` ${PW} `)).status, 200);
      const saved = await job('/api/repo/save', { dir, password: ` ${PW} `, id: snap.id, to: root });
      assert.ok((await readManifest(String(saved.out))).vault);
    } finally {
      await ui.close();
    }
  }));
