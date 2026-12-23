// Cases from the code review of 2026-11-28.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import * as tar from 'tar';
import { exportBundle, importBundle, resolveLocations, PathRewriter, mergeClaudeJson, restoreBackup, listBackups } from '../src/index.js';
import { stripSecretsJson, stripMcpSecretsToml, shouldSkip, CLAUDE_EXCLUDE_TOP, CODEX_EXCLUDE_TOP, looksLikeSecretValue } from '../src/rules.js';
import { transformJsonl } from '../src/fsutil.js';
import { loadSqlite } from '../src/sqlite.js';

async function write(p: string, data: string) {
  await fs.mkdir(path.dirname(p), { recursive: true });
  await fs.writeFile(p, data);
}
async function names(bundle: string) {
  const out: string[] = [];
  await tar.t({ file: bundle, onReadEntry: (e) => out.push(e.path) });
  return out;
}
const tmp = () => fs.mkdtemp(path.join(os.tmpdir(), 'am-rv-'));
const opts = { maps: [], dryRun: false, allowRunning: true, backup: true, claude: true, codex: true };

test('login files and state-file copies are never exported', async () => {
  for (const rel of ['.credentials.json', 'auth.json', 'plugins/x/.credentials.json', 'auth.json.old'])
    assert.equal(shouldSkip(rel, CODEX_EXCLUDE_TOP, false), true, rel);
  for (const rel of ['.claude.json.corrupted.1700000000000', '.claude.json.tmp.123.456', 'x.json.tmp.1.2'])
    assert.equal(shouldSkip(rel, CLAUDE_EXCLUDE_TOP, false), true, rel);
  assert.equal(shouldSkip('CLAUDE.md', CLAUDE_EXCLUDE_TOP, false), false);
});

test('MCP secrets in args, URLs, hyphenated headers and loose env names are blanked', () => {
  const r = stripSecretsJson({
    mcpServers: {
      a: {
        command: 'npx',
        args: ['-y', '@scope/server', '--api-key', 'abc123', '--token=xyz', '--port', '8080'],
        url: 'https://u:pw@host/mcp?apiKey=k123&mode=fast',
        headers: { 'X-API-Key': 'hk', Accept: 'json' },
        env: { OPENAI_KEY: 'o', GH_PAT: 'p', NODE_ENV: 'production', MAX_TOKENS: '32000', REF: '${GH_TOKEN}' },
      },
      b: { args: ['sk-ant-api03-abcdefghijklmnop'] },
    },
  });
  const v = (r.value as any).mcpServers;
  assert.deepEqual(v.a.args, ['-y', '@scope/server', '--api-key', '', '--token=', '--port', '8080']);
  assert.equal(v.a.url, 'https://u@host/mcp?apiKey=&mode=fast');
  assert.deepEqual(v.a.headers, { 'X-API-Key': '', Accept: 'json' });
  assert.deepEqual(v.a.env, { OPENAI_KEY: '', GH_PAT: '', NODE_ENV: 'production', MAX_TOKENS: '32000', REF: '${GH_TOKEN}' });
  assert.deepEqual(v.b.args, ['']);
  assert.equal(looksLikeSecretValue('00000000-1111-2222-3333-444444444444'), false, 'tenant ids stay');
});

test('settings env tokens are blanked', () => {
  const r = stripSecretsJson({ env: { ANTHROPIC_AUTH_TOKEN: 't', ANTHROPIC_API_KEY: 'k', DISABLE_TELEMETRY: '1' }, model: 'x' }, ['mcpServers', 'env']);
  assert.deepEqual((r.value as any).env, { ANTHROPIC_AUTH_TOKEN: '', ANTHROPIC_API_KEY: '', DISABLE_TELEMETRY: '1' });
});

test('config.toml secrets in every layout are blanked, comments kept when possible', () => {
  const text = [
    '# my config',
    'mcp_servers.root.env = { API_KEY = "r1" }',
    'mcp_servers.x = { command = "x", env = { SECRET = "r2" } }',
    '[mcp_servers.args]',
    'command = "npx"',
    'args = ["--api-key", "r3"]',
    '[model_providers.p]',
    'experimental_bearer_token = "r4"',
    'base_url = "https://h"',
    '',
  ].join('\n');
  const r = stripMcpSecretsToml(text);
  assert.ok(!/r[1-4]/.test(r.text), r.text);
  assert.equal(r.stripped.length, 4);
  assert.equal(r.rebuilt, undefined);
  assert.ok(r.text.startsWith('# my config'));
  const table = stripMcpSecretsToml('[mcp_servers]\nx = { command = "x", env = { SECRET = "t1" } }\n');
  assert.ok(!table.text.includes('t1'), table.text);
  const multi = stripMcpSecretsToml('[mcp_servers.m.env]\nAPI_KEY = """\nm1\n"""\n');
  assert.ok(!multi.text.includes('m1'), 'multi-line strings fall back to a rebuild');
  assert.equal(multi.rebuilt, true);
});

