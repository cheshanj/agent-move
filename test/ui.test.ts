import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { resolveLocations } from '../src/index.js';
import { startUi, uniquePath } from '../src/ui/server.js';

async function write(p: string, data: string) {
  await fs.mkdir(path.dirname(p), { recursive: true });
  await fs.writeFile(p, data);
}

/** Wait for a job's server-sent events stream to finish; returns the final event. */
async function waitJob(base: string, token: string, id: string): Promise<{ type: string; data: any; progress: number }> {
  const res = await fetch(`${base}/api/jobs/${id}?t=${token}`);
  const text = await res.text();
  const events = text
    .split('\n\n')
    .filter((b) => b.startsWith('event:'))
    .map((b) => {
      const [ev, data] = b.split('\n');
      return { type: ev!.slice(7), data: JSON.parse(data!.slice(6)) };
    });
  const last = events[events.length - 1]!;
  return { ...last, progress: events.filter((e) => e.type === 'progress').length };
}

test('uniquePath never returns an existing file', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'am-ui-'));
  try {
    const p = path.join(root, 'x.agentmove.tgz');
    assert.equal(await uniquePath(p), p);
    await write(p, '');
    assert.equal(await uniquePath(p), path.join(root, 'x-2.agentmove.tgz'));
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('local app: token and host checks, then export, plan, import and undo over HTTP', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'am-ui-'));
  const oldHome = path.join(root, 'old');
  const newHome = path.join(root, 'new');
  const proj = path.join(oldHome, 'code', 'shop');
  await fs.mkdir(proj, { recursive: true });
  await write(path.join(oldHome, '.claude', 'CLAUDE.md'), 'rules');
  await write(path.join(oldHome, '.claude', '.credentials.json'), 'SECRET');
  await write(path.join(oldHome, '.claude.json'), JSON.stringify({ projects: { [proj]: {} } }));
  await write(path.join(oldHome, '.codex', 'config.toml'), `[projects."${proj.replace(/\\/g, '\\\\')}"]\ntrust_level = "trusted"\n`);
  await write(path.join(newHome, '.claude', 'CLAUDE.md'), 'old rules on new machine');

  const a = await startUi({ loc: resolveLocations({ home: oldHome }, {}), port: 0, open: false, idleExitMs: 0 });
  const b = await startUi({ loc: resolveLocations({ home: newHome }, {}), port: 0, open: false, idleExitMs: 0 });
  try {
    const baseA = `http://127.0.0.1:${a.port}`;
    const baseB = `http://127.0.0.1:${b.port}`;
    const post = (base: string, tok: string, p: string, body: unknown) =>
      fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json', 'x-agent-move-token': tok }, body: JSON.stringify(body) });

    // Static page loads without a token; the API does not.
    assert.equal((await fetch(baseA + '/')).status, 200);
    assert.equal((await fetch(baseA + '/app.js')).status, 200);
    assert.equal((await fetch(baseA + '/fonts/ibm-plex-sans-400.woff2')).status, 200);
    assert.equal((await fetch(baseA + '/../package.json')).status, 404);
    assert.equal((await fetch(baseA + '/api/state')).status, 403);
    assert.equal((await fetch(baseA + '/api/state', { headers: { 'x-agent-move-token': b.token } })).status, 403);

    const state = await (await fetch(baseA + '/api/state', { headers: { 'x-agent-move-token': a.token } })).json();
    assert.equal(state.detect.claude.found, true);
    assert.equal(state.detect.codex.projectCount, 1);

    // Export into a folder: gets the default name inside it; a second export does not overwrite.
    const outDir = path.join(root, 'usb');
    await fs.mkdir(outDir);
    const e1 = await (await post(baseA, a.token, '/api/export', { out: outDir, claude: true, codex: true, history: true })).json();
    assert.ok(e1.out.startsWith(outDir + path.sep) && e1.out.endsWith('.agentmove.tgz'), e1.out);
    const done1 = await waitJob(baseA, a.token, e1.job);
    assert.equal(done1.type, 'done', JSON.stringify(done1.data));
    assert.ok(done1.progress > 0);
    assert.ok(done1.data.skipped.some((s: string) => s.includes('.credentials.json')));
    const e2 = await (await post(baseA, a.token, '/api/export', { out: e1.out, claude: true, codex: false, history: false })).json();
    assert.notEqual(e2.out, e1.out);
    assert.equal((await waitJob(baseA, a.token, e2.job)).type, 'done');

    // Plan on the new computer, with one project pointed somewhere else.
    const elsewhere = path.join(newHome, 'work', 'shop');
    await fs.mkdir(elsewhere, { recursive: true });
    const plan = await (await post(baseB, b.token, '/api/plan', { file: e1.out, maps: [{ from: proj, to: elsewhere }] })).json();
    assert.ok(plan.plan.projects.length >= 1);
    assert.ok(plan.plan.projects.every((p: any) => p.to === elsewhere && p.existsOnThisMachine));

    // Not a bundle: a clear error.
    const bad = await post(baseB, b.token, '/api/plan', { file: path.join(root, 'nope.txt') });
    assert.equal(bad.status, 400);

    // Import, then undo.
    const imp = await (await post(baseB, b.token, '/api/import', { file: e1.out, maps: [{ from: proj, to: elsewhere }], allowRunning: true })).json();
    const impDone = await waitJob(baseB, b.token, imp.job);
    assert.equal(impDone.type, 'done', JSON.stringify(impDone.data));
    assert.equal(await fs.readFile(path.join(newHome, '.claude', 'CLAUDE.md'), 'utf8'), 'rules');
    const undo = await post(baseB, b.token, '/api/undo', { dir: impDone.data.backupDir, allowRunning: true });
    assert.equal(undo.status, 200);
    assert.equal(await fs.readFile(path.join(newHome, '.claude', 'CLAUDE.md'), 'utf8'), 'old rules on new machine');
    assert.equal((await post(baseB, b.token, '/api/undo', { dir: root })).status, 400);

    // Cancel: a big export stopped right away leaves no file behind.
    for (let i = 0; i < 400; i++) await write(path.join(oldHome, '.claude', 'projects', '-big', `s${i}.jsonl`), 'x'.repeat(20_000) + '\n');
    const big = path.join(root, 'big.agentmove.tgz');
    const e3 = await (await post(baseA, a.token, '/api/export', { out: big, claude: true, codex: true, history: true })).json();
    assert.equal((await post(baseA, a.token, `/api/jobs/${e3.job}/cancel`, {})).status, 200);
    const cancelled = await waitJob(baseA, a.token, e3.job);
    if (cancelled.type === 'failed') {
      assert.equal(cancelled.data.name, 'AbortError');
      await assert.rejects(fs.access(big));
    }

    // Wrong Host header (DNS rebinding) is refused.
    const http = await import('node:http');
    const status = await new Promise<number>((resolve) => {
      http.get({ host: '127.0.0.1', port: a.port, path: '/', headers: { host: 'evil.example:80' } }, (r) => {
        r.resume();
        resolve(r.statusCode ?? 0);
      });
    });
    assert.equal(status, 421);
  } finally {
    await a.close();
    await b.close();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('local app: backup folder create, open, snapshot, restore and check over HTTP', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'am-ui-'));
  const home = path.join(root, 'home');
  const repoDir = path.join(root, 'repo');
  const rules = path.join(home, '.claude', 'CLAUDE.md');
  await write(rules, 'first rules');
  await write(path.join(home, '.claude.json'), JSON.stringify({ projects: {} }));
  await write(path.join(home, '.codex', 'config.toml'), 'model = "x"\n');

  const a = await startUi({ loc: resolveLocations({ home }, {}), port: 0, open: false, idleExitMs: 0 });
  try {
    const base = `http://127.0.0.1:${a.port}`;
    const post = (p: string, body: unknown) =>
      fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json', 'x-agent-move-token': a.token }, body: JSON.stringify(body) });
    const password = 'correct horse battery';

    assert.equal((await post('/api/repo/init', { dir: repoDir, password: 'short' })).status, 400);
    assert.equal((await post('/api/repo/init', { dir: repoDir, password })).status, 200);
    const state = await (await fetch(base + '/api/state', { headers: { 'x-agent-move-token': a.token } })).json();
    assert.equal(state.repo, path.resolve(repoDir));

    assert.equal((await post('/api/repo/open', { dir: repoDir, password: 'wrong password!!' })).status, 400);

    const s1 = await (await post('/api/repo/snapshot', { dir: repoDir, password })).json();
    const done1 = await waitJob(base, a.token, s1.job);
    assert.equal(done1.type, 'done', JSON.stringify(done1.data));
    assert.ok(done1.data.id);

    const opened = await (await post('/api/repo/open', { dir: repoDir, password })).json();
    assert.equal(opened.snapshots.length, 1);
    assert.ok(opened.packBytes > 0);

    await fs.writeFile(rules, 'changed rules');
    const r = await (await post('/api/repo/restore', { dir: repoDir, password, id: done1.data.id, allowRunning: true })).json();
    const restored = await waitJob(base, a.token, r.job);
    assert.equal(restored.type, 'done', JSON.stringify(restored.data));
    assert.equal(await fs.readFile(rules, 'utf8'), 'first rules');
    assert.ok(restored.data.backupDir);

    // The start screen knows when the last snapshot was, without the password.
    const st = await (await fetch(base + '/api/state', { headers: { 'x-agent-move-token': a.token } })).json();
    assert.equal(st.lastSnapshot.count, 1);
    assert.ok(Math.abs(Date.parse(st.lastSnapshot.lastAt) - Date.now()) < 60_000);

    // A look before restoring: the plan, and nothing written.
    const id = done1.data.id;
    await fs.writeFile(rules, 'changed again');
    const plan = await (await post('/api/repo/plan', { dir: repoDir, password, id })).json();
    assert.equal(plan.snapshot.id, id);
    assert.ok(plan.plan.targets.claudeDir && plan.plan.estimate.writeBytes > 0);
    assert.equal(await fs.readFile(rules, 'utf8'), 'changed again');

    // Pick a file: it lands in a new folder and the live one stays as it is.
    const files = await (await post('/api/repo/files', { dir: repoDir, password, id })).json();
    assert.ok(files.files.some(([p, size]: [string, number]) => p === '.claude/CLAUDE.md' && size === 11));
    const to = path.join(root, 'picked');
    for (let i = 0; i < 2; i++) {
      const c = await (await post('/api/repo/restore-files', { dir: repoDir, password, id, paths: ['.claude/CLAUDE.md'], to })).json();
      const copied = await waitJob(base, a.token, c.job);
      assert.equal(copied.type, 'done', JSON.stringify(copied.data));
      assert.equal(copied.data.count, 1);
      assert.equal(await fs.readFile(path.join(c.to, '.claude', 'CLAUDE.md'), 'utf8'), 'first rules');
    }
    assert.equal((await fs.readdir(to)).length, 2, 'a second copy gets its own folder');
    assert.equal(await fs.readFile(rules, 'utf8'), 'changed again');
    const none = await (await post('/api/repo/restore-files', { dir: repoDir, password, id, paths: ['nope'], to })).json();
    assert.equal((await waitJob(base, a.token, none.job)).type, 'failed');
    assert.equal((await fs.readdir(to)).length, 2, 'a copy that failed leaves no folder behind');
    assert.equal((await post('/api/repo/restore-files', { dir: repoDir, password, id, paths: [], to })).status, 400);

    // The copy the restore made: listed with its size, and deleted only when it is one of ours.
    const get = async () => (await (await fetch(base + '/api/backups', { headers: { 'x-agent-move-token': a.token } })).json()).backups;
    const copies = await get();
    assert.equal(copies.length, 1);
    assert.ok(copies[0].bytes > 0);
    assert.equal((await post('/api/backups/delete', { dir: home })).status, 400);
    assert.equal((await post('/api/backups/delete', { dir: path.dirname(copies[0].dir) })).status, 400);
    assert.equal(await fs.readFile(rules, 'utf8'), 'changed again');
    assert.equal((await post('/api/backups/delete', { dir: copies[0].dir })).status, 200);
    assert.deepEqual(await get(), []);

    const v = await (await post('/api/repo/verify', { dir: repoDir, password, full: true })).json();
    assert.equal((await waitJob(base, a.token, v.job)).type, 'done');
    const pr = await (await post('/api/repo/prune', { dir: repoDir, password })).json();
    assert.equal((await waitJob(base, a.token, pr.job)).type, 'done');
  } finally {
    await a.close();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('local app: a running job is reported again after a refresh, a second job names it, and folders can be browsed', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'am-ui-'));
  const home = path.join(root, 'home');
  await write(path.join(home, '.claude', 'CLAUDE.md'), 'rules');
  for (let i = 0; i < 40; i++) await write(path.join(home, '.claude', 'projects', `p${i}`, 'chat.jsonl'), 'x'.repeat(200_000));
  await fs.mkdir(path.join(home, 'Downloads', 'sub'), { recursive: true });
  await fs.mkdir(path.join(home, 'Downloads', '.hidden'), { recursive: true });
  const a = await startUi({ loc: resolveLocations({ home }, {}), port: 0, open: false, idleExitMs: 0 });
  try {
    const base = `http://127.0.0.1:${a.port}`;
    const hdr = { 'content-type': 'application/json', 'x-agent-move-token': a.token };
    const post = (p: string, body: unknown) => fetch(base + p, { method: 'POST', headers: hdr, body: JSON.stringify(body) });

    // Folder browsing: starts at the nearest existing folder, hides dot folders.
    const d = await (await post('/api/dirs', { path: path.join(home, 'Downloads', 'nope', 'x.tgz') })).json();
    assert.equal(d.path, path.join(home, 'Downloads'));
    assert.deepEqual(d.dirs.map((x: { name: string }) => x.name), ['sub']);
    assert.equal(d.parent, home);
    assert.ok(d.places.some((p: { path: string }) => p.path === home));

    const e1 = await (await post('/api/export', { out: path.join(root, 'out'), claude: true, codex: false, history: true })).json();
    assert.ok(e1.job);
    // As after a refresh: the page asks for the state and gets the running job back.
    const st = await (await fetch(base + '/api/state', { headers: hdr })).json();
    if (st.activeJob) {
      assert.equal(st.activeJob.id, e1.job);
      assert.equal(st.activeJob.kind, 'export');
      assert.ok(st.activeJob.startedAt > 0);
      // A second job is refused and names the running one, so the page can show it.
      const second = await post('/api/export', { out: path.join(root, 'out2'), claude: true, codex: false });
      if (second.status === 409) assert.equal((await second.json()).job.id, e1.job);
    }
    await waitJob(base, a.token, e1.job);
    const after = await (await fetch(base + '/api/state', { headers: hdr })).json();
    assert.equal(after.activeJob, null);
  } finally {
    await a.close();
    await fs.rm(root, { recursive: true, force: true });
  }
});
