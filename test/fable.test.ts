// Fixes from the second (Fable) code review of the engine, 2026-11-29.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import * as tar from 'tar';
import { exportBundle, importBundle, resolveLocations, PathRewriter, mergeClaudeJson, restoreBackup } from '../src/index.js';
import { fillBlanks, fillBlanksToml } from '../src/import.js';
import { isPlaceholder, isSecretKey, isStrongSecretKey, shouldSkip, CODEX_EXCLUDE_TOP, CLAUDE_EXCLUDE_TOP, stripSecretsJson, stripSecretsJsonText, stripMcpSecretsToml as stripSecretsToml } from '../src/rules.js';

async function write(p: string, data: string) {
  await fs.mkdir(path.dirname(p), { recursive: true });
  await fs.writeFile(p, data);
}
async function tmp() {
  return fs.mkdtemp(path.join(os.tmpdir(), 'am-rev-'));
}

test('secret names: hyphenated headers, env-style _KEY/_PAT, cookies; not env var names or limits', () => {
  for (const k of ['x-api-key', 'X-API-Key', 'api-key', 'OPENAI_KEY', 'AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'GH_PAT', 'Cookie', 'experimental_bearer_token', 'ANTHROPIC_AUTH_TOKEN', 'github.token']) {
    assert.ok(isSecretKey(k), k);
    assert.ok(isStrongSecretKey(k), `strong: ${k}`);
  }
  // Codex model providers name the env var holding the key; that name is not a secret.
  for (const k of ['env_key', 'bearer_token_env_var', 'tokenCount', 'claudeCodeFirstTokenDate', 'apiKeyHelper']) assert.ok(!isSecretKey(k), k);
  // Outside MCP/env blocks only clear secret names count.
  for (const k of ['key', 'env_key', 'bearer_token_env_var', 'max_tokens', 'tokenCount', 'sort_key', 'PublicKeyToken', 'api/token-auth.js'])
    assert.ok(!isStrongSecretKey(k), `strong: ${k}`);
});

test('placeholders must be the whole value', () => {
  assert.ok(isPlaceholder('${GITHUB_TOKEN}'));
  assert.ok(isPlaceholder('Bearer ${GITHUB_TOKEN}'));
  assert.ok(isPlaceholder('$env:KEY'));
  assert.ok(isPlaceholder('%API_KEY%'));
  assert.ok(!isPlaceholder('sk-live-abc${x}def'));
  assert.ok(!isPlaceholder('ab%CD%ef-real-secret'));
});

test('secrets are blanked everywhere: settings env, model providers, args and URLs', () => {
  const r = stripSecretsJson(
    {
      env: { ANTHROPIC_AUTH_TOKEN: 'tok', ANTHROPIC_API_KEY: 'k', NORMAL: 'x' },
      plugin: { mcpServers: { s: { args: ['--api-key', 'sk-1', '--token=t2', '--token-file', '/p/f', '--port', '80'], url: 'https://u:pw@h/sse?api_key=q1&x=1' } } },
      headers: { 'x-api-key': 'h1', Accept: 'json' },
      oauth: { client_secret: 'cs', client_id: 'id' },
      dependencies: { cookie: '^0.6.0', jsonwebtoken: '^9' },
      keybindings: [{ key: 'ctrl+s' }],
    },
    ['mcpServers', 'env'],
    { everywhere: true },
  );
  const v = r.value as any;
  assert.equal(v.env.ANTHROPIC_AUTH_TOKEN, '');
  assert.equal(v.env.ANTHROPIC_API_KEY, '');
  assert.equal(v.env.NORMAL, 'x');
  assert.deepEqual(v.plugin.mcpServers.s.args, ['--api-key', '', '--token=', '--token-file', '/p/f', '--port', '80']);
  assert.equal(v.plugin.mcpServers.s.url, 'https://u@h/sse?api_key=&x=1');
  assert.equal(v.headers['x-api-key'], '');
  assert.equal(v.headers.Accept, 'json');
  assert.equal(v.oauth.client_secret, '');
  assert.equal(v.oauth.client_id, 'id');
  assert.deepEqual(v.dependencies, { cookie: '^0.6.0', jsonwebtoken: '^9' });
  assert.equal(v.keybindings[0].key, 'ctrl+s');

  const t = stripSecretsToml(
    '[model_providers.az]\nexperimental_bearer_token = "b1"\nenv_key = "AZURE_KEY"\nhttp_headers = { "x-api-key" = "h2" }\n' +
      '[mcp_servers.s]\nargs = ["--api-key", "sk-2", "--port", "80"]\nnote = """\napi_key = "keep-in-multiline"\n"""\n',
  );
  assert.ok(!t.text.includes('"b1"') && !t.text.includes('"h2"') && !t.text.includes('"sk-2"'), t.text);
  assert.match(t.text, /env_key = "AZURE_KEY"/);
  assert.match(t.text, /"--port", "80"/);
});

test('JSON with a BOM or comments is still cleaned', async () => {
  const root = await tmp();
  try {
    await write(path.join(root, '.claude', 'plugins', 'a', '.mcp.json'), '\uFEFF' + JSON.stringify({ s: { env: { API_KEY: 'bom-secret' } } }));
    await write(path.join(root, '.claude', 'plugins', 'b', 'config.json'), '{\n  // comment\n  "token": "jsonc-secret",\n}\n');
    const bundle = path.join(root, 'b.tgz');
    const res = await exportBundle(resolveLocations({ home: root }, {}), { out: bundle, claude: true, codex: false, history: true });
    const x = path.join(root, 'x');
    await fs.mkdir(x);
    await tar.x({ file: bundle, cwd: x });
    const a = await fs.readFile(path.join(x, 'claude', 'config', 'plugins', 'a', '.mcp.json'), 'utf8');
    const b = await fs.readFile(path.join(x, 'claude', 'config', 'plugins', 'b', 'config.json'), 'utf8');
    assert.ok(!a.includes('bom-secret'));
    // Comments are dropped once keys are blanked: the file gets the full check, not text matching.
    assert.ok(!b.includes('jsonc-secret'));
    assert.deepEqual(JSON.parse(b), { token: '' });
    assert.ok(res.manifest.warnings.some((w) => /had comments/.test(w)));
    assert.deepEqual(stripSecretsJsonText('{"password": "p", "x": "y"}').text, '{"password": "", "x": "y"}');
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('credential files are left out', () => {
  assert.ok(shouldSkip('.credentials.json', CODEX_EXCLUDE_TOP, false));
  for (const f of ['.netrc', 'plugins/x/.npmrc', 'ssh/id_rsa', 'plugins/x/gcp-credentials.json', '.git-credentials'])
    assert.ok(shouldSkip(f, CLAUDE_EXCLUDE_TOP, false), f);
  assert.ok(!shouldSkip('ssh/id_rsa.pub', CLAUDE_EXCLUDE_TOP, false));
});

test('Windows project keys keep their separator style; duplicates are merged', () => {
  const rw = new PathRewriter([{ from: 'C:\\Users\\old', to: 'C:\\Users\\new' }], 'win32');
  assert.equal(rw.rewrite('C:/Users/old/p'), 'C:/Users/new/p');
  assert.equal(rw.rewrite('C:\\Users\\old\\p'), 'C:\\Users\\new\\p');
  const v = rw.rewriteJson({ projects: { 'C:/Users/old/p': { a: 1 }, 'c:/Users/old/p': { b: 2, a: 9 } } }, true) as any;
  assert.deepEqual(Object.keys(v.projects), ['C:/Users/new/p']);
  assert.deepEqual(v.projects['C:/Users/new/p'], { b: 2, a: 1 });
  assert.deepEqual(rw.collisions, ['C:/Users/new/p']);
});

test('drive-root mappings, \\u escapes and multi-line TOML strings', () => {
  const rw = new PathRewriter([{ from: 'D:\\', to: 'E:\\' }], 'win32');
  assert.equal(rw.rewrite('D:\\img\\a.png'), 'E:\\img\\a.png');
  assert.equal(rw.rewrite('D:\\'), 'E:\\');
  assert.equal(rw.rewriteEmbedded('see D:\\img\\a.png'), 'see E:\\img\\a.png');
  const rw2 = new PathRewriter([{ from: 'D:\\', to: 'E:\\code' }], 'win32');
  assert.equal(rw2.rewrite('D:\\x'), 'E:\\code\\x');
  const p = new PathRewriter([{ from: '/old', to: '/new' }], 'posix');
  assert.equal(p.rewriteToml('a = "/old/caf\\u00e9"'), 'a = "/new/café"');
  const ml = 'x = """\n/old/keep\n"""\ny = "/old/y"';
  assert.equal(p.rewriteToml(ml), 'x = """\n/old/keep\n"""\ny = "/new/y"');
});

test('blanked keys keep the existing value in every file, and project entries are merged', () => {
  assert.deepEqual(fillBlanks({ env: { API_KEY: '', MODE: '' } }, { env: { API_KEY: 'have', MODE: 'm' } }), { env: { API_KEY: 'have', MODE: '' } });
  assert.equal(
    fillBlanksToml('[mcp_servers.a]\nenv = { API_KEY = "", MODE = "x" }\n', '[mcp_servers.a]\nenv = { API_KEY = "have", MODE = "y" }\n'),
    '[mcp_servers.a]\nenv = { API_KEY = "have", MODE = "x" }\n',
  );
  const m = mergeClaudeJson(
    { projects: { '/p': { allowedTools: ['x'], mcpServers: { s: { env: { TOKEN: 'have' } } } } } },
    { projects: { '/p': { mcpServers: { s: { env: { TOKEN: '' } } }, hasTrustDialogAccepted: true } } },
  ) as any;
  assert.deepEqual(m.projects['/p'].allowedTools, ['x']);
  assert.equal(m.projects['/p'].mcpServers.s.env.TOKEN, 'have');
  assert.equal(m.projects['/p'].hasTrustDialogAccepted, true);
});

test('import keeps keys this computer already has in settings.json and config.toml', async () => {
  const root = await tmp();
  try {
    const oldHome = path.join(root, 'old');
    await write(path.join(oldHome, '.claude', 'settings.json'), JSON.stringify({ env: { ANTHROPIC_API_KEY: 'old-secret' }, theme: 'dark' }));
    await write(path.join(oldHome, '.codex', 'config.toml'), '[mcp_servers.n]\nenv = { N_API_KEY = "old" }\n');
    const bundle = path.join(root, 'b.tgz');
    await exportBundle(resolveLocations({ home: oldHome }, {}), { out: bundle, claude: true, codex: true, history: true });
    const newHome = path.join(root, 'new');
    await write(path.join(newHome, '.claude', 'settings.json'), JSON.stringify({ env: { ANTHROPIC_API_KEY: 'new-secret' } }));
    await write(path.join(newHome, '.codex', 'config.toml'), '[mcp_servers.n]\nenv = { N_API_KEY = "new" }\n');
    await importBundle(bundle, resolveLocations({ home: newHome }, {}), { maps: [], dryRun: false, allowRunning: true, backup: true, claude: true, codex: true });
    const s = JSON.parse(await fs.readFile(path.join(newHome, '.claude', 'settings.json'), 'utf8'));
    assert.equal(s.env.ANTHROPIC_API_KEY, 'new-secret');
    assert.equal(s.theme, 'dark');
    assert.match(await fs.readFile(path.join(newHome, '.codex', 'config.toml'), 'utf8'), /N_API_KEY = "new"/);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("an existing database's stale -wal/-shm are removed before the incoming one is placed", async () => {
  const root = await tmp();
  try {
    const oldHome = path.join(root, 'old');
    await write(path.join(oldHome, '.codex', 'goals_1.sqlite'), 'not really sqlite');
    const bundle = path.join(root, 'b.tgz');
    await exportBundle(resolveLocations({ home: oldHome }, {}), { out: bundle, claude: false, codex: true, history: true });
    const newHome = path.join(root, 'new');
    await write(path.join(newHome, '.codex', 'goals_1.sqlite-wal'), 'stale');
    await write(path.join(newHome, '.codex', 'goals_1.sqlite-shm'), 'stale');
    await importBundle(bundle, resolveLocations({ home: newHome }, {}), { maps: [], dryRun: false, allowRunning: true, backup: true, claude: false, codex: true });
    await assert.rejects(fs.access(path.join(newHome, '.codex', 'goals_1.sqlite-wal')));
    await assert.rejects(fs.access(path.join(newHome, '.codex', 'goals_1.sqlite-shm')));
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('undo leaves a target untouched when it cannot be swapped', async () => {
  const root = await tmp();
  try {
    const target = path.join(root, '.claude');
    await write(path.join(target, 'CLAUDE.md'), 'current');
    const backup = path.join(root, 'bk');
    await write(path.join(backup, 'claude', 'CLAUDE.md'), 'old');
    // The backup copy is missing for the second target, so the restore of that one fails.
    await write(
      path.join(backup, 'backup.json'),
      JSON.stringify({ createdAt: '', targets: [{ name: 'claude', path: target, existed: true }, { name: 'codex', path: path.join(root, '.codex'), existed: true }] }),
    );
    await write(path.join(root, '.codex', 'config.toml'), 'model = "x"');
    await assert.rejects(restoreBackup(backup), /Could not restore/);
    assert.equal(await fs.readFile(path.join(target, 'CLAUDE.md'), 'utf8'), 'old');
    assert.equal(await fs.readFile(path.join(root, '.codex', 'config.toml'), 'utf8'), 'model = "x"', 'failed target left as it was');
    const leftovers = (await fs.readdir(root)).filter((n) => n.includes('.agent-move-'));
    assert.deepEqual(leftovers, []);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('links in a crafted bundle are not unpacked', async () => {
  const root = await tmp();
  try {
    const oldHome = path.join(root, 'old');
    await write(path.join(oldHome, '.claude', 'CLAUDE.md'), 'x');
    const good = path.join(root, 'good.tgz');
    await exportBundle(resolveLocations({ home: oldHome }, {}), { out: good, claude: true, codex: false, history: true });
    // Rebuild the bundle with an extra symlink entry pointing outside.
    const src = path.join(root, 'src');
    await fs.mkdir(src);
    await tar.x({ file: good, cwd: src });
    const entries = ['manifest.json', 'claude'];
    try {
      await fs.symlink(path.join(root, 'outside'), path.join(src, 'claude', 'config', 'evil'));
    } catch {
      return; // creating symlinks needs extra rights on Windows; nothing to test then
    }
    const bad = path.join(root, 'bad.tgz');
    await tar.c({ file: bad, cwd: src, gzip: true }, entries);
    const newHome = path.join(root, 'new');
    await importBundle(bad, resolveLocations({ home: newHome }, {}), { maps: [], dryRun: false, allowRunning: true, backup: true, claude: true, codex: false });
    await assert.rejects(fs.lstat(path.join(newHome, '.claude', 'evil')));
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
