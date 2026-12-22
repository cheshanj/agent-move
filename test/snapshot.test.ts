// Snapshots: a repository that stores only what changed, restores through the normal import,
// survives interruptions and reports damage precisely.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import { rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  exportFromSnapshot,
  importBundle,
  initRepo,
  listSnapshots,
  openRepo,
  prune,
  resolveLocations,
  restorePaths,
  restoreSnapshot,
  snapshotsToKeep,
  takeSnapshot,
  verify,
  changeRepoPassword,
  RepoBusyError,
  RepoPasswordError,
} from '../src/index.js';
import { Chunker } from '../src/snapshot/chunker.js';
import { readSnapshot } from '../src/snapshot/snapshot.js';
import { Repo } from '../src/snapshot/repo.js';
import { mapLimit } from '../src/fsutil.js';

const PW = 'correct horse battery staple';
const SMALL = { chunker: { min: 1024, bits: 12, max: 16 * 1024 }, packSize: 64 * 1024, kdf: { N: 1 << 14, r: 8, p: 1 } };
const importOpts = { maps: [], dryRun: false, allowRunning: true, backup: true, claude: true, codex: true };

async function write(p: string, data: string | Buffer) {
  await fs.mkdir(path.dirname(p), { recursive: true });
  await fs.writeFile(p, data);
}
const tmp = () => fs.mkdtemp(path.join(os.tmpdir(), 'am-snap-'));

function rand(n: number, seed: string): Buffer {
  const out: Buffer[] = [];
  let i = 0;
  let len = 0;
  while (len < n) {
    const b = crypto.createHash('sha256').update(`${seed}:${i++}`).digest();
    out.push(b);
    len += b.length;
  }
  return Buffer.concat(out).subarray(0, n);
}

async function machine(root: string) {
  const home = path.join(root, 'old');
  await write(path.join(home, '.claude', 'CLAUDE.md'), '# memory v1\n');
  await write(path.join(home, '.claude', 'settings.json'), JSON.stringify({ mcpServers: { x: { command: 'x', env: { X_API_KEY: 'mcp-secret-1' } } } }, null, 2));
  await write(path.join(home, '.claude', '.credentials.json'), '{"claudeAiOauth":{"accessToken":"login-token-1"}}');
  await write(path.join(home, '.claude', 'projects', '-home-me-app', 's1.jsonl'), rand(200 * 1024, 'chat').toString('base64') + '\n');
  await write(path.join(home, '.claude.json'), JSON.stringify({ theme: 'dark', projects: { [path.join(home, 'app')]: {} } }));
  await write(path.join(home, '.codex', 'config.toml'), 'model = "gpt-5"\n');
  await write(path.join(home, '.codex', 'auth.json'), '{"tokens":{"access_token":"codex-login-2"}}');
  await write(path.join(home, '.gitconfig'), '[user]\n\tname = Me\n');
  return home;
}

test('the chunker cuts at the same places after an insert, so most pieces are shared', () => {
  const p = SMALL.chunker;
  const cut = (b: Buffer, step: number) => {
    const c = new Chunker(p);
    const out: Buffer[] = [];
    for (let i = 0; i < b.length; i += step) out.push(...c.push(b.subarray(i, i + step)));
    const last = c.end();
    if (last) out.push(last);
    return out;
  };
  const a = rand(400 * 1024, 'x');
  const pa = cut(a, 7000);
  assert.deepEqual(Buffer.concat(pa), a);
  assert.deepEqual(cut(a, 1 << 20).map((x) => x.length), pa.map((x) => x.length), 'cut points do not depend on read sizes');
  assert.ok(pa.every((x, i) => x.length <= p.max && (i === pa.length - 1 || x.length >= p.min)));
  const b = Buffer.concat([a.subarray(0, 1000), Buffer.from('inserted line\n'), a.subarray(1000)]);
  const hs = new Set(pa.map((x) => crypto.createHash('sha256').update(x).digest('hex')));
  const pb = cut(b, 4096);
  const shared = pb.filter((x) => hs.has(crypto.createHash('sha256').update(x).digest('hex'))).length;
  assert.ok(shared >= pb.length - 2, `only the first piece or two change (${shared}/${pb.length} shared)`);
});

