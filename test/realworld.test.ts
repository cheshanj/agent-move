// Cases found by running agent-move on a real Windows profile (2026-11-28).
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import * as tar from 'tar';
import { exportBundle, importBundle, resolveLocations, PathRewriter, mergeClaudeJson } from '../src/index.js';
import { stripMcpSecretsJson, stripMcpSecretsToml, findSecretLikeKeys } from '../src/rules.js';

async function write(p: string, data: string) {
  await fs.mkdir(path.dirname(p), { recursive: true });
  await fs.writeFile(p, data);
}
async function names(bundle: string) {
  const out: string[] = [];
  await tar.t({ file: bundle, onReadEntry: (e) => out.push(e.path) });
  return out.filter((n) => !n.endsWith('/'));
}

test('MCP API keys are blanked by default and kept with keepSecrets', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'am-rw-'));
  try {
    await write(path.join(root, '.claude.json'), JSON.stringify({
      claudeCodeFirstTokenDate: '2026-01-01',
      mcpServers: { n8n: { command: 'n8n-mcp', env: { N8N_API_KEY: 'k1', N8N_URL: 'https://x' } } },
      projects: { '/p': { mcpServers: { d: { env: { DATAVERSE_CLIENT_SECRET: 's1' } } } } },
    }));
    await write(path.join(root, '.codex', 'config.toml'),
      '[mcp_servers.n8n]\ncommand = "n8n-mcp"\nenv = { N8N_API_KEY = "k2", MODE = "x" }\n\n[mcp_servers.d.env]\nDATAVERSE_CLIENT_SECRET = "s2"\nbearer_token_env_var = "MY_TOKEN"\n');
    const bundle = path.join(root, 'b.tgz');
    const res = await exportBundle(resolveLocations({ home: root }, {}), { out: bundle, claude: true, codex: true, history: true });
    assert.equal(res.manifest.strippedSecrets?.length, 4, String(res.manifest.strippedSecrets));
    assert.ok(!res.manifest.warnings.some((w) => /secret-looking/.test(w)), res.manifest.warnings.join('\n'));
    const x = path.join(root, 'x');
    await fs.mkdir(x);
    await tar.x({ file: bundle, cwd: x });
    const cj = await fs.readFile(path.join(x, 'claude', 'claude.json'), 'utf8');
    const toml = await fs.readFile(path.join(x, 'codex', 'config.toml'), 'utf8');
    for (const secret of ['k1', 's1', 'k2', 's2']) {
      assert.ok(!cj.includes(`"${secret}"`) && !toml.includes(`"${secret}"`), secret);
    }
    assert.match(cj, /https:\/\/x/);
    assert.match(toml, /MY_TOKEN/);
    assert.match(toml, /MODE = "x"/);

    const kept = await exportBundle(resolveLocations({ home: root }, {}), { out: path.join(root, 'k.tgz'), claude: true, codex: true, history: true, keepSecrets: true });
    assert.equal(kept.manifest.strippedSecrets?.length, 0);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('blanked secrets take the new computer\'s existing value on import', () => {
  const merged = mergeClaudeJson(
    { mcpServers: { n8n: { env: { N8N_API_KEY: 'already-here' } } } },
    { mcpServers: { n8n: { command: 'n8n-mcp', env: { N8N_API_KEY: '' } }, other: { env: { K_TOKEN: '' } } } },
  ) as { mcpServers: Record<string, { env: Record<string, string> }> };
  assert.equal(merged.mcpServers.n8n!.env.N8N_API_KEY, 'already-here');
  assert.equal(merged.mcpServers.other!.env.K_TOKEN, '');
});

test('dates and env-var names are not flagged as secrets', () => {
  assert.deepEqual(findSecretLikeKeys({ claudeCodeFirstTokenDate: 'x', tokenCount: '3', bearer_token_env_var: 'X' }), []);
  assert.equal(stripMcpSecretsJson({ mcpServers: { a: { env: { API_KEY: '${API_KEY}' } } } }).stripped.length, 0);
  assert.equal(stripMcpSecretsToml('[mcp_servers.a]\n# api_key = "x"\n').stripped.length, 0);
});

test('junk from a real profile stays out of the bundle', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'am-rw-'));
  try {
    const c = path.join(root, '.claude');
    const x = path.join(root, '.codex');
    for (const f of [
      path.join(c, 'backups', '.claude.json.backup.123'),
      path.join(c, '.claude.json'),
      path.join(c, 'policy-limits', 'l.json'),
      path.join(c, 'remote-settings.json'),
      path.join(c, '.caveman-active.1234.1795895381603'),
      path.join(c, 'settings.json.kb-id-abc.bak'),
      path.join(c, 'plugins', 'p', 'node_modules', 'm', 'index.js'),
      path.join(x, 'sqlite', 'logs_2.sqlite'),
      path.join(x, 'plugins', '.remote-plugin-install-staging', 'remote-plugin-bundle-1', 'f'),
      path.join(x, 'plugins', 'whatsapp-relay', 'node_modules', 'a.js'),
      path.join(x, '.codex-global-state.json.bak'),
    ]) await write(f, 'x');
    await write(path.join(c, 'CLAUDE.md'), 'keep');
    await write(path.join(c, 'plugins', 'marketplaces', 'm', '.git', 'HEAD'), 'ref');
    await write(path.join(x, 'plugins', 'whatsapp-relay', 'plugin.json'), '{}');
    const bundle = path.join(root, 'b.tgz');
    await exportBundle(resolveLocations({ home: root }, {}), { out: bundle, claude: true, codex: true, history: true });
    const n = (await names(bundle)).filter((p) => p !== 'manifest.json').sort();
    assert.deepEqual(n, [
      'claude/config/CLAUDE.md',
      'claude/config/plugins/marketplaces/m/.git/HEAD',
      'codex/plugins/whatsapp-relay/plugin.json',
    ]);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('Codex state paths in URL style, behind scheme prefixes, in keys and in backticks are rewritten', () => {
  const rw = new PathRewriter([{ from: 'C:\\Users\\cp', to: 'E:\\new' }], 'win32');
  const v = rw.rewriteJson(
    {
      a: '/C:/Users/cp/code/x',
      b: 'file:local:/C:/Users/cp/code/x',
      c: 'local:C:\\Users\\cp\\code',
      d: 'thread_service/workspace/C:\\Users\\cp\\code',
      e: 'see `C:\\Users\\cp\\notes.md` here',
      'text-editor:local:/C:/Users/cp/a.ts': 1,
      'codex:c:\\Users\\cp\\x': 2,
    },
    true,
  );
  assert.deepEqual(v, {
    a: '/E:/new/code/x',
    b: 'file:local:/E:/new/code/x',
    c: 'local:E:\\new\\code',
    d: 'thread_service/workspace/E:\\new\\code',
    e: 'see `E:\\new\\notes.md` here',
    'text-editor:local:/E:/new/a.ts': 1,
    'codex:E:\\new\\x': 2,
  });
});

test('compact JSON stays compact after rewriting', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'am-rw-'));
  try {
    const oldHome = path.join(root, 'old');
    await write(path.join(oldHome, '.codex', '.codex-global-state.json'), JSON.stringify({ cwd: path.join(oldHome, 'p') }));
    const bundle = path.join(root, 'b.tgz');
    await exportBundle(resolveLocations({ home: oldHome }, {}), { out: bundle, claude: false, codex: true, history: true });
    const newHome = path.join(root, 'new');
    await importBundle(bundle, resolveLocations({ home: newHome }, {}), { maps: [], dryRun: false, allowRunning: true, backup: true, claude: false, codex: true });
    const text = await fs.readFile(path.join(newHome, '.codex', '.codex-global-state.json'), 'utf8');
    assert.equal(text, JSON.stringify({ cwd: path.join(newHome, 'p') }));
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('URL-style Windows paths moving to a Mac drop the extra slash', () => {
  const rw = new PathRewriter([{ from: 'C:\\Users\\cp', to: '/Users/cp' }], 'posix');
  assert.equal(rw.rewriteEmbedded('file:local:/C:/Users/cp/a.ts'), 'file:local:/Users/cp/a.ts');
});

test('env-var placeholders in plugin .mcp.json are neither flagged nor blanked; real keys are', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'am-rw-'));
  try {
    await write(path.join(root, '.claude', 'plugins', 'gh', '.mcp.json'), JSON.stringify({
      github: { headers: { Authorization: 'Bearer ${GITHUB_TOKEN}' } },
      other: { env: { API_KEY: 'real-key' } },
    }));
    const bundle = path.join(root, 'b.tgz');
    const res = await exportBundle(resolveLocations({ home: root }, {}), { out: bundle, claude: true, codex: false, history: true });
    assert.deepEqual(res.manifest.warnings.filter((w) => /secret-looking/.test(w)), []);
    assert.deepEqual(res.manifest.strippedSecrets, ['~/.claude/plugins/gh/.mcp.json mcpServers.other.env.API_KEY']);
    const x = path.join(root, 'x');
    await fs.mkdir(x);
    await tar.x({ file: bundle, cwd: x });
    const j = JSON.parse(await fs.readFile(path.join(x, 'claude', 'config', 'plugins', 'gh', '.mcp.json'), 'utf8'));
    assert.equal(j.github.headers.Authorization, 'Bearer ${GITHUB_TOKEN}');
    assert.equal(j.other.env.API_KEY, '');
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('import unpacks next to the destination and leaves nothing behind', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'am-rw-'));
  try {
    await write(path.join(root, 'old', '.claude', 'big.bin'), 'x'.repeat(100000));
    const bundle = path.join(root, 'b.tgz');
    await exportBundle(resolveLocations({ home: path.join(root, 'old') }, {}), { out: bundle, claude: true, codex: false, history: true });
    const newHome = path.join(root, 'new');
    const seen = new Set<string>();
    const res = await importBundle(bundle, resolveLocations({ home: newHome }, {}), {
      maps: [], dryRun: false, allowRunning: true, backup: true, claude: true, codex: false,
      onProgress: async () => { for (const n of await fs.readdir(newHome).catch(() => [])) seen.add(n); },
    });
    assert.equal(res.backupDir, null, 'nothing existed, so no backup is kept');
    await assert.rejects(fs.access(path.join(newHome, '.agent-move-backups')));
    assert.equal((await fs.readFile(path.join(newHome, '.claude', 'big.bin'), 'utf8')).length, 100000);
    const left = (await fs.readdir(newHome)).filter((n) => n.startsWith('.agent-move-unpack-'));
    assert.deepEqual(left, []);
    const preview = await importBundle(bundle, resolveLocations({ home: path.join(root, 'p') }, {}), {
      maps: [], dryRun: true, backup: true, claude: true, codex: false,
    });
    assert.equal(preview.plan.manifest.claude?.fileCount, 1);
    await assert.rejects(fs.access(path.join(root, 'p')), 'a preview writes nothing');
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
