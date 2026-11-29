import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PathRewriter, parseMapping } from '../src/rewrite.js';
import { encodeClaudeProjectDir, findSecretLikeTomlKeys, sanitizeClaudeJson } from '../src/rules.js';

test('rewrites paths at a prefix boundary only', () => {
  const rw = new PathRewriter([{ from: '/Users/alice', to: '/home/alice' }], 'posix');
  assert.equal(rw.rewrite('/Users/alice'), '/home/alice');
  assert.equal(rw.rewrite('/Users/alice/code/app'), '/home/alice/code/app');
  assert.equal(rw.rewrite('/Users/alice2/code'), '/Users/alice2/code');
  assert.equal(rw.rewrite('relative/path'), 'relative/path');
});

test('longest mapping wins', () => {
  const rw = new PathRewriter(
    [
      { from: '/Users/alice', to: '/home/al' },
      { from: '/Users/alice/code', to: '/srv/code' },
    ],
    'posix',
  );
  assert.equal(rw.rewrite('/Users/alice/code/x'), '/srv/code/x');
  assert.equal(rw.rewrite('/Users/alice/notes'), '/home/al/notes');
});

test('mac to windows converts separators and windows matches case-insensitively', () => {
  const toWin = new PathRewriter([{ from: '/Users/alice', to: 'C:\\Users\\alice' }], 'win32');
  assert.equal(toWin.rewrite('/Users/alice/code/app'), 'C:\\Users\\alice\\code\\app');
  const toMac = new PathRewriter([{ from: 'C:\\Users\\Alice', to: '/Users/alice' }], 'posix');
  assert.equal(toMac.rewrite('c:\\users\\alice\\code\\app'), '/Users/alice/code/app');
  assert.equal(toMac.rewrite('C:/Users/Alice/code'), '/Users/alice/code');
});

test('rewrites JSON values and keys', () => {
  const rw = new PathRewriter([{ from: '/Users/a', to: '/home/a' }], 'posix');
  const out = rw.rewriteJson({ projects: { '/Users/a/x': { cwd: '/Users/a/x' } }, list: ['/Users/a/y', 3] });
  assert.deepEqual(out, { projects: { '/home/a/x': { cwd: '/home/a/x' } }, list: ['/home/a/y', 3] });
});

test('embedded mode rewrites paths inside commands', () => {
  const rw = new PathRewriter([{ from: '/Users/a', to: '/home/a' }], 'posix');
  assert.equal(
    rw.rewriteEmbedded('node /Users/a/.claude/hooks/x.js --cfg=/Users/a/c.json'),
    'node /home/a/.claude/hooks/x.js --cfg=/home/a/c.json',
  );
  assert.equal(rw.rewriteEmbedded('PATH=/Users/a/bin:/Users/a/sbin'), 'PATH=/home/a/bin:/home/a/sbin');
  assert.equal(rw.rewriteEmbedded('see /Users/ab/x'), 'see /Users/ab/x');
  // Non-embedded mode leaves prose alone
  assert.equal(rw.rewrite('node /Users/a/x.js'), 'node /Users/a/x.js');
});

test('rewrites TOML strings, including escaped Windows paths', () => {
  const rw = new PathRewriter([{ from: 'C:\\Users\\a', to: '/Users/a' }], 'posix');
  const toml = `model = "o3"\n[projects."C:\\\\Users\\\\a\\\\code"]\ntrust_level = "trusted"\n# C:\\Users\\a comment\n`;
  const out = rw.rewriteToml(toml);
  assert.match(out, /\[projects\."\/Users\/a\/code"\]/);
  assert.match(out, /model = "o3"/);
  assert.match(out, /# C:\\Users\\a comment/);
  const rw2 = new PathRewriter([{ from: '/Users/a', to: 'C:\\Users\\a' }], 'win32');
  assert.equal(rw2.rewriteToml(`[projects."/Users/a/x"]`), `[projects."C:\\\\Users\\\\a\\\\x"]`);
  assert.equal(rw2.rewriteToml(`cwd = '/Users/a/x'`), `cwd = 'C:\\Users\\a\\x'`);
});

test('parseMapping splits on the = before the new path', () => {
  assert.deepEqual(parseMapping('/Users/a/code=/home/a/work'), { from: '/Users/a/code', to: '/home/a/work' });
  assert.deepEqual(parseMapping('C:\\code=D:\\src'), { from: 'C:\\code', to: 'D:\\src' });
  assert.throws(() => parseMapping('nothing'));
});

test('Claude project folder encoding', () => {
  assert.equal(encodeClaudeProjectDir('/Users/a/my.app'), '-Users-a-my-app');
  assert.equal(encodeClaudeProjectDir('C:\\Users\\a\\x'), 'C--Users-a-x');
});

test('sanitizeClaudeJson drops account and caches, keeps projects', () => {
  const { value, removed } = sanitizeClaudeJson({
    oauthAccount: { emailAddress: 'x' },
    primaryApiKey: 'sk-ant-xxx',
    userID: 'u',
    cachedGrowthBookFeatures: {},
    projects: { '/a': {} },
    mcpServers: {},
    theme: 'dark',
  });
  assert.deepEqual(Object.keys(value).sort(), ['mcpServers', 'projects', 'theme']);
  assert.ok(removed.includes('oauthAccount') && removed.includes('primaryApiKey'));
});

test('finds secret-looking TOML keys', () => {
  const hits = findSecretLikeTomlKeys('[mcp_servers.x]\nenv = { GITHUB_TOKEN = "abc", MODE = "x" }\napi_key = "k"\n');
  assert.deepEqual(hits.sort(), ['mcp_servers.x.api_key', 'mcp_servers.x.env.GITHUB_TOKEN']);
});

test('embedded mode rewrites every path when the command itself starts with one', () => {
  const rw = new PathRewriter([{ from: '/old', to: '/new' }], 'posix');
  assert.equal(rw.rewriteEmbedded('/old/hooks/run --config /old/config.json'), '/new/hooks/run --config /new/config.json');
  const win = new PathRewriter([{ from: '/Users/a', to: 'C:\\Users\\a' }], 'win32');
  assert.equal(win.rewriteEmbedded('/Users/a/My Files/x'), 'C:\\Users\\a\\My Files\\x');
});

test('TOML rewrite keeps control-character escapes valid', () => {
  const rw = new PathRewriter([{ from: '/old', to: '/new' }], 'posix');
  assert.equal(rw.rewriteToml('args = "/old/x\\nline2\\t"'), 'args = "/new/x\\nline2\\t"');
});