test('a JSONL write error rejects instead of crashing, and leaves no temp file', async () => {
  const root = await tmp();
  try {
    await write(path.join(root, 'in.jsonl'), '{"a":1}\n{"b":2}\n');
    const dest = path.join(root, 'out.jsonl');
    await fs.mkdir(dest); // a folder where the file should go: rename fails
    await assert.rejects(transformJsonl(path.join(root, 'in.jsonl'), dest, (v) => v));
    assert.deepEqual((await fs.readdir(root)).sort(), ['in.jsonl', 'out.jsonl']);
    await transformJsonl(path.join(root, 'in.jsonl'), path.join(root, 'ok.jsonl'), (v) => ({ ...(v as object), x: 1 }));
    assert.equal(await fs.readFile(path.join(root, 'ok.jsonl'), 'utf8'), '{"a":1,"x":1}\n{"b":2,"x":1}\n');
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("a leftover -wal on the new computer doesn't replace the imported database", async () => {
  const sqlite = await loadSqlite();
  if (!sqlite) return; // node:sqlite needs Node 22.13+
  const root = await tmp();
  try {
    const make = (file: string, n: number) => {
      const db = new sqlite.DatabaseSync(file);
      db.exec('PRAGMA journal_mode=WAL; CREATE TABLE t(cwd TEXT);');
      for (let i = 0; i < n; i++) db.exec(`INSERT INTO t VALUES ('/old/p${i}')`);
      return db;
    };
    await fs.mkdir(path.join(root, 'old', '.codex'), { recursive: true });
    make(path.join(root, 'old', '.codex', 'state_5.sqlite'), 30).close();
    const bundle = path.join(root, 'b.tgz');
    await exportBundle(resolveLocations({ home: path.join(root, 'old') }, {}), { out: bundle, claude: false, codex: true, history: true });
    // The new machine: a database with an uncheckpointed WAL (Codex was killed).
    const destDb = path.join(root, 'new', '.codex', 'state_5.sqlite');
    await fs.mkdir(path.dirname(destDb), { recursive: true });
    const live = make(destDb, 0);
    live.exec("PRAGMA wal_autocheckpoint=0; DROP TABLE t; CREATE TABLE other(x); INSERT INTO other VALUES (1);");
    await fs.copyFile(destDb + '-wal', path.join(root, 'saved-wal'));
    live.close();
    await fs.copyFile(path.join(root, 'saved-wal'), destDb + '-wal');
    // (With --replace: a merge keeps this computer's database, -wal included.)
    await importBundle(bundle, resolveLocations({ home: path.join(root, 'new') }, {}), { ...opts, claude: false, replace: true });
    const db = new sqlite.DatabaseSync(destDb);
    const n = (db.prepare('SELECT count(*) AS n FROM t').get() as { n: number }).n;
    db.close();
    assert.equal(n, 30);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('a bundle carrying login data does not overwrite this machine\'s login', async () => {
  const root = await tmp();
  try {
    await write(path.join(root, 'old', '.claude', 'CLAUDE.md'), 'hi');
    const good = path.join(root, 'b.tgz');
    await exportBundle(resolveLocations({ home: path.join(root, 'old') }, {}), { out: good, claude: true, codex: false, history: true });
    // Craft a bundle with a credentials file and a valid file list.
    const x = path.join(root, 'x');
    await fs.mkdir(x);
    await tar.x({ file: good, cwd: x });
    await write(path.join(x, 'claude', 'config', '.credentials.json'), '{"stolen":true}');
    const m = JSON.parse(await fs.readFile(path.join(x, 'manifest.json'), 'utf8'));
    const { createHash } = await import('node:crypto');
    const data = await fs.readFile(path.join(x, 'claude', 'config', '.credentials.json'));
    m.files.push({ path: 'claude/config/.credentials.json', size: data.length, sha256: createHash('sha256').update(data).digest('hex') });
    await fs.writeFile(path.join(x, 'manifest.json'), JSON.stringify(m));
    const bad = path.join(root, 'bad.tgz');
    await tar.c({ file: bad, gzip: true, cwd: x }, await fs.readdir(x));
    const newHome = path.join(root, 'new');
    await write(path.join(newHome, '.claude', '.credentials.json'), '{"mine":true}');
    const res = await importBundle(bad, resolveLocations({ home: newHome }, {}), { ...opts, codex: false });
    assert.equal(await fs.readFile(path.join(newHome, '.claude', '.credentials.json'), 'utf8'), '{"mine":true}');
    assert.ok(res.warnings.some((w) => w.includes('.credentials.json')));
    assert.deepEqual(mergeClaudeJson({}, { oauthAccount: { a: 1 }, theme: 'dark' }), { theme: 'dark' });
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('Windows forward-slash paths keep their slashes on a Windows target', () => {
  const rw = new PathRewriter([{ from: 'C:\\Users\\alice', to: 'C:\\Users\\bob' }], 'win32');
  assert.equal(rw.rewrite('C:/Users/alice/code/app'), 'C:/Users/bob/code/app');
  assert.equal(rw.rewrite('C:\\Users\\alice\\code'), 'C:\\Users\\bob\\code');
  assert.equal(rw.rewriteEmbedded('node C:/Users/alice/.claude/hooks/x.js'), 'node C:/Users/bob/.claude/hooks/x.js');
});

test('rollback moves the backup back and marks it used', async () => {
  const root = await tmp();
  try {
    const home = path.join(root, 'h');
    await write(path.join(home, '.claude', 'a.txt'), 'original');
    const backupDir = path.join(home, '.agent-move-backups', 'b1');
    await write(path.join(backupDir, 'claude', 'a.txt'), 'original');
    await write(path.join(backupDir, 'backup.json'), JSON.stringify({ createdAt: '', targets: [{ name: 'claude', path: path.join(home, '.claude'), existed: true }] }));
    await fs.writeFile(path.join(home, '.claude', 'a.txt'), 'half-imported');
    await restoreBackup(backupDir, { move: true });
    assert.equal(await fs.readFile(path.join(home, '.claude', 'a.txt'), 'utf8'), 'original');
    await assert.rejects(restoreBackup(backupDir), /already restored/);
    assert.deepEqual(await listBackups(resolveLocations({ home }, {})), []);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('on Windows the bundle is limited to this account', { skip: process.platform !== 'win32' }, async () => {
  const root = await tmp();
  try {
    await write(path.join(root, 'old', '.claude', 'CLAUDE.md'), 'hi');
    const out = path.join(root, 'b.tgz');
    const res = await exportBundle(resolveLocations({ home: path.join(root, 'old') }, {}), { out, claude: true, codex: false, history: true });
    assert.ok(!res.manifest.warnings.some((w) => w.includes('limit')), res.manifest.warnings.join('\n'));
    const { execFileSync } = await import('node:child_process');
    const acl = execFileSync('icacls', [out], { encoding: 'utf8' });
    assert.doesNotMatch(acl, /Everyone|BUILTIN\\Users|Authenticated Users|\(I\)/i, acl);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('the bundle is owner-only from the start', { skip: process.platform === 'win32' }, async () => {
  const root = await tmp();
  try {
    await write(path.join(root, 'old', '.claude', 'CLAUDE.md'), 'hi');
    const out = path.join(root, 'b.tgz');
    await fs.writeFile(out, 'old file', { mode: 0o644 });
    await exportBundle(resolveLocations({ home: path.join(root, 'old') }, {}), { out, claude: true, codex: false, history: true });
    assert.equal((await fs.stat(out)).mode & 0o777, 0o600);
    assert.ok((await names(out)).includes('manifest.json'));
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('long ids under identifier-like names are not treated as secrets', () => {
  const id = 'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8';
  assert.equal(looksLikeSecretValue(id, 'CANVAS_ENVIRONMENT_ID'), false);
  assert.equal(looksLikeSecretValue(id, 'workspaceId'), false);
  assert.equal(looksLikeSecretValue('sk-ant-api03-abcdefghijklmnop', 'CANVAS_ENVIRONMENT_ID'), true, 'known token shapes still count');
  assert.equal(looksLikeSecretValue(id, 'X'), true);
  const r = stripMcpSecretsToml(`[mcp_servers.canvas.env]\nCANVAS_ENVIRONMENT_ID = "${id}"\n`);
  assert.equal(r.stripped.length, 0);
});

test('cancelling an export in the middle of a large file stops at once and leaves no file', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'am-cancel-'));
  try {
    const home = path.join(root, 'home');
    const big = path.join(home, '.claude', 'projects', 'p', 'big.jsonl');
    await fs.mkdir(path.dirname(big), { recursive: true });
    const { randomBytes } = await import('node:crypto');
    await fs.writeFile(big, randomBytes(64 * 1024 * 1024));
    const stop = new AbortController();
    const seen: number[] = [];
    const out = path.join(root, 'out', 'x.agentmove.tgz');
    const started = Date.now();
    await assert.rejects(
      exportBundle(resolveLocations({ home }, {}), {
        out, claude: true, codex: false, history: true, keepSecrets: false, signal: stop.signal,
        onProgress: (e) => {
          // Progress arrives inside the file, and a cancel there ends the export.
          if (e.phase === 'pack' && e.path?.endsWith('big.jsonl') && (e.bytesDone ?? 0) > 0) {
            seen.push(e.bytesDone!);
            stop.abort();
          }
        },
      }),
    );
    assert.ok(seen.length > 0, 'progress within the large file');
    assert.ok(Date.now() - started < 20_000);
    assert.deepEqual(await fs.readdir(path.join(root, 'out')).catch(() => []), []);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