test('snapshot, change, snapshot again, and restore either one through import', async () => {
  const root = await tmp();
  try {
    const old = await machine(root);
    const repoDir = path.join(root, 'repo');
    await initRepo(repoDir, PW, SMALL);
    const loc = resolveLocations({ home: old }, {});
    const s1 = await takeSnapshot(repoDir, loc, { password: PW });
    assert.ok(s1.stats.files > 5);
    await write(path.join(old, '.claude', 'CLAUDE.md'), '# memory v2\n');
    const s2 = await takeSnapshot(repoDir, loc, { password: PW });
    assert.ok(s2.stats.unchangedFiles >= 1, 'unchanged files are not read again');
    assert.ok(s2.stats.newBytes < s1.stats.newBytes / 4, `second snapshot adds little (${s2.stats.newBytes} vs ${s1.stats.newBytes})`);
    assert.deepEqual((await listSnapshots(await openRepo(repoDir, PW))).map((s) => s.id), [s1.id, s2.id]);

    // Nothing readable in the backup folder.
    for (const f of await walkFiles(repoDir)) {
      const t = (await fs.readFile(f)).toString('latin1');
      for (const secret of ['mcp-secret-1', 'login-token-1', 'codex-login-2', 'memory v1', 'gpt-5']) assert.ok(!t.includes(secret), `${secret} readable in ${f}`);
    }

    const home = path.join(root, 'new');
    const r = await restoreSnapshot(repoDir, s1.id.slice(0, 20), resolveLocations({ home }, {}), { ...importOpts, password: PW });
    assert.equal(r.snapshot.id, s1.id);
    assert.equal(await fs.readFile(path.join(home, '.claude', 'CLAUDE.md'), 'utf8'), '# memory v1\n');
    assert.match(await fs.readFile(path.join(home, '.claude', 'settings.json'), 'utf8'), /mcp-secret-1/);
    assert.match(await fs.readFile(path.join(home, '.claude', '.credentials.json'), 'utf8'), /login-token-1/);
    assert.match(await fs.readFile(path.join(home, '.codex', 'auth.json'), 'utf8'), /codex-login-2/);
    assert.equal(await fs.readFile(path.join(home, '.claude', 'projects', '-home-me-app', 's1.jsonl'), 'utf8'), await fs.readFile(path.join(old, '.claude', 'projects', '-home-me-app', 's1.jsonl'), 'utf8'));
    // Project paths point at the new home folder.
    const cj = JSON.parse(await fs.readFile(path.join(home, '.claude.json'), 'utf8'));
    const newProj = path.join(home, 'app');
    // Claude Code keys projects with forward slashes on Windows.
    assert.deepEqual(Object.keys(cj.projects), [process.platform === 'win32' ? newProj.replace(/\\/g, '/') : newProj]);

    const r2 = await restoreSnapshot(repoDir, 'latest', resolveLocations({ home }, {}), { ...importOpts, password: PW });
    assert.equal(await fs.readFile(path.join(home, '.claude', 'CLAUDE.md'), 'utf8'), '# memory v2\n');
    assert.ok(r2.backupDir, 'the earlier files were backed up, so undo works');

    await assert.rejects(openRepo(repoDir, 'the wrong password!'), RepoPasswordError);
    await changeRepoPassword(repoDir, PW, 'a brand new long password');
    await openRepo(repoDir, 'a brand new long password');
    await assert.rejects(openRepo(repoDir, PW), RepoPasswordError);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('a small change to a large chat file adds only a few pieces', async () => {
  const root = await tmp();
  try {
    const old = await machine(root);
    const big = path.join(old, '.codex', 'sessions', '2026', 'rollout.jsonl');
    const data = rand(2 * 1024 * 1024, 'big');
    await write(big, data);
    const repoDir = path.join(root, 'repo');
    await initRepo(repoDir, PW, SMALL);
    const loc = resolveLocations({ home: old }, {});
    await takeSnapshot(repoDir, loc, { password: PW });
    await write(big, Buffer.concat([data.subarray(0, 1_000_000), Buffer.from('{"new":"line"}\n'), data.subarray(1_000_000)]));
    const s2 = await takeSnapshot(repoDir, loc, { password: PW });
    assert.ok(s2.stats.newBytes < 100 * 1024, `added ${s2.stats.newBytes} bytes for a 15-byte change`);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('a snapshot becomes a bundle file, and single files come back with their keys', async () => {
  const root = await tmp();
  try {
    const old = await machine(root);
    const repoDir = path.join(root, 'repo');
    await initRepo(repoDir, PW, SMALL);
    await takeSnapshot(repoDir, resolveLocations({ home: old }, {}), { password: PW });
    const out = path.join(root, 'b.tgz');
    await exportFromSnapshot(repoDir, undefined, out, { password: PW });
    const home = path.join(root, 'new');
    await importBundle(out, resolveLocations({ home }, {}), { ...importOpts, vaultPassword: PW });
    assert.equal(await fs.readFile(path.join(home, '.claude', 'CLAUDE.md'), 'utf8'), '# memory v1\n');
    assert.match(await fs.readFile(path.join(home, '.claude', 'settings.json'), 'utf8'), /mcp-secret-1/);

    const to = path.join(root, 'picked');
    const r = await restorePaths(repoDir, 'latest', ['~/.claude/settings.json', '.codex'], to, { password: PW });
    assert.ok(r.written.includes('.claude/settings.json') && r.written.includes('.codex/config.toml') && r.written.includes('.codex/auth.json'));
    assert.match(await fs.readFile(path.join(to, '.claude', 'settings.json'), 'utf8'), /mcp-secret-1/);
    await assert.rejects(restorePaths(repoDir, 'latest', ['.nothing-here'], to, { password: PW }), /Nothing in snapshot/);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('the keep rule keeps the newest per day, week and month, per computer', () => {
  const s = (id: string, at: string, hostId = 'a') => ({ id, createdAt: at, hostId });
  const snaps = [
    s('1', '2026-10-01T10:00:00Z'),
    s('2', '2026-10-20T10:00:00Z'),
    s('3', '2026-11-28T09:00:00Z'),
    s('4', '2026-11-30T09:00:00Z'),
    s('5', '2026-11-30T18:00:00Z'),
    s('6', '2026-12-01T09:00:00Z'),
    s('b', '2026-10-01T10:00:00Z', 'b'),
  ];
  assert.deepEqual([...snapshotsToKeep(snaps, { daily: 2, weekly: 0, monthly: 0 })].sort(), ['5', '6', 'b']);
  assert.deepEqual([...snapshotsToKeep(snaps, { daily: 1, weekly: 0, monthly: 3 })].sort(), ['2', '5', '6', 'b']);
});

test('cleanup removes old snapshots in two phases and the rest still restores', async () => {
  const root = await tmp();
  try {
    const old = await machine(root);
    const repoDir = path.join(root, 'repo');
    await initRepo(repoDir, PW, SMALL);
    const loc = resolveLocations({ home: old }, {});
    const chat = path.join(old, '.claude', 'projects', '-home-me-app', 's1.jsonl');
    for (let i = 0; i < 3; i++) {
      await write(chat, rand(150 * 1024, `chat-${i}`).toString('base64') + '\n');
      await takeSnapshot(repoDir, loc, { password: PW });
    }
    const before = await dirSize(path.join(repoDir, 'packs'));
    const keep = { daily: 1, weekly: 0, monthly: 0 };
    // A cancelled cleanup stops before deleting anything.
    const stop = new AbortController();
    stop.abort();
    await assert.rejects(prune(repoDir, { password: PW, keep, graceMs: 0, signal: stop.signal }), { name: 'AbortError' });
    assert.equal((await listSnapshots(await openRepo(repoDir, PW))).length, 3);
    const p1 = await prune(repoDir, { password: PW, keep, graceMs: 0 });
    assert.equal(p1.forgotten.length, 2);
    assert.equal(p1.packsDeleted, 0, 'phase one only marks');
    assert.ok(p1.packsMarked > 0);
    const p2 = await prune(repoDir, { password: PW, keep, graceMs: 0 });
    assert.ok(p2.packsDeleted > 0 && p2.bytesFreed > 0);
    assert.ok((await dirSize(path.join(repoDir, 'packs'))) < before);
    const v = await verify(repoDir, { password: PW, full: true });
    assert.ok(v.ok, JSON.stringify(v));
    const home = path.join(root, 'new');
    await restoreSnapshot(repoDir, 'latest', resolveLocations({ home }, {}), { ...importOpts, password: PW });
    assert.equal(await fs.readFile(path.join(home, '.claude', 'projects', '-home-me-app', 's1.jsonl'), 'utf8'), await fs.readFile(chat, 'utf8'));

    // A grace period keeps marked packs for a later run.
    await write(chat, 'short now');
    await takeSnapshot(repoDir, loc, { password: PW });
    const p3 = await prune(repoDir, { password: PW, keep, graceMs: 3600_000 });
    assert.ok(p3.packsMarked > 0);
    const p4 = await prune(repoDir, { password: PW, keep, graceMs: 3600_000 });
    assert.equal(p4.packsDeleted, 0);
    assert.ok((await verify(repoDir, { password: PW, full: true })).ok);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('an interrupted snapshot leaves earlier ones intact, and cleanup removes its leftovers', async () => {
  const root = await tmp();
  try {
    const old = await machine(root);
    await write(path.join(old, '.codex', 'sessions', 'big.jsonl'), rand(600 * 1024, 'big'));
    const repoDir = path.join(root, 'repo');
    await initRepo(repoDir, PW, SMALL);
    const loc = resolveLocations({ home: old }, {});
    const s1 = await takeSnapshot(repoDir, loc, { password: PW });
    await write(path.join(old, '.codex', 'sessions', 'big.jsonl'), rand(600 * 1024, 'big2'));
    const packsBefore = (await (await openRepo(repoDir, PW)).listPacks()).map((p) => p.name).sort();
    // Fail after the new packs are written but before the index and snapshot are.
    const orig = Repo.prototype.writeIndex;
    Repo.prototype.writeIndex = async () => {
      throw new Error('disk unplugged');
    };
    try {
      await assert.rejects(takeSnapshot(repoDir, loc, { password: PW }), /disk unplugged/);
    } finally {
      Repo.prototype.writeIndex = orig;
    }
    assert.deepEqual((await (await openRepo(repoDir, PW)).listPacks()).map((p) => p.name).sort(), packsBefore, 'its packs were removed');
    // A cancel before anything is written.
    const ac = new AbortController();
    await assert.rejects(takeSnapshot(repoDir, loc, { password: PW, signal: ac.signal, onProgress: (e) => { if (e.phase === 'pack') ac.abort(); } }));
    assert.deepEqual((await listSnapshots(await openRepo(repoDir, PW))).map((s) => s.id), [s1.id]);
    // A crash (no cleanup at all): a pack nobody lists and a half-written temporary file.
    const stray = path.join(repoDir, 'packs', 'ab', `ab${'0'.repeat(30)}.pack`);
    await write(stray, rand(5000, 'stray'));
    await write(path.join(repoDir, 'index', 'x.idx.123-abcd.tmp'), 'half');
    const hour = new Date(Date.now() - 2 * 3600_000);
    await fs.utimes(path.join(repoDir, 'index', 'x.idx.123-abcd.tmp'), hour, hour);
    assert.ok((await verify(repoDir, { password: PW, full: true })).ok);
    await takeSnapshot(repoDir, loc, { password: PW });
    await prune(repoDir, { password: PW, graceMs: 0 });
    await assert.rejects(fs.stat(stray));
    await assert.rejects(fs.stat(path.join(repoDir, 'index', 'x.idx.123-abcd.tmp')));
    assert.ok((await verify(repoDir, { password: PW, full: true })).ok);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('verify names the snapshots and files that damage affects; a damaged restore changes nothing', async () => {
  const root = await tmp();
  try {
    const old = await machine(root);
    const repoDir = path.join(root, 'repo');
    await initRepo(repoDir, PW, SMALL);
    const loc = resolveLocations({ home: old }, {});
    const s1 = await takeSnapshot(repoDir, loc, { password: PW });
    const repo = await openRepo(repoDir, PW);
    const ix = await repo.loadIndex();
    // The pack holding a piece of the chat file.
    const doc = await readSnapshot(repo, s1.id);
    const chat = doc.entries.find((e) => e.path.endsWith('s1.jsonl'))!;
    const at = ix.pieces.get(chat.pieces[0]!)!;
    const packFile = repo.packPath(at.pack);
    const buf = await fs.readFile(packFile);
    buf[at.offset + 20] ^= 0xff;
    await fs.writeFile(packFile, buf);

    assert.ok((await verify(repoDir, { password: PW })).ok, 'a quick check does not read the data');
    const v = await verify(repoDir, { password: PW, full: true });
    assert.equal(v.ok, false);
    assert.ok(v.damagedPieces >= 1);
    assert.equal(v.problems[0]!.snapshot, s1.id);
    assert.ok(v.problems[0]!.files.includes('.claude/projects/-home-me-app/s1.jsonl'));

    const home = path.join(root, 'new');
    await write(path.join(home, '.claude', 'CLAUDE.md'), 'mine');
    await assert.rejects(restoreSnapshot(repoDir, 'latest', resolveLocations({ home }, {}), { ...importOpts, password: PW }), /damaged/);
    assert.equal(await fs.readFile(path.join(home, '.claude', 'CLAUDE.md'), 'utf8'), 'mine');
    assert.deepEqual((await fs.readdir(home)).sort(), ['.claude'], 'no unpack folder left behind');

    // A missing pack and a damaged index file are reported, not a crash.
    await fs.rm(packFile);
    const q = await verify(repoDir, { password: PW });
    assert.deepEqual(q.missingPacks, [at.pack]);
    assert.ok(q.problems.length);
    const idx = (await fs.readdir(path.join(repoDir, 'index')))[0]!;
    await fs.writeFile(path.join(repoDir, 'index', idx), 'garbage');
    const q2 = await verify(repoDir, { password: PW });
    assert.equal(q2.unreadableIndexes.length, 1);
    assert.equal(q2.ok, false);
    await assert.rejects(prune(repoDir, { password: PW, graceMs: 0 }), /can't be read/);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('cleanup waits for a running snapshot; dead locks are cleared', async () => {
  const root = await tmp();
  try {
    const old = await machine(root);
    const repoDir = path.join(root, 'repo');
    await initRepo(repoDir, PW, SMALL);
    const repo = await openRepo(repoDir, PW);
    const release = await repo.lock('exclusive', 'a cleanup');
    await assert.rejects(takeSnapshot(repoDir, resolveLocations({ home: old }, {}), { password: PW }), RepoBusyError);
    await release();
    const shared = await repo.lock('shared', 'a snapshot');
    await assert.rejects(prune(repoDir, { password: PW }), RepoBusyError);
    await shared();
    await write(path.join(repoDir, 'locks', 'dead.lock'), JSON.stringify({ pid: 2 ** 22 + 12345, host: os.hostname(), kind: 'exclusive', what: 'x', startedAt: '' }));
    await takeSnapshot(repoDir, resolveLocations({ home: old }, {}), { password: PW });
    assert.deepEqual(await fs.readdir(path.join(repoDir, 'locks')), []);
    await assert.rejects(initRepo(repoDir, PW), /already holds/);
    await assert.rejects(initRepo(path.join(old, '.claude'), PW), /isn't empty/);
    const inside = path.join(old, '.codex', 'repo');
    await initRepo(inside, PW, SMALL);
    await assert.rejects(takeSnapshot(inside, resolveLocations({ home: old }, {}), { password: PW }), /can't be inside/);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

async function walkFiles(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const e of await fs.readdir(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...(await walkFiles(p)));
    else out.push(p);
  }
  return out;
}

async function dirSize(dir: string): Promise<number> {
  let n = 0;
  for (const f of await walkFiles(dir)) n += (await fs.stat(f)).size;
  return n;
}

test('review fixes: old snapshots after a password change, script modes, links in the output folder, safe prune stop', async () => {
  const root = await tmp();
  try {
    const old = await machine(root);
    const hook = path.join(old, '.claude', 'hooks', 'run.sh');
    await write(hook, '#!/bin/sh\necho hi\n');
    await fs.chmod(hook, 0o755);
    const repoDir = path.join(root, 'repo');
    await initRepo(repoDir, PW, SMALL);
    const loc = resolveLocations({ home: old }, {});
    const s1 = await takeSnapshot(repoDir, loc, { password: PW });
    const PW2 = 'another long password here';
    await changeRepoPassword(repoDir, PW, PW2);

    // A snapshot from before the change still restores, sign-ins included.
    const home = path.join(root, 'new');
    await restoreSnapshot(repoDir, s1.id, resolveLocations({ home }, {}), { ...importOpts, password: PW2 });
    assert.match(await fs.readFile(path.join(home, '.claude', '.credentials.json'), 'utf8'), /login-token-1/);
    if (process.platform !== 'win32') assert.equal((await fs.stat(path.join(home, '.claude', 'hooks', 'run.sh'))).mode & 0o777, 0o755);
    const picked = await restorePaths(repoDir, s1.id, ['.claude/settings.json'], path.join(root, 'p'), { password: PW2 });
    assert.deepEqual(picked.written, ['.claude/settings.json']);
    // A bundle made from it opens with the current password.
    const out = path.join(root, 'b.tgz');
    await exportFromSnapshot(repoDir, s1.id, out, { password: PW2 });
    const home2 = path.join(root, 'new2');
    await importBundle(out, resolveLocations({ home: home2 }, {}), { ...importOpts, vaultPassword: PW2 });
    assert.match(await fs.readFile(path.join(home2, '.codex', 'auth.json'), 'utf8'), /codex-login-2/);

    // A link inside the output folder is refused, and nothing goes through it.
    const outDir = path.join(root, 'out');
    const live = path.join(root, 'live-claude');
    await fs.mkdir(live, { recursive: true });
    await fs.mkdir(outDir, { recursive: true });
    await fs.symlink(live, path.join(outDir, '.claude'), 'junction');
    await assert.rejects(restorePaths(repoDir, s1.id, ['.claude'], outDir, { password: PW2 }), /link/);
    assert.deepEqual(await fs.readdir(live), []);

    // Cleanup that stops on a damaged index removes no snapshots.
    await takeSnapshot(repoDir, loc, { password: PW2 });
    const idx = (await fs.readdir(path.join(repoDir, 'index')))[0]!;
    await fs.writeFile(path.join(repoDir, 'index', idx), 'garbage');
    await assert.rejects(prune(repoDir, { password: PW2, keep: { daily: 0, weekly: 0, monthly: 0 }, graceMs: 0 }), /can't be read/);
    assert.equal((await fs.readdir(path.join(repoDir, 'snapshots'))).length, 2);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('a file deleted while a snapshot runs is left out without an error', async () => {
  const root = await tmp();
  try {
    const old = await machine(root);
    const gone = path.join(old, '.codex', 'plugins', 'cache', 'tmp.bin');
    await write(gone, rand(50_000, 'gone'));
    const repoDir = path.join(root, 'repo');
    await initRepo(repoDir, PW, SMALL);
    let deleted = false;
    const res = await takeSnapshot(repoDir, resolveLocations({ home: old }, {}), {
      password: PW,
      onProgress: (e) => {
        if (e.phase === 'pack' && !deleted) {
          deleted = true;
          rmSync(gone);
        }
      },
    });
    assert.ok(deleted);
    assert.ok(!res.warnings.some((w) => w.includes('could not be read')), res.warnings.join('\n'));
    assert.ok(res.skipped.some((s) => s.includes('deleted while reading')));
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('a backup drive that fails while saving stops the snapshot, and nothing half-saved is left', async () => {
  const root = await tmp();
  const real = Repo.prototype.writePack;
  try {
    const home = await machine(root);
    const repoDir = path.join(root, 'repo');
    await initRepo(repoDir, PW, SMALL);
    const loc = resolveLocations({ home }, {});
    let n = 0;
    Repo.prototype.writePack = async function (...a) {
      if (++n === 2) throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' });
      return real.apply(this, a);
    };
    // Not reported as a chat that couldn't be read: the whole snapshot fails.
    await assert.rejects(takeSnapshot(repoDir, loc, { password: PW }), /no space left/);
    assert.ok(n >= 2);
    assert.deepEqual((await walkFiles(repoDir)).filter((f) => /\.(pack|snap|idx|lock|tmp)$/.test(f)), []);
    Repo.prototype.writePack = real;
    await takeSnapshot(repoDir, loc, { password: PW });
    assert.equal((await verify(repoDir, { password: PW, full: true })).ok, true);
  } finally {
    Repo.prototype.writePack = real;
    rmSync(root, { recursive: true, force: true });
  }
});

test('mapLimit keeps order and the limit, and rejects only after running work has settled', async () => {
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
  let now = 0;
  let most = 0;
  const out = await mapLimit([5, 1, 3, 2, 4], 2, async (x) => {
    most = Math.max(most, ++now);
    await wait(x);
    now--;
    return x * 2;
  });
  assert.deepEqual(out, [10, 2, 6, 4, 8]);
  assert.equal(most, 2);
  let finished = 0;
  let started = 0;
  await assert.rejects(
    mapLimit([0, 1, 2, 3, 4, 5], 2, async (x) => {
      started++;
      if (x === 0) throw new Error('stop');
      await wait(20);
      finished++;
    }),
    /stop/,
  );
  assert.equal(started, 2);
  assert.equal(finished, 1);
});
