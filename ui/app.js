import { ic } from './icons.js';

/* ---------- plumbing ---------- */
const $ = (s, root = document) => root.querySelector(s);
const esc = (t) => String(t ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

let token = '';
{
  const m = /[#&]t=([\w-]+)/.exec(location.hash);
  try {
    if (m) sessionStorage.setItem('am-token', m[1]);
    token = m ? m[1] : sessionStorage.getItem('am-token') || '';
  } catch {
    token = m ? m[1] : '';
  }
  if (m) history.replaceState(null, '', location.pathname);
}

async function api(path, body) {
  const res = await fetch(path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'x-agent-move-token': token, ...(body instanceof Blob ? {} : { 'content-type': 'application/json' }) },
    body: body === undefined ? undefined : body instanceof Blob ? body : JSON.stringify(body),
  });
  let data = {};
  try {
    data = await res.json();
  } catch {
    /* empty */
  }
  if (!res.ok) {
    const err = new Error(data.error || `Request failed (${res.status}).`);
    err.busyJob = data.job;
    // Something else is already running: show it, so it can be watched or cancelled.
    if (res.status === 409 && data.job) setTimeout(() => attachJob(data.job), 0);
    throw err;
  }
  return data;
}

function follow(jobId, onProgress) {
  return new Promise((resolve, reject) => {
    const es = new EventSource(`/api/jobs/${jobId}?t=${encodeURIComponent(token)}`);
    es.addEventListener('progress', (e) => onProgress(JSON.parse(e.data)));
    es.addEventListener('done', (e) => { es.close(); resolve(JSON.parse(e.data)); });
    es.addEventListener('failed', (e) => {
      es.close();
      const d = JSON.parse(e.data);
      const err = new Error(d.message);
      err.name = d.name || 'Error';
      err.running = d.running;
      err.needed = d.needed;
      err.free = d.free;
      reject(err);
    });
    es.onerror = () => { if (es.readyState === EventSource.CLOSED) reject(new Error('Lost contact with agent-move.')); };
  });
}

/* ---------- formatting ---------- */
const OS = { darwin: 'macOS', win32: 'Windows', linux: 'Linux' };
const mb = (b) => (b >= 1e9 ? `${(b / 1e9).toFixed(1)} GB` : b >= 1e5 ? `${(b / 1e6).toFixed(1)} MB` : `${b > 0 ? Math.max(1, Math.round(b / 1e3)) : 0} kB`);
const n = (x) => Number(x || 0).toLocaleString();
const plural = (k, one, many = one + 's') => `${n(k)} ${k === 1 ? one : many}`;
function tilde(p, home = S.state?.home) {
  if (!p || !home) return p ?? '';
  if (p === home) return '~';
  for (const sep of ['/', '\\']) if (p.startsWith(home + sep)) return '~' + sep + p.slice(home.length + 1);
  return p;
}
const revealLabel = () => (S.state?.platform === 'darwin' ? 'Show in Finder' : S.state?.platform === 'win32' ? 'Show in Explorer' : 'Show in folder');
const when = (iso) => {
  try {
    return new Date(iso).toLocaleString(undefined, { day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit' });
  } catch {
    return iso;
  }
};

/** "just now", "3 hours ago", "5 days ago". */
const ago = (iso) => {
  const min = Math.max(0, (Date.now() - Date.parse(iso)) / 60000);
  if (min < 2) return 'just now';
  if (min < 60) return `${Math.floor(min)} minutes ago`;
  if (min < 48 * 60) return `${plural(Math.floor(min / 60), 'hour')} ago`;
  return `${plural(Math.floor(min / 1440), 'day')} ago`;
};

/* ---------- state ---------- */
const S = {
  screen: 'home',
  state: null,
  error: null,
  exp: { claude: true, codex: true, history: true, secrets: 'leave', password: '', password2: '', generated: false, logins: true, secretFiles: false, dev: true, out: '' },
  run: null,
  expResult: null,
  imp: { file: '', label: '', isUpload: false, plan: null, rows: [], busy: false, installExtensions: true },
  impResult: null,
  undo: null,
  info: null,
  bk: { dir: '', password: '', password2: '', creating: false, snaps: null, packBytes: 0, busy: false, opening: null, result: null, running: null },
  files: null,
  save: null,
  newPw: { a: '', b: '', busy: false },
  copies: null,
  show: {},
  pick: null,
};

const FLOWS = {
  backup: ['Open the backup folder', 'Snapshots'],
  export: ['Choose what to move', 'Save the file', 'Copy it over'],
  import: ['Open the file', 'Check project folders', 'Finish'],
};
const SCREEN_STEP = {
  home: [null, 0], jobRun: [null, 0], exportPick: ['export', 0], exportRun: ['export', 1], exportDone: ['export', 2],
  backup: ['backup', 0], backupList: ['backup', 1], backupRun: ['backup', 1], backupFiles: ['backup', 1], backupSave: ['backup', 1], backupPassword: ['backup', 1],
  importOpen: ['import', 0], importReview: ['import', 1], importRun: ['import', 1], importDone: ['import', 2],
};

/** Screens that come and go on their own: the browser's Back button never returns to them. */
const PASSING = ['jobRun', 'exportRun', 'importRun', 'backupRun', 'closed'];
const jobShowing = () => PASSING.includes(S.screen);
/** Whether a screen still has what it shows, when Back or Forward asks for it. */
const canShow = (screen) =>
  ({ exportDone: !!S.expResult, importReview: !!S.imp.plan, importDone: !!S.impResult, backupList: !!S.bk.snaps, backupFiles: !!S.files, backupSave: !!S.save && !!S.bk.snaps, backupPassword: !!S.bk.snaps })[screen] ?? (!!views[screen] && !PASSING.includes(screen));

function go(screen) {
  if (!PASSING.includes(screen) && history.state?.screen !== screen) history.pushState({ screen }, '');
  S.screen = screen;
  S.error = null;
  S.info = null;
  render();
  $('.main')?.scrollTo?.(0, 0);
  window.scrollTo(0, 0);
}

/* ---------- theme ---------- */
let theme = 'system';
try {
  theme = localStorage.getItem('am-theme') || 'system';
} catch {
  /* private window */
}
function applyTheme() {
  if (theme === 'system') document.documentElement.removeAttribute('data-theme');
  else document.documentElement.setAttribute('data-theme', theme);
  document.querySelectorAll('[data-theme-set]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.themeSet === theme)));
}
function themeSwitch() {
  return `<div class="theme" role="group" aria-label="Appearance">${[
    ['system', 'System', 'system'],
    ['light', 'Light', 'sun'],
    ['dark', 'Dark', 'moon'],
  ]
    .map(([k, l, i]) => `<button type="button" data-theme-set="${k}" aria-pressed="${k === theme}">${ic(i)}<span>${l}</span></button>`)
    .join('')}</div>`;
}

/* ---------- pieces ---------- */
function rail() {
  const [flow, step] = (S.screen === 'importReview' && S.imp.snapshot ? SCREEN_STEP.backupList : SCREEN_STEP[S.screen]) ?? [null, 0];
  const items = flow ? FLOWS[flow] : ['Pick a direction'];
  $('#steps').innerHTML = items
    .map((t, i) => `<li class="${!flow ? 'now' : i < step ? 'done' : i === step ? 'now' : ''}">${esc(t)}</li>`)
    .join('');
  if (S.state) $('#version').textContent = `v${S.state.version}`;
}

const flowDiagram = (here) => `
  <div class="flow" role="img" aria-label="Pack on the old computer, copy the file over, open it on the new computer">
    <div class="node ${here === 'old' ? 'here' : ''}">${ic('export')}<b>Old computer</b><span>Pack into one file</span></div>
    <div class="link"><span>1</span><i></i></div>
    <div class="node ${here === 'file' ? 'here' : ''}">${ic('bundle')}<b>.agentmove.tgz</b><span>USB drive, AirDrop or a private cloud folder</span></div>
    <div class="link"><span>2</span><i></i></div>
    <div class="node ${here === 'new' ? 'here' : ''}">${ic('import')}<b>New computer</b><span>Open, check folders, sign in</span></div>
  </div>`;

const errorNote = () =>
  (S.info ? `<div class="note" role="status">${ic('undo')}<span>${esc(S.info)}</span></div>` : '') +
  (S.error ? `<div class="note bad" role="alert">${ic('alert')}<span><b>That didn't work.</b> ${esc(S.error)}</span></div>` : '');

const TOOLNAME = { claude: 'Claude Code', codex: 'Codex' };
function runningNote(running, forImport) {
  if (!running?.length) return '';
  const names = [...new Set(running.map((r) => TOOLNAME[r.tool] || r.tool))];
  const verb = names.length > 1 ? 'are' : 'is';
  const short = (c) => (c.length > 90 ? c.slice(0, 87) + '…' : c);
  return `<div class="note warn">${ic('alert')}<span><b>${esc(names.join(' and '))} ${verb} running on this computer.</b> ${
    forImport
      ? `Close every window and terminal using ${names.length > 1 ? 'them' : 'it'} before importing, or ${names.length > 1 ? 'they' : 'it'} may overwrite the imported files.`
      : `Close ${names.length > 1 ? 'them' : 'it'} before you import here.`
  }<ul class="left-out">${running.map((r) => `<li title="${esc(r.command)}">${esc(short(r.command))} (pid ${r.pid})</li>`).join('')}</ul></span></div>`;
}

const CANCEL_NOTES = {
  export: 'Cancelling removes the half-written file. Nothing else is touched.',
  import: 'Cancelling puts your current files back as they were.',
  restore: 'Cancelling puts your current files back as they were.',
  snapshot: 'Cancelling stops safely. Earlier snapshots are not touched.',
  verify: 'Cancelling only stops the check.',
  prune: 'Cancelling stops before anything is deleted, or after the step it is on.',
  files: 'Cancelling removes the files copied so far. Nothing else is touched.',
  save: 'Cancelling removes the half-written file. Nothing else is touched.',
};
function cancelRow() {
  if (S.run?.kind && S.screen === 'jobRun') {
    return `<div class="actions"><button class="btn" type="button" id="cancel-job" ${S.run?.cancelling || !S.run?.job ? 'disabled' : ''}>${S.run?.cancelling ? 'Cancelling…' : 'Cancel'}</button>
    <span class="num">${esc(CANCEL_NOTES[S.run.kind] || 'Cancelling stops safely.')}</span></div>`;
  }
  return `<div class="actions"><button class="btn" type="button" id="cancel-job" ${S.run?.cancelling || !S.run?.job ? 'disabled' : ''}>${S.run?.cancelling ? 'Cancelling…' : 'Cancel'}</button>
    <span class="num">${S.screen === 'exportRun' ? 'Cancelling removes the half-written file. Nothing else is touched.' : S.screen === 'backupRun' ? S.run?.cancelNote || 'Cancelling stops safely. Nothing already saved is lost.' : 'Cancelling puts your current files back as they were.'}</span></div>`;
}

/** A password box with a Show button. */
function pwBox(id, value, placeholder, autocomplete) {
  return `<div class="path">${ic('key')}<input id="${id}" type="${S.show[id] ? 'text' : 'password'}" value="${esc(value)}" placeholder="${esc(placeholder)}" aria-label="${esc(placeholder)}" autocomplete="${autocomplete}" spellcheck="false" autocapitalize="off"><button class="btn small" type="button" data-show="${id}" aria-pressed="${!!S.show[id]}">${S.show[id] ? 'Hide' : 'Show'}</button></div>`;
}

/** The Backups card on the start screen: when the last snapshot was taken, without needing the password. */
function lastSnapshotPill() {
  const l = S.state?.lastSnapshot;
  if (!l) return '';
  if (!l.connected) return `<span class="pill off">${ic('folder')}Backup folder not connected: ${esc(tilde(l.dir))}</span>`;
  if (!l.lastAt) return `<span class="pill warn">${ic('alert')}No snapshots yet</span>`;
  const old = Date.now() - Date.parse(l.lastAt) > 7 * 86400000;
  return `<span class="pill ${old ? 'warn' : 'ok'}" title="${esc(when(l.lastAt))}">${ic(old ? 'alert' : 'check')}Last snapshot ${esc(ago(l.lastAt))} · ${plural(l.count, 'snapshot')}</span>`;
}

function cmdRow(text, extra = '') {
  return `<div class="cmd"><span>${esc(text)}${extra}</span><button class="btn link" type="button" data-copy="${esc(text)}">${ic('copy')}Copy</button></div>`;
}

/* ---------- screens ---------- */
const views = {
  home() {
    const d = S.state?.detect;
    const row = (name, t, dirs) =>
      !d
        ? `<div class="detect"><span class="nm">${ic('terminal')}${name}</span><span class="muted">Looking…</span><span></span></div>`
        : `<div class="detect"><span class="nm">${ic('terminal')}${name}</span><span class="muted mono">${esc(dirs)}</span>${
            t.found ? `<span class="pill ok">${ic('check')}${plural(t.fileCount, 'file')}</span>` : '<span class="pill off">Not found</span>'
          }</div>`;
    return `
      <header><h2>Which way are you moving?</h2><p>Run agent-move on both computers. Start on the old one.</p></header>
      <div class="choices">
        <button class="choice" type="button" data-go="exportPick"><span class="ico">${ic('export', 'lg')}</span><span class="k">On your old computer</span><strong>Move from this computer</strong><span class="muted">Pack your settings, memory, skills and chat history into one file.</span></button>
        <button class="choice" type="button" data-go="importOpen"><span class="ico">${ic('import', 'lg')}</span><span class="k">On your new computer</span><strong>Move to this computer</strong><span class="muted">Open that file here and put everything in the right place.</span></button>
      </div>
      <button class="choice wide" type="button" data-go="backup"><span class="ico">${ic('shield', 'lg')}</span><span class="k">Any time</span><strong>Backups</strong><span class="muted">Encrypted snapshots that store only what changed. Restore everything or just a few files, or set up a new computer from them.</span>${lastSnapshotPill()}</button>
      ${flowDiagram(null)}
      <div class="stack">
        <span class="label">Found on this computer</span>
        <div class="rows">
          ${row('Claude Code', d?.claude, d ? [tilde(d.claude.dir), d.claude.hasClaudeJson ? tilde(d.claude.claudeJson) : ''].filter(Boolean).join(', ') : '')}
          ${row('Codex', d?.codex, d ? tilde(d.codex.dir) : '')}
        </div>
      </div>
      ${runningNote(S.state?.running, false)}
      ${S.state?.backups?.length ? `<p class="muted" style="font-size:13px">${ic('undo')} You imported or restored here before. <button class="btn link small" type="button" data-go="undoPick">Undo it, or free up the space its copy takes</button></p>` : ''}
      ${errorNote()}`;
  },

  exportPick() {
    const d = S.state.detect;
    const e = S.exp;
    const c = d.claude, x = d.codex;
    const use = { claude: e.claude && c.found, codex: e.codex && x.found };
    const cfgBytes = (use.claude ? c.totalBytes - c.historyBytes : 0) + (use.codex ? x.totalBytes - x.historyBytes : 0);
    const hC = use.claude && e.history ? c.historyBytes : 0;
    const hX = use.codex && e.history ? x.historyBytes : 0;
    const files = (use.claude ? c.fileCount - (e.history ? 0 : c.historyFileCount) : 0) + (use.codex ? x.fileCount - (e.history ? 0 : x.historyFileCount) : 0);
    const bytes = cfgBytes + hC + hX;
    const all = Math.max(1, c.totalBytes + x.totalBytes);
    const pct = (b) => `${(b / all) * 100}%`;
    const box = (id, on, found, title, desc, meta) => `
      <label class="pick ${found ? '' : 'disabled'}"><input type="checkbox" id="${id}" ${on && found ? 'checked' : ''} ${found ? '' : 'disabled'}>
        <span class="t"><b>${title}</b><span>${found ? desc : 'Not found on this computer'}</span></span><span class="num">${found ? meta : ''}</span></label>`;
    const free = S.state.freeBytes;
    // Export stages a copy before packing, so it needs about twice the size for a moment.
    const lowSpace = free != null && free < bytes * 1.1;
    return `
      <header><h2>Choose what to move</h2><p>Everything found is selected. Untick what you want to leave behind.</p></header>
      <div class="rows">
        ${box('c-claude', e.claude, c.found, 'Claude Code', 'Settings, CLAUDE.md, skills, agents, hooks, MCP servers, project memory', `${plural(c.fileCount, 'file')} · ${plural(c.projectCount, 'project')}`)}
        ${box('c-codex', e.codex, x.found, 'Codex', 'config.toml, AGENTS.md, prompts, trusted projects', `${plural(x.fileCount, 'file')} · ${plural(x.projectCount, 'project')}`)}
        ${box('c-history', e.history, c.historyFileCount + x.historyFileCount > 0, 'Chat history', 'Past conversations and sessions, so you can resume them', mb(c.historyBytes + x.historyBytes))}
        ${devBox(e)}
      </div>
      ${secretsPicker(e)}
      <div class="sizebar" role="img" aria-label="File size about ${mb(bytes)}">
        <div class="label">File size · about ${mb(bytes)}</div>
        <div class="track"><i class="seg-cfg" style="flex-basis:${cfgBytes ? `max(4px, ${pct(cfgBytes)})` : '0'}"></i><i class="seg-hist" style="flex-basis:${pct(hC)}"></i><i class="seg-codex" style="flex-basis:${pct(hX)}"></i></div>
        <div class="legend"><span><i class="seg-cfg"></i>Settings, skills, memory ${mb(cfgBytes)}</span><span><i class="seg-hist"></i>Claude Code history ${mb(hC)}</span><span><i class="seg-codex"></i>Codex history ${mb(hX)}</span></div>
      </div>
      <div class="travel">
        <div><span class="label">Travels in the file</span><ul>
          <li>${ic('settings')}Settings and MCP servers</li><li>${ic('skills')}Skills, agents and hooks</li><li>${ic('memory')}CLAUDE.md, AGENTS.md, memory</li>
          <li>${ic('chat')}Chat history${e.history ? '' : ' <span class="muted">(off)</span>'}</li>${e.dev && S.state.devSetup?.length ? `<li>${ic('laptop')}Git, SSH, VS Code and shell setup</li>` : ''}${e.secrets === 'vault' ? `<li>${ic('key')}Keys${e.logins ? ' and sign-ins' : ''}, locked with your password</li>` : e.secrets === 'plain' ? `<li>${ic('key')}API keys and tokens, readable</li>` : ''}</ul></div>
        <div class="stay"><span class="label">Stays on this computer</span><ul>
          ${e.secrets === 'vault' && e.logins ? '' : `<li>${ic('key')}Sign-ins</li>`}${e.secrets === 'leave' ? `<li>${ic('key')}API keys and tokens</li>` : ''}<li>${ic('cache')}Caches and logs</li><li>${ic('laptop')}Per-machine state</li></ul></div>
      </div>
      <div class="field stack"><label class="label" for="out">Save to</label>
        <div class="pathrow"><div class="path">${ic('folder')}<input id="out" value="${esc(tilde(e.out))}" spellcheck="false" autocomplete="off"></div><button class="btn" type="button" data-choose="out">Choose folder…</button></div>
        <span class="num">An existing file is never replaced; a number is added to the name instead.${free != null ? ` ${mb(free)} free on this drive.` : ''}</span>
        ${lowSpace ? `<div class="note warn">${ic('alert')}<span><b>This drive may be too full.</b> The file needs up to ${mb(bytes)}. Pick another drive or untick chat history.</span></div>` : ''}
      </div>
      ${errorNote()}
      <div class="actions"><button class="btn primary" type="button" id="do-export" ${files && vaultReady(e) ? '' : 'disabled'}>${ic('bundle')}Save ${plural(files, 'file')} · ${mb(bytes)}</button><button class="btn link" type="button" data-go="home">Back</button></div>`;
  },

  exportRun() {
    return `
      <header><h2>Saving the file</h2><p>A large setup with chat history can take 5 to 10 minutes. You can cancel at any time.</p></header>
      ${progressBlock()}
      <div class="path">${ic('folder')}<span>${esc(tilde(S.exp.out))}</span></div>
      ${cancelRow()}`;
  },

  exportDone() {
    const r = S.expResult;
    const m = r.manifest;
    const parts = [m.claude && 'Claude Code', m.codex && 'Codex', m.includesHistory && 'chat history'].filter(Boolean);
    return `
      <header><h2>Saved. Now copy the file to your new computer.</h2><p>Use a USB drive, AirDrop, or a private cloud folder. ${m.includesHistory ? "It holds your chat history unencrypted, so don't email it or post it anywhere." : 'Keep it private: it holds your settings and memory files.'}</p></header>
      ${m.vault ? vaultNote(m.vault, 'export') : secretsNote(m.strippedSecrets, 'export')}
      ${flowDiagram('file')}
      <dl class="facts"><dt>File</dt><dd class="mono">${esc(tilde(r.out))}</dd><dt>Size</dt><dd>${mb(r.bytes)} · ${plural((m.claude?.fileCount || 0) + (m.codex?.fileCount || 0), 'file')}</dd><dt>Contains</dt><dd>${esc(parts.join(', '))}</dd></dl>
      ${m.errors?.length ? `<div class="note warn">${ic('alert')}<span><b>${plural(m.errors.length, 'file')} couldn't be read and ${m.errors.length === 1 ? 'is' : 'are'} not in the file.</b><ul class="left-out">${m.errors.map((x) => `<li>${esc(tilde(x.path))}: ${esc(x.message)}</li>`).join('')}</ul></span></div>` : ''}
      ${m.warnings.length ? `<div class="note warn">${ic('alert')}<span><b>${plural(m.warnings.length, 'thing')} to know before you share this file:</b><ul>${m.warnings.map((w) => `<li>${esc(w)}</li>`).join('')}</ul></span></div>` : ''}
      <div class="note">${ic('shield')}<details><summary><b>Left out on purpose:</b> login tokens, caches and per-machine state (${plural(r.skipped.length, 'item')}).</summary>
        <ul class="left-out">${r.skipped.map((s) => `<li>${esc(tilde(s))}</li>`).join('')}</ul></details></div>
      <div class="actions"><button class="btn primary" type="button" data-reveal="${esc(r.out)}">${ic('open')}${revealLabel()}</button><button class="btn" type="button" data-copy="${esc(r.out)}">${ic('copy')}Copy file path</button></div>
      <div class="stack"><span class="label">On the new computer, run</span>${cmdRow('npx github:cheshanj/agent-move#prod')}<p class="muted" style="font-size:13px">and pick "Move to this computer". You can close this window now.</p></div>`;
  },

  backup() {
    const b = S.bk;
    const pwOk = b.password.length >= MIN_PW && (!b.creating || b.password === b.password2);
    return `
      <header><h2>${b.creating ? 'Create a backup folder' : 'Open your backup folder'}</h2><p>${b.creating
        ? 'Pick a folder on a local or USB drive. Everything in it is encrypted with the password you choose here.'
        : 'Snapshots of your Claude Code, Codex and developer setup, encrypted with your backup password. Each snapshot after the first stores only what changed.'}</p></header>
      <div class="field stack"><label class="label" for="bk-dir">Backup folder</label>
        <div class="pathrow"><div class="path">${ic('folder')}<input id="bk-dir" value="${esc(b.dir)}" spellcheck="false" autocomplete="off"></div><button class="btn" type="button" data-choose="bk">Choose folder…</button></div>
        ${b.creating ? '<span class="num">Use a new or empty folder. Choosing a folder puts a new agent-move-repo folder inside it.</span>' : ''}</div>
      <div class="stack"><label class="label" for="bk-pw">Password</label>
        <div class="pwrow">${pwBox('bk-pw', b.password, 'Backup password', b.creating ? 'new-password' : 'current-password')}
        ${b.creating ? `${pwBox('bk-pw2', b.password2, 'Type it again', 'new-password')}` : ''}</div>
        ${b.creating ? `<span class="num">At least ${MIN_PW} characters. Save it in your password manager now: if it is lost, nobody can open these backups.</span>` : ''}</div>
      ${errorNote()}
      <div class="actions">
        <button class="btn primary" type="button" id="bk-open" ${pwOk && b.dir && !b.busy ? '' : 'disabled'}>${ic(b.creating ? 'folder' : 'key')}${b.busy ? 'Opening…' : b.creating ? 'Create backup folder' : 'Open'}</button>
        <button class="btn link" type="button" id="bk-mode">${b.creating ? 'I already have one' : 'Create a new backup folder'}</button>
        <button class="btn link" type="button" data-go="home">Back</button>
      </div>`;
  },

  backupList() {
    const b = S.bk;
    const snaps = b.snaps || [];
    const r = b.result;
    const latest = snaps[0];
    const row = (x) => {
      const busy = b.opening ? 'disabled' : '';
      return `<tr><td>${esc(when(x.createdAt))}<br><span class="muted">${esc(ago(x.createdAt))}</span></td><td>${esc(x.host)}</td><td class="num">${plural(x.stats.files, 'file')} · ${mb(x.stats.bytes)}</td><td class="num">+${mb(x.stats.newBytes)}</td>
        <td><span class="rowbtns"><button class="btn small" type="button" data-restore="${esc(x.id)}" ${busy}>${ic('undo')}${b.opening === `restore ${x.id}` ? 'Opening…' : 'Restore'}</button><button class="btn small" type="button" data-files="${esc(x.id)}" ${busy}>${ic('folder')}${b.opening === `files ${x.id}` ? 'Opening…' : 'Get files'}</button><button class="btn small" type="button" data-savesnap="${esc(x.id)}" ${busy}>${ic('bundle')}Save as file</button></span></td></tr>`;
    };
    return `
      <header><h2>Snapshots</h2><p>${snaps.length ? `${plural(snaps.length, 'snapshot')}, latest ${esc(when(latest.createdAt))}. The folder uses ${mb(b.packBytes)} in all.` : 'No snapshots yet. Take the first one now: it reads everything once, so it can take 10 minutes or more.'}</p></header>
      <dl class="facts"><dt>Folder</dt><dd class="mono">${esc(tilde(b.dir))}</dd></dl>
      ${resultNote(r)}
      ${errorNote()}
      <div class="actions">
        <button class="btn primary" type="button" id="bk-snap">${ic('shield')}Take a snapshot now</button>
        <button class="btn" type="button" id="bk-verify">${ic('check')}Check they can be restored</button>
        ${snaps.length ? `<button class="btn" type="button" id="bk-prune">${ic('trash')}Clean up old snapshots</button>` : ''}
      </div>
      ${snaps.length ? `
      <div class="tablewrap snaps"><table>
        <thead><tr><th>Taken</th><th>Computer</th><th>Contents</th><th>Added</th><th></th></tr></thead>
        <tbody>${snaps.map(row).join('')}</tbody></table></div>
      <div class="note">${ic('shield')}<span><b>Restore</b> brings the whole snapshot back, or moves everything to a new computer. You check the project folders before anything is written. <b>Get files</b> copies only the files you pick into a new folder and leaves everything else alone. <b>Save as file</b> makes one move file from the snapshot, to carry to another computer.</span></div>` : ''}
      <p class="muted" style="font-size:13px">Clean up keeps the newest snapshot of each of the last 7 days, 4 weeks and 6 months, and frees space on a later clean-up at least a day after.</p>
      <div class="actions"><button class="btn link" type="button" id="bk-newpw">Change the password</button><button class="btn link" type="button" id="bk-lock">Close this folder</button><button class="btn link" type="button" data-go="home">Back</button></div>`;
  },

  backupFiles() {
    const f = S.files;
    const items = f.q ? searchFiles(f) : listFolder(f);
    const crumbs = f.cwd ? f.cwd.split('/') : [];
    const covered = (p) => [...f.sel].some((x) => p !== x && p.startsWith(x + '/'));
    const picked = selectedFiles(f);
    const shown = items.slice(0, 500);
    return `
      <header><h2>Get files from a snapshot</h2><p>From ${esc(when(f.createdAt))} on ${esc(f.host)}. Tick files or folders to copy them into a new folder. Nothing you use now is changed.</p></header>
      <div class="path">${ic('folder')}<input id="files-q" type="search" value="${esc(f.q)}" placeholder="Search all ${n(f.all.length)} files by name" aria-label="Search files by name" spellcheck="false" autocomplete="off"></div>
      <div class="stack">
        ${f.q ? `<span class="num">${plural(items.length, 'match', 'matches')}</span>` : `<nav class="crumbs" aria-label="Folder"><button class="btn link small" type="button" data-cwd="">Home folder</button>${crumbs.map((c, i) => `<span>/</span><button class="btn link small" type="button" data-cwd="${esc(crumbs.slice(0, i + 1).join('/'))}">${esc(c)}</button>`).join('')}</nav>`}
        <div class="rows filelist">${shown.map((x) => {
          const inside = covered(x.path);
          return `<div class="filerow"><input type="checkbox" data-sel="${esc(x.path)}" aria-label="Pick ${esc(x.path)}" ${inside || f.sel.has(x.path) ? 'checked' : ''} ${inside ? 'disabled' : ''}>
            ${x.dir ? `<button type="button" class="dirname" data-cwd="${esc(x.path)}">${ic('folder')}<span>${esc(x.name)}</span></button>` : `<span class="filename mono" title="${esc(x.path)}">${esc(x.name)}</span>`}
            <span class="num">${x.dir ? `${plural(x.count, 'file')} · ${mb(x.bytes)}` : x.bytes === null ? 'in the vault' : mb(x.bytes)}</span></div>`;
        }).join('') || '<p class="muted empty">No files match.</p>'}</div>
        ${items.length > shown.length ? `<span class="num">Showing the first ${n(shown.length)} of ${n(items.length)}. Search to narrow it down.</span>` : ''}
      </div>
      ${picked.sensitive ? `<div class="note warn">${ic('key')}<span><b>Your selection includes sign-ins or files with keys.</b> They are copied out readable, so delete the copy when you're done.</span></div>` : ''}
      <div class="field stack"><label class="label" for="files-to">Copy into</label>
        <div class="pathrow"><div class="path">${ic('folder')}<input id="files-to" value="${esc(tilde(f.to))}" spellcheck="false" autocomplete="off"></div><button class="btn" type="button" data-choose="files">Choose folder…</button></div>
        <span class="num">A new folder is made inside it. Nothing is replaced.</span></div>
      ${errorNote()}
      <div class="actions"><button class="btn primary" type="button" id="files-copy" ${picked.count ? '' : 'disabled'}>${ic('copy')}${picked.count ? `Copy ${plural(picked.count, 'file')} · ${mb(picked.bytes)}` : 'Pick files to copy'}</button>
        ${f.sel.size ? '<button class="btn link" type="button" id="files-none">Clear selection</button>' : ''}<button class="btn link" type="button" data-go="backupList">Back</button></div>`;
  },

  backupSave() {
    const s = S.save;
    return `
      <header><h2>Save a snapshot as a file</h2><p>From ${esc(when(s.createdAt))} on ${esc(s.host)}. You get one move file with everything in the snapshot. On the other computer, open it with "Move to this computer".</p></header>
      <div class="field stack"><label class="label" for="save-to">Save in</label>
        <div class="pathrow"><div class="path">${ic('folder')}<input id="save-to" value="${esc(tilde(s.to))}" spellcheck="false" autocomplete="off"></div><button class="btn" type="button" data-choose="save">Choose folder…</button></div>
        <span class="num">About ${mb(s.bytes)} before it is compressed. Nothing is replaced.</span></div>
      <div class="note warn">${ic('key')}<span><b>Chats and settings in this file are readable by anyone who gets it.</b> Keys and sign-ins are locked with your backup password, which you type on the other computer.</span></div>
      ${errorNote()}
      <div class="actions"><button class="btn primary" type="button" id="save-snap" ${s.to ? '' : 'disabled'}>${ic('bundle')}Save the file</button><button class="btn link" type="button" data-go="backupList">Back</button></div>`;
  },

  backupPassword() {
    const p = S.newPw;
    return `
      <header><h2>Change the backup password</h2><p>For <span class="mono">${esc(tilde(S.bk.dir))}</span>. Your snapshots stay as they are and open with the new password.</p></header>
      <div class="stack"><label class="label" for="new-pw">New password</label>
        <div class="pwrow">${pwBox('new-pw', p.a, 'New backup password', 'new-password')}${pwBox('new-pw2', p.b, 'Type it again', 'new-password')}</div>
        <span class="num">At least ${MIN_PW} characters. Save it in your password manager first: if it is lost, nobody can open these backups.</span></div>
      <div class="note">${ic('alert')}<span>If a scheduled task takes your snapshots, give it the new password too, or it will stop working.</span></div>
      ${errorNote()}
      <div class="actions"><button class="btn primary" type="button" id="save-pw" ${newPwReady() ? '' : 'disabled'}>${ic('key')}${p.busy ? 'Changing…' : 'Change password'}</button><button class="btn link" type="button" data-go="backupList">Back</button></div>`;
  },

  jobRun() {
    const r = S.run;
    return `
      <header><h2>${esc(r?.title || 'Working')}</h2><p>${r?.detail ? `Saving to <span class="mono">${esc(tilde(r.detail))}</span>. ` : ''}This was started earlier and is still running. It keeps going if you refresh or close this tab, until you cancel it or close agent-move.</p></header>
      ${errorNote()}
      ${progressBlock()}
      ${cancelRow()}`;
  },

  backupRun() {
    return `
      <header><h2>${esc(S.run?.title || 'Working')}</h2><p>${esc(S.run?.sub || '')}</p></header>
      ${progressBlock()}
      ${cancelRow()}`;
  },

  importOpen() {
    const b = S.state?.bundles ?? [];
    return `
      <header><h2>Open the file from your old computer</h2><p>It ends in <span class="mono">.agentmove.tgz</span>. Nothing is written until you confirm on the next screen.</p></header>
      <button class="drop" id="drop" type="button">${ic('upload', 'lg')}<strong>Drop the file here</strong><span class="muted">or click to browse</span></button>
      <input type="file" id="picker" accept=".tgz,.gz,application/gzip" hidden>
      ${b.length ? `<div class="stack"><span class="label">Found on this computer</span>${b
        .map((x) => `<button class="path" type="button" data-bundle="${esc(x.path)}">${ic('bundle')}<span>${esc(tilde(x.path))}</span><span class="num">${mb(x.size)} · ${esc(when(x.mtime))}</span></button>`)
        .join('')}</div>` : ''}
      <div class="stack"><label class="label" for="bundle-path">Or paste its location</label>
        <div class="path">${ic('folder')}<input id="bundle-path" placeholder="~/Downloads/agent-move-….agentmove.tgz" spellcheck="false" autocomplete="off"><button class="btn small" type="button" id="open-path">Open</button></div></div>
      <p class="muted" style="font-size:13px">${ic('shield')} Have a backup folder instead? <button class="btn link small" type="button" data-go="backup">Set up from a backup folder</button></p>
      ${errorNote()}
      ${S.imp.busy ? `<p class="muted">Reading the file…</p>` : ''}
      <div class="actions"><button class="btn link" type="button" data-go="home">Back</button></div>`;
  },

  importReview() {
    const { plan, snapshot } = S.imp;
    const m = plan.manifest;
    const rows = S.imp.rows;
    const found = rows.filter((r) => r.exists).length;
    const t = plan.targets;
    const devCount = t.dev?.length || 0;
    const writes = [t.claudeDir, t.claudeJson, t.codexDir, ...(t.home || [])].filter(Boolean).map((p) => tilde(p)).join(', ') + (devCount ? `${t.claudeDir || t.codexDir ? ', ' : ''}${plural(devCount, 'developer setup file')}` : '');
    const ext = m.dev?.vscodeExtensions?.length || 0;
    const files = (m.claude?.fileCount || 0) + (m.codex?.fileCount || 0);
    return `
      <header><h2>${rows.length ? 'Check where your projects live here' : snapshot ? 'Check and restore' : 'Check and import'}</h2><p>${rows.length ? 'Paths from the computer it was made on are rewritten so history and settings point at the right folders. Edit any folder that lives somewhere else here.' : `This ${snapshot ? 'snapshot' : 'file'} has no project folders to rewrite.`}</p></header>
      <dl class="facts">
        <dt>From</dt><dd>${esc(OS[m.source.platform] || m.source.platform)} · <span class="mono">${esc(m.source.home)}</span> · ${esc(when(m.createdAt))}</dd>
        <dt>Contains</dt><dd>${[m.claude && `Claude Code (${plural(m.claude.fileCount, 'file')})`, m.codex && `Codex (${plural(m.codex.fileCount, 'file')})`, m.includesHistory ? 'chat history' : 'no chat history', m.dev?.items.length && `developer setup (${m.dev.items.map((i) => esc(i.label)).join(', ')})`].filter(Boolean).join(', ')}</dd>
        <dt>Writes to</dt><dd class="mono">${esc(writes)}</dd>
      </dl>
      ${rows.length ? `
      <div class="meter" role="img" aria-label="${found} of ${rows.length} project folders found">
        <div class="track">${rows.map((r) => `<i class="${r.exists ? '' : 'miss'}"></i>`).join('')}</div>
        <div class="cap"><span>${found} of ${plural(rows.length, 'project folder')} found on this computer</span><span>${rows.length - found ? `${rows.length - found} to check` : 'All set'}</span></div>
      </div>
      <div class="tablewrap"><table>
        <thead><tr><th>Used by</th><th>Old folder</th><th></th><th>Folder on this computer</th><th></th></tr></thead>
        <tbody>${rows.map((r, i) => `<tr>
          <td><span class="tags">${r.tools.map((t) => `<span class="tag">${t === 'claude' ? 'Claude' : 'Codex'}</span>`).join('')}</span></td>
          <td class="p">${esc(tilde(r.from, m.source.home))}</td><td class="arrow">${ic('arrow')}</td>
          <td><input id="to-${i}" data-row="${i}" class="${r.exists ? '' : 'miss'}" value="${esc(r.to)}" aria-label="Folder on this computer for ${esc(r.from)}" spellcheck="false" autocomplete="off"></td>
          <td id="st-${i}">${status(r)}</td></tr>`).join('')}
        </tbody></table></div>
      ${rows.length - found ? `<div class="note warn">${ic('alert')}<span><b>${plural(rows.length - found, 'folder isn’t', 'folders aren’t')} on this computer yet.</b> Type where ${rows.length - found === 1 ? 'it lives' : 'they live'}, or carry on and clone ${rows.length - found === 1 ? 'it' : 'them'} to that path later.</span></div>` : ''}` : ''}
      ${plan.unknownClaudeProjects.length ? `<p class="muted" style="font-size:13px">${plural(plan.unknownClaudeProjects.length, 'older Claude history folder')} with no known project path will be copied under ${plan.unknownClaudeProjects.length === 1 ? 'its' : 'their'} old name.</p>` : ''}
      ${m.warnings.length ? `<div class="note warn">${ic('alert')}<span><b>${snapshot ? 'Noted when the snapshot was taken:' : 'From the old computer:'}</b><ul>${m.warnings.map((w) => `<li>${esc(w)}</li>`).join('')}</ul></span></div>` : ''}
      ${m.errors?.length ? `<div class="note warn">${ic('alert')}<span><b>This ${snapshot ? 'snapshot' : 'file'} is incomplete.</b> ${snapshot ? 'It' : 'The old computer'} couldn't read ${plural(m.errors.length, 'file')}, so ${m.errors.length === 1 ? 'it isn\u2019t' : 'they aren\u2019t'} included.</span></div>` : ''}
      ${plan.invalidNames?.length ? `<div class="note warn">${ic('alert')}<span><b>${plural(plan.invalidNames.length, 'file')} can't be created on this computer and will be skipped.</b><ul class="left-out">${plan.invalidNames.map((x) => `<li>${esc(x.path)}: ${esc(x.problem)}</li>`).join('')}</ul></span></div>` : ''}
      ${ext ? `<div class="rows"><label class="pick"><input type="checkbox" id="c-ext" ${S.imp.installExtensions ? 'checked' : ''}><span class="t"><b>Install ${plural(ext, 'VS Code extension')}</b><span>Uses the VS Code "code" command. If VS Code isn't installed yet, you get the command to run later.</span></span><span></span></label></div>` : ''}
      <div class="rows"><label class="pick"><input type="checkbox" id="c-replace" ${S.imp.replace ? 'checked' : ''}><span class="t"><b>Replace the chats on this computer</b><span>Off: chats already here are kept, the ${snapshot ? 'snapshot' : 'file'}'s chats are added, and where both have the same chat the newer one wins. On: the ${snapshot ? 'snapshot' : 'file'}'s chats, prompt history and Codex databases replace this computer's.</span></span><span></span></label></div>
      ${snapshot ? '' : m.vault ? vaultUnlock(m.vault) : secretsNote(m.strippedSecrets, 'review')}
      ${runningNote(S.imp.running, true)}
      ${needNote(plan, S.imp.freeBytes)}
      ${errorNote()}
      <div class="actions"><button class="btn primary" type="button" id="do-import">${ic(snapshot ? 'undo' : 'import')}${S.imp.running?.length ? `I closed them, ${snapshot ? 'restore' : 'import'}` : `${snapshot ? 'Restore' : 'Import'} ${plural(files, 'file')}`}</button>${
        S.imp.running?.length || S.imp.checkFailed ? `<button class="btn" type="button" id="import-anyway">${snapshot ? 'Restore' : 'Import'} anyway</button>` : ''
      }<button class="btn link" type="button" data-go="${snapshot ? 'backupList' : 'importOpen'}">Back</button></div>`;
  },

  importRun() {
    return `
      <header><h2>Importing</h2><p>Backing up what's here, then writing the files from your old computer.</p></header>
      ${progressBlock()}
      ${cancelRow()}`;
  },

  importDone() {
    const r = S.impResult;
    const t = r.plan.targets;
    const rewritten = r.plan.projects.filter((p) => p.from !== p.to).length;
    const signins = [
      (t.claudeDir || t.claudeJson) && `<div><span class="who">${ic('key')}Claude Code</span>${cmdRow('claude', ' <span class="muted" style="font-family:var(--sans)">then type</span> /login')}</div>`,
      t.codexDir && `<div><span class="who">${ic('key')}Codex</span>${cmdRow('codex login')}</div>`,
    ].filter(Boolean);
    const mv = r.plan.manifest.vault;
    const unlocked = !!r.fromVault?.length;
    const signedIn = unlocked && mv?.logins;
    return `
      <header><h2>${signedIn ? 'Everything is in place, including your sign-ins.' : 'Everything is in place. Sign in to finish.'}</h2><p>${
        signedIn ? 'Your keys and sign-ins came from the vault. Open Claude Code and Codex and carry on where you left off.' : 'Sign-ins were not brought over. You need to sign in once in each tool on this computer.'
      }</p></header>
      ${flowDiagram('new')}
      ${signedIn ? '' : `<div class="signin">${signins.join('')}</div>`}
      ${unlocked ? `<div class="note ok">${ic('key')}<span><b>Unlocked the vault:</b> ${plural(r.fromVault.length, 'file')} with keys${mv?.logins ? ' and sign-ins' : ''} put back.</span></div>` : mv ? vaultNote(mv, 'skipped') : secretsNote(r.plan.manifest.strippedSecrets, 'done')}
      ${r.extensionsInstalled?.length ? `<div class="note ok">${ic('check')}<span>Installed ${plural(r.extensionsInstalled.length, 'VS Code extension')}.</span></div>` : ''}
      ${r.warnings?.length ? `<div class="note warn">${ic('alert')}<span><b>Worth knowing:</b><ul>${r.warnings.map((w) => `<li>${esc(w)}</li>`).join('')}</ul></span></div>` : ''}
      <dl class="facts"><dt>Written</dt><dd>${plural(r.filesWritten, 'file')}${rewritten ? `, ${plural(rewritten, 'project path')} rewritten` : ''}</dd>${r.backupDir && r.backedUp?.length ? `<dt>Backup</dt><dd class="mono">${esc(tilde(r.backupDir))}</dd>` : `<dt>Backup</dt><dd>Nothing to back up. This computer had no earlier setup.</dd>`}</dl>
      ${S.undo?.done ? `<div class="note ok">${ic('undo')}<span><b>Import undone.</b> The files that were there before are back. What the import wrote is kept in <span class="mono">${esc(tilde(S.undo.done.setAsideDir))}</span>.</span></div>` : ''}
      ${S.undo?.done ? '' : S.imp.deleted ? `<div class="note ok">${ic('check')}<span>Deleted <span class="mono">${esc(tilde(S.imp.file))}</span>. Delete it from the old computer too.</span></div>`
        : `<div class="note ok">${ic('check')}<span>You can now delete <span class="mono">${esc(S.imp.label)}</span> from both computers.</span></div>`}
      ${errorNote()}
      <div class="actions">
        ${!S.imp.isUpload && !S.imp.deleted ? `<button class="btn primary" type="button" id="delete-bundle">${ic('trash')}${S.imp.confirmDelete ? 'Click again to delete' : 'Delete the file'}</button>` : ''}
        ${r.backupDir && r.backedUp?.length && !S.undo?.done ? `<button class="btn link" type="button" id="undo-import">${ic('undo')}${S.undo?.confirm ? 'Click again to undo the import' : 'Undo import'}</button>` : ''}
      </div>`;
  },

  undoPick() {
    const c = S.copies;
    const u = S.undo;
    const total = (c || []).reduce((a, x) => a + x.bytes, 0);
    const row = (x) => {
      const ask = u?.ask?.dir === x.dir ? u.ask.what : null;
      const off = u?.busy ? 'disabled' : '';
      return `<div class="copyrow"><span class="nm">${ic('undo')}<span>${esc(when(x.info.createdAt))}<br><span class="muted">${esc(ago(x.info.createdAt))}</span></span></span><span class="num">${mb(x.bytes)}</span>
        <span class="rowbtns"><button class="btn small ${ask === 'undo' ? 'primary' : ''}" type="button" data-undo="${esc(x.dir)}" ${off}>${ic('undo')}${ask === 'undo' ? 'Click again to put it back' : 'Put it back'}</button>
        <button class="btn small ${ask === 'delete' ? 'danger' : ''}" type="button" data-delcopy="${esc(x.dir)}" ${off}>${ic('trash')}${ask === 'delete' ? 'Click again to delete for good' : 'Delete'}</button></span></div>`;
    };
    return `
      <header><h2>Undo an import or restore</h2><p>Each import or restore first made a copy of what was here. Putting one back moves the current files aside; they are not deleted.</p></header>
      ${!c ? '<p class="loading">Adding up the sizes…</p>' : c.length ? `<div class="rows">${c.map(row).join('')}</div>
      <p class="num">${plural(c.length, 'copy', 'copies')}, ${mb(total)} in <span class="mono">~/.agent-move-backups</span></p>
      <div class="note">${ic('shield')}<span>Once everything works, you can delete old copies to free up space. After that, the import they belong to can't be undone.</span></div>` : '<p class="muted">There is nothing to undo.</p>'}
      ${u?.busy ? `<p class="muted" role="status">${esc(u.busy)}</p>` : ''}
      ${u?.done ? `<div class="note ok" role="status">${ic('check')}<span><b>Put back.</b> What was there is kept in <span class="mono">${esc(tilde(u.done.setAsideDir))}</span>.</span></div>` : ''}
      ${errorNote()}
      <div class="actions"><button class="btn link" type="button" data-go="home">Back</button></div>`;
  },

  closed() {
    return `<div class="closed"><h2>agent-move has stopped</h2><p class="muted">You can close this tab. To start again, run <span class="mono">npx github:cheshanj/agent-move#prod</span> in a terminal.</p></div>`;
  },
};

/* ---------- files in a snapshot ---------- */
/** The folders and files directly in the open folder, with what each folder holds. */
function listFolder(f) {
  const prefix = f.cwd ? f.cwd + '/' : '';
  const out = new Map();
  for (const [p, size] of f.all) {
    if (!p.startsWith(prefix)) continue;
    const rest = p.slice(prefix.length);
    const cut = rest.indexOf('/');
    const name = cut < 0 ? rest : rest.slice(0, cut);
    const it = out.get(name) ?? { name, path: prefix + name, dir: cut >= 0, count: 0, bytes: cut < 0 && size === null ? null : 0 };
    it.count++;
    if (size !== null) it.bytes += size;
    out.set(name, it);
  }
  return [...out.values()].sort((a, b) => b.dir - a.dir || a.name.localeCompare(b.name, undefined, { numeric: true }));
}
function searchFiles(f) {
  const words = f.q.toLowerCase().split(/\s+/).filter(Boolean);
  return f.all.filter(([p]) => words.every((w) => p.toLowerCase().includes(w))).map(([p, bytes]) => ({ name: p, path: p, dir: false, count: 1, bytes }));
}
function selectedFiles(f) {
  let count = 0, bytes = 0, sensitive = false;
  if (f.sel.size)
    for (const [p, size] of f.all) {
      let hit = f.sel.has(p);
      for (let i = p.indexOf('/'); !hit && i > 0; i = p.indexOf('/', i + 1)) hit = f.sel.has(p.slice(0, i));
      if (!hit) continue;
      count++;
      bytes += size || 0;
      if (f.keys.has(p)) sensitive = true;
    }
  return { count, bytes, sensitive };
}

const newPwReady = () => S.newPw.a.length >= MIN_PW && S.newPw.a === S.newPw.b && !S.newPw.busy;

function resultNote(r) {
  if (!r) return '';
  if (r.kind === 'password') return `<div class="note ok">${ic('check')}<span><b>Password changed.</b> Use the new one from now on, here and in any scheduled task.</span></div>`;
  if (r.kind === 'save')
    return `<div class="note ok">${ic('check')}<span><b>Saved the snapshot as a file</b> (${mb(r.data.bytes)}): <span class="mono">${esc(tilde(r.data.out))}</span>. <button class="btn small" type="button" data-reveal="${esc(r.data.out)}">${ic('open')}${revealLabel()}</button></span></div>`;
  if (r.kind === 'files')
    return `<div class="note ok">${ic('check')}<span><b>Copied ${plural(r.data.count, 'file')}</b> to <span class="mono">${esc(tilde(r.data.to))}</span>. <button class="btn small" type="button" data-reveal="${esc(r.data.to)}">${ic('open')}${revealLabel()}</button></span></div>`;
  if (r.kind === 'snapshot') {
    const st = r.data.stats;
    return `<div class="note ok">${ic('check')}<span><b>Snapshot taken.</b> ${plural(st.files, 'file')} (${mb(st.bytes)}); ${n(st.unchangedFiles)} unchanged, ${mb(st.newBytes)} added.${
      r.data.warnings?.length ? `<ul>${r.data.warnings.map((w) => `<li>${esc(w)}</li>`).join('')}</ul>` : ''}</span></div>`;
  }
  if (r.kind === 'verify') {
    const v = r.data;
    if (v.ok) return `<div class="note ok">${ic('check')}<span><b>${v.snapshots === 1 ? 'The snapshot' : `All ${n(v.snapshots)} snapshots`} can be restored.</b> Every piece was read and checked.</span></div>`;
    return `<div class="note bad">${ic('alert')}<span><b>Some backups are damaged.</b><ul>${[
      ...v.unreadableSnapshots.map((id) => `<li>Snapshot ${esc(id)}: its file list can't be read.</li>`),
      ...(v.unreadableIndexes.length ? [`<li>${plural(v.unreadableIndexes.length, 'index file')} can't be read.</li>`] : []),
      ...(v.missingPacks.length ? [`<li>${plural(v.missingPacks.length, 'data file')} missing.</li>`] : []),
      ...v.problems.map((p) => `<li>Snapshot ${esc(p.snapshot)}: ${plural(p.files.length, 'file')} can't be restored, e.g. ${esc(p.files.slice(0, 3).join(', '))}</li>`),
    ].join('')}</ul>Don't rely on this folder. Make a new backup folder on another drive and take a snapshot there, so you have a good copy, before you delete anything here.</span></div>`;
  }
  if (r.kind === 'prune') {
    const p = r.data;
    return `<div class="note ok">${ic('check')}<span><b>Cleaned up.</b> Removed ${plural(p.forgotten.length, 'old snapshot')} and kept ${n(p.kept.length)}. Freed ${mb(p.bytesFreed)}${p.packsMarked ? `; more space is freed by a clean-up a day or more from now` : ''}.</span></div>`;
  }
  if (r.kind === 'restore') {
    const d = r.data;
    return `<div class="note ok">${ic('check')}<span><b>Restored the snapshot from ${esc(when(d.snapshot.createdAt))}.</b> ${plural(d.filesWritten, 'file')} written${d.fromVault?.length ? ', keys and sign-ins included' : ''}.${
      d.backupDir && d.backedUp?.length ? ` What was here before is in <span class="mono">${esc(tilde(d.backupDir))}</span>. The start screen has the button to undo this.` : ''}${
      d.warnings?.length ? `<ul>${d.warnings.map((w) => `<li>${esc(w)}</li>`).join('')}</ul>` : ''}</span></div>`;
  }
  return '';
}

function needNote(plan, free) {
  const est = plan.estimate;
  const need = est ? est.writeBytes + est.backupBytes : 0;
  const low = est && free != null && free < need * 1.1;
  return `<div class="note ${low ? 'warn' : ''}">${ic(low ? 'alert' : 'shield')}<span>${low ? '<b>This drive may be too full.</b> ' : ''}Your current files are backed up to <span class="mono">~/.agent-move-backups</span> first, so you can undo this.${
    est ? ` Needs about ${mb(need)} free (${mb(est.writeBytes)} new files, ${mb(est.backupBytes)} backup)${free != null ? `; ${mb(free)} available` : ''}.` : free != null ? ` ${mb(free)} free here.` : ''
  }</span></div>`;
}

function status(r) {
  return r.exists ? `<span class="pill ok">${ic('check')}Found</span>` : `<span class="pill warn">${ic('alert')}Not here yet</span>`;
}

const MIN_PW = 12;
function vaultReady(e) {
  return e.secrets !== 'vault' || (e.password.length >= MIN_PW && (e.generated || e.password === e.password2));
}
function pwHint(e) {
  if (e.generated) return '';
  if (e.password.length < MIN_PW) return `At least ${MIN_PW} characters. A few unrelated words work well.`;
  if (e.password !== e.password2) return 'Type the same password twice.';
  return 'Looks good. Keep it somewhere safe: without it the keys can\u2019t be unlocked.';
}

/** Keys and sign-ins: leave out, lock in a vault, or copy readable. */
/** The developer setup row on the export screen: git, SSH, package managers, VS Code, shell profiles. */
function devBox(e) {
  const items = S.state.devSetup || [];
  if (!items.length) return '';
  const files = items.reduce((a, d) => a + d.files + d.keys, 0);
  const keys = items.reduce((a, d) => a + d.keys, 0);
  const ext = items.reduce((a, d) => a + d.extensions, 0);
  const one = keys === 1;
  const keyNote = keys ? ` ${plural(keys, 'private key or credential file')} ${e.secrets === 'vault' ? (one ? 'goes' : 'go') + ' into the vault' : e.secrets === 'plain' ? (one ? 'travels' : 'travel') + ' readable' : (one ? 'needs' : 'need') + ' a vault to come along'}.` : '';
  return `
      <label class="pick"><input type="checkbox" id="c-dev" ${e.dev ? 'checked' : ''}>
        <span class="t"><b>Developer setup</b><span>${esc(items.map((d, i) => (i ? d.label.replace(/^Shell/, 'shell') : d.label)).join(', '))}.${esc(keyNote)}</span></span><span class="num">${plural(files, 'file')}${ext ? ` · ${plural(ext, 'extension')}` : ''}</span></label>`;
}

function secretsPicker(e) {
  const radio = (v, title, desc) => `
    <label class="pick"><input type="radio" name="secrets" value="${v}" ${e.secrets === v ? 'checked' : ''}>
      <span class="t"><b>${title}</b><span>${desc}</span></span><span></span></label>`;
  const vault = e.secrets === 'vault' ? `
    <div class="vault stack">
      ${e.generated
        ? `<div class="note ok">${ic('key')}<span><b>Your vault password:</b> <span class="mono">${esc(e.password)}</span><br>Write it down now. It isn't stored anywhere, and you need it on the new computer.</span></div>`
        : `<div class="pwrow">${pwBox('pw1', e.password, 'Vault password', 'new-password')}
           ${pwBox('pw2', e.password2, 'Type it again', 'new-password')}</div>
           <span class="num" id="pw-hint">${esc(pwHint(e))}</span>`}
      <div><button class="btn small" type="button" id="gen-pw">${e.generated ? 'Make another' : 'Make one for me'}</button></div>
      <label class="pick"><input type="checkbox" id="c-logins" ${e.logins ? 'checked' : ''}><span class="t"><b>Include sign-ins</b><span>Your Claude Code and Codex logins, so you don't sign in again. The old computer may get signed out when the new one refreshes them.</span></span><span></span></label>
      <label class="pick"><input type="checkbox" id="c-secretfiles" ${e.secretFiles ? 'checked' : ''}><span class="t"><b>Include credential files</b><span>Files such as .npmrc, .env and plugin creds.json found in these folders.</span></span><span></span></label>
    </div>` : '';
  return `
    <div class="stack"><span class="label">Keys and sign-ins</span>
      <div class="rows">
        ${radio('vault', 'Lock them in a vault (recommended for your own computers)', 'API keys, tokens and sign-ins are encrypted with a password inside the file. You type the password on the new computer.')}
        ${radio('leave', 'Leave them out', 'Keys are blanked. You re-enter them and sign in again on the new computer.')}
        ${radio('plain', 'Copy them readable (not recommended)', 'Anyone who gets the file can read your keys.')}
      </div>
      ${vault}
    </div>`;
}

function vaultNote(v, where) {
  const what = `${plural(v.files.length, 'file')} with keys${v.logins ? ' and sign-ins' : ''}`;
  if (where === 'export')
    return `<div class="note ok">${ic('key')}<span><b>${what} locked in the vault.</b> You need the password on the new computer. Without it, everything else still imports and the keys stay blank.</span></div>`;
  return `<div class="note warn">${ic('key')}<span><b>The vault was not unlocked.</b> ${what} stayed locked, so re-enter your keys and sign in. To add them later, run <span class="mono">npx github:cheshanj/agent-move#prod vault import &lt;file&gt;</span>.</span></div>`;
}

function vaultUnlock(v) {
  return `<div class="stack"><label class="label" for="vault-pw">Vault password</label>
    ${pwBox('vault-pw', S.imp.vaultPassword || '', 'The password you set on the old computer', 'current-password')}
    <span class="num">Unlocks ${plural(v.files.length, 'file')} with your keys${v.logins ? ' and sign-ins' : ''}. Leave it empty to import without them.</span></div>`;
}

function secretsNote(list, where) {
  if (!list?.length) return '';
  const head = {
    export: `${plural(list.length, 'API key or token was', 'API keys or tokens were')} blanked, not copied.`,
    review: `${plural(list.length, 'API key or token was', 'API keys or tokens were')} left out of this file.`,
    done: `Re-enter ${plural(list.length, 'API key or token', 'API keys or tokens')} on this computer.`,
  }[where];
  const tail = {
    export: `You'll re-enter ${list.length === 1 ? 'it' : 'them'} on the new computer. To bring ${list.length === 1 ? 'it' : 'them'} instead, go back and pick "Lock them in a vault".`,
    review: 'If this computer already has a value for one, it is kept. Otherwise you re-enter it after importing.',
    done: 'They were left out of the file on purpose. Ones this computer already had were kept.',
  }[where];
  return `<div class="note ${where === 'done' ? 'warn' : ''}">${ic('key')}<span><b>${head}</b> ${tail}<ul class="left-out">${list.map((k) => `<li>${esc(k)}</li>`).join('')}</ul></span></div>`;
}

/* ---------- progress ---------- */
const PHASE = { collect: 'Collecting', pack: 'Packing', unpack: 'Opening the file', backup: 'Backing up current files', write: 'Writing' };
const TOOL = { claude: 'Claude Code', codex: 'Codex' };
function progressText(e) {
  if (!e) return S.run?.noProgress ? 'Working…' : 'Starting…';
  const phase = S.run?.phaseNames?.[e.phase] || PHASE[e.phase] || e.phase;
  const what = [phase, e.tool && TOOL[e.tool]].filter(Boolean).join(' ');
  const count = e.total > 1 ? ` · ${n(e.done)} of ${plural(e.total, 'file')}` : '';
  const bytes = e.bytesTotal ? ` · ${mb(e.bytesDone || 0)} of ${mb(e.bytesTotal)}` : '';
  return what + count + bytes + eta(e);
}
/** "about 3 min left", from the byte rate of the current phase once it has run a few seconds. */
function eta(e) {
  const r = S.run;
  if (!r || !e.bytesTotal) return '';
  const now = Date.now();
  if (r.phase !== e.phase) { r.phase = e.phase; r.t0 = now; r.b0 = e.bytesDone || 0; return ''; }
  const dt = (now - r.t0) / 1000, db = (e.bytesDone || 0) - r.b0;
  if (dt < 5 || db <= 0) return '';
  const left = ((e.bytesTotal - (e.bytesDone || 0)) / db) * dt;
  if (left < 45) return ' · under a minute left';
  return ` · about ${Math.round(left / 60)} min left`;
}
const fracOf = (e) => (!e ? 0 : e.bytesTotal ? Math.min(1, (e.bytesDone || 0) / e.bytesTotal) : e.total ? e.done / e.total : 0);
/** The tab title carries the progress, so a long job can be watched from another tab. */
function setTitle() {
  const running = jobShowing() && S.screen !== 'closed' && S.run;
  const e = running && S.run.last;
  document.title = !running ? 'agent-move' : `${e ? `${Math.floor(fracOf(e) * 100)}% · ` : ''}${S.run.title || (S.screen === 'exportRun' ? 'Saving the file' : 'Importing')} · agent-move`;
}
function progressBlock() {
  const e = S.run?.last;
  const frac = fracOf(e);
  return `<div class="progress"><div class="bar ${e ? '' : 'waiting'}" id="barbox" role="progressbar" aria-label="Progress" aria-valuemin="0" aria-valuemax="100" ${e ? `aria-valuenow="${Math.floor(frac * 100)}"` : ''}><i id="bar" style="width:${(frac * 100).toFixed(1)}%"></i></div>
    <span class="num" id="prog">${esc(progressText(e))}</span><span class="num mono" id="prog-path">${esc(e?.path ?? '')}</span>
    <span class="num muted" id="prog-time" aria-live="off">${esc(runClock())}</span></div>`;
}
const dur = (ms) => {
  const s = Math.max(0, Math.round(ms / 1000));
  return s < 60 ? `${s} s` : s < 3600 ? `${Math.floor(s / 60)} min ${s % 60} s` : `${Math.floor(s / 3600)} h ${Math.floor((s % 3600) / 60)} min`;
};
/** "Running for 3 min 12 s", and a plain word when nothing has changed for a while, so a long file doesn't look like a hang. */
function runClock() {
  const r = S.run;
  if (!r?.startedAt) return '';
  const now = Date.now();
  const quiet = now - (r.lastAt || r.startedAt);
  const base = `Running for ${dur(now - r.startedAt)}`;
  return quiet > 20000 ? `${base}. Still working: no new progress for ${dur(quiet)}, which is normal on a very large file.` : `${base}.`;
}
setInterval(() => {
  const el = $('#prog-time');
  if (el) el.textContent = runClock();
}, 1000);
function newRun(job, extra = {}) {
  const now = Date.now();
  return { last: null, job, startedAt: now, lastAt: now, ...extra };
}
function onProgress(e) {
  S.run.last = e;
  S.run.lastAt = Date.now();
  const bar = $('#bar');
  if (!bar) return;
  const frac = fracOf(e);
  $('#barbox').classList.remove('waiting');
  $('#barbox').setAttribute('aria-valuenow', String(Math.floor(frac * 100)));
  setTitle();
  bar.style.width = `${(frac * 100).toFixed(1)}%`;
  $('#prog').textContent = progressText(e);
  $('#prog-path').textContent = e.path ?? '';
}

/* ---------- actions ---------- */
async function loadState() {
  try {
    S.state = await api('/api/state');
    if (!S.exp.out) S.exp.out = S.state.defaultOut;
    if (!S.state.detect.claude.found) S.exp.claude = false;
    if (!S.state.detect.codex.found) S.exp.codex = false;
    if (S.state.activeJob) setTimeout(() => attachJob(S.state.activeJob), 0);
  } catch (err) {
    S.error = err.message;
  }
  render();
}

async function doExport() {
  S.exp.out = $('#out')?.value.trim() || S.exp.out;
  try {
    const e = S.exp;
    const { job, out } = await api('/api/export', {
      claude: e.claude, codex: e.codex, history: e.history, dev: e.dev, out: e.out,
      secrets: e.secrets, ...(e.secrets === 'vault' ? { password: e.password, logins: e.logins, secretFiles: e.secretFiles } : {}),
    });
    if (out) S.exp.out = out;
    S.run = newRun(job);
    go('exportRun');
    S.expResult = await follow(job, onProgress);
    go('exportDone');
  } catch (err) {
    S.screen = 'exportPick';
    if (err.name === 'AbortError') S.info = 'Saving was cancelled. The half-written file was removed.';
    else S.error = err.message;
    S.exp.out = S.state.defaultOut;
    render();
  }
}

function rowsFromPlan(plan) {
  const byFrom = new Map();
  for (const p of plan.projects) {
    const r = byFrom.get(p.from) ?? { from: p.from, to: p.to, planned: p.to, tools: [], exists: p.existsOnThisMachine };
    if (!r.tools.includes(p.tool)) r.tools.push(p.tool);
    byFrom.set(p.from, r);
  }
  return [...byFrom.values()];
}

async function openBundle(file, label, isUpload) {
  S.impResult = null; // Back must not show the last import's end screen, whose Delete would act on this source
  S.imp = { file, label, isUpload, plan: null, rows: [], busy: true, installExtensions: true };
  S.error = null;
  render();
  try {
    const res = await api('/api/plan', { file });
    S.imp.plan = res.plan;
    S.imp.freeBytes = res.freeBytes;
    S.imp.running = res.running;
    S.imp.rows = rowsFromPlan(res.plan);
    S.imp.busy = false;
    go('importReview');
  } catch (err) {
    S.imp.busy = false;
    S.error = err.message;
    render();
  }
}

async function uploadAndOpen(f) {
  if (!f) return;
  S.imp.busy = true;
  S.error = null;
  render();
  try {
    const { file } = await api(`/api/upload?name=${encodeURIComponent(f.name)}`, f);
    await openBundle(file, f.name, true);
  } catch (err) {
    S.imp.busy = false;
    S.error = err.message;
    render();
  }
}

const checkTimers = {};
let searchTimer;
function onRowEdit(i, value) {
  const r = S.imp.rows[i];
  r.to = value;
  clearTimeout(checkTimers[i]);
  checkTimers[i] = setTimeout(async () => {
    try {
      const res = await api('/api/exists', { path: value || '.' });
      if (S.imp.rows[i] !== r || r.to !== value) return;
      r.exists = !!value && res.exists;
      // Update just this row and the meter, so typing doesn't lose focus or scroll position.
      $(`#st-${i}`).innerHTML = status(r);
      $(`#to-${i}`).classList.toggle('miss', !r.exists);
      const found = S.imp.rows.filter((x) => x.exists).length;
      const meter = $('.meter');
      if (meter) {
        meter.querySelectorAll('.track i').forEach((el, k) => el.classList.toggle('miss', !S.imp.rows[k].exists));
        const caps = meter.querySelectorAll('.cap span');
        caps[0].textContent = `${found} of ${plural(S.imp.rows.length, 'project folder')} found on this computer`;
        caps[1].textContent = S.imp.rows.length - found ? `${S.imp.rows.length - found} to check` : 'All set';
      }
    } catch {
      /* leave as is */
    }
  }, 250);
}

async function doImport(allowRunning = false) {
  const maps = S.imp.rows.filter((r) => r.to.trim() && r.to.trim() !== r.planned).map((r) => ({ from: r.from, to: r.to.trim() }));
  if (S.imp.snapshot) return bkJob('restore', { id: S.imp.snapshot.id, maps, allowRunning, installExtensions: !!S.imp.installExtensions, replace: !!S.imp.replace });
  try {
    const vaultPassword = S.imp.vaultPassword || undefined;
    const { job } = await api('/api/import', { file: S.imp.file, maps, allowRunning, installExtensions: !!S.imp.installExtensions, replace: !!S.imp.replace, ...(vaultPassword ? { vaultPassword } : {}) });
    S.run = newRun(job);
    go('importRun');
    S.impResult = await follow(job, onProgress);
    S.undo = null;
    go('importDone');
  } catch (err) {
    S.screen = 'importReview';
    S.error = null;
    S.info = null;
    if (err.name === 'AbortError') S.info = 'The import was cancelled. Your files are as they were before.';
    else if (err.name === 'AgentsRunningError') S.imp.running = err.running;
    else if (err.name === 'ProcessCheckError') {
      S.imp.checkFailed = true;
      S.error = "Couldn't check whether Claude Code or Codex is open. Close them, then press Import anyway.";
    } else if (err.name === 'NotEnoughSpaceError') S.error = `This drive is too full. The import needs about ${mb(err.needed)} and ${mb(err.free)} is free. Free up some space, then press Import again. Nothing was changed.`;
    else S.error = err.message;
    render();
  }
}

function bkBody(extra = {}) {
  return { dir: S.bk.dir, password: S.bk.password, ...extra };
}

async function bkOpen() {
  const b = S.bk;
  b.busy = true;
  S.error = null;
  render();
  try {
    const res = await api(b.creating ? '/api/repo/init' : '/api/repo/open', bkBody());
    b.dir = res.dir;
    b.creating = false;
    b.password2 = '';
    const list = b.snaps === null || res.snapshots.length ? res : await api('/api/repo/open', bkBody());
    Object.assign(b, { snaps: list.snapshots, packBytes: list.packBytes || 0, busy: false });
    noteSnapshots(list.snapshots);
    S.state.repo = b.dir;
    go('backupList');
  } catch (err) {
    b.busy = false;
    S.error = err.message;
    render();
  }
}

async function bkRefresh() {
  const res = await api('/api/repo/open', bkBody());
  Object.assign(S.bk, { snaps: res.snapshots, packBytes: res.packBytes || 0 });
  noteSnapshots(res.snapshots);
}
/** Keep the start screen's "last snapshot" in step with the list just read. */
function noteSnapshots(snaps) {
  S.state.lastSnapshot = { dir: S.bk.dir, connected: true, count: snaps.length, lastAt: snaps[0]?.createdAt ?? null };
}

/** Look at where a snapshot would go before restoring it: the same check an import file gets. */
async function bkReview(id) {
  S.bk.opening = `restore ${id}`;
  S.error = null;
  render();
  try {
    const res = await api('/api/repo/plan', bkBody({ id }));
    S.impResult = null; // Back must not show the last import's end screen, whose Delete would act on this source
    S.imp = { file: '', label: '', isUpload: false, snapshot: { id }, plan: res.plan, rows: rowsFromPlan(res.plan), freeBytes: res.freeBytes, running: res.running, busy: false, installExtensions: false };
    S.bk.opening = null;
    go('importReview');
  } catch (err) {
    S.bk.opening = null;
    S.error = err.message;
    render();
  }
}

async function bkFiles(id) {
  S.bk.opening = `files ${id}`;
  S.error = null;
  render();
  try {
    const res = await api('/api/repo/files', bkBody({ id }));
    S.files = { id, createdAt: res.createdAt, host: res.host, all: res.files, keys: new Set(res.keys), cwd: '', q: '', sel: new Set(), to: S.files?.to || dirOf(S.state.defaultOut) };
    S.bk.opening = null;
    go('backupFiles');
  } catch (err) {
    S.bk.opening = null;
    S.error = err.message;
    render();
  }
}

async function loadCopies() {
  try {
    S.copies = (await api('/api/backups')).backups;
    if (S.state) S.state.backups = S.copies;
  } catch (err) {
    S.copies ??= [];
    S.error = err.message;
  }
  if (S.screen === 'undoPick') render();
}

/** Put back or delete a copy made before an import: the first click asks, the second does it. */
async function copyAction(what, dir) {
  if (S.undo?.busy) return;
  S.error = null;
  if (S.undo?.ask?.dir !== dir || S.undo.ask.what !== what) {
    S.undo = { ask: { dir, what } };
    return render();
  }
  S.undo = { busy: what === 'undo' ? 'Putting the files back. This can take a few minutes…' : 'Deleting…' };
  render();
  try {
    if (what === 'undo') S.undo = { done: await api('/api/undo', { dir }) };
    else {
      await api('/api/backups/delete', { dir });
      S.undo = null;
      S.info = 'Deleted that copy.';
    }
  } catch (err) {
    S.undo = null;
    S.error = err.message;
  }
  await loadCopies();
}

async function changePassword() {
  const p = S.newPw;
  const next = p.a; // the boxes can still be typed in while this runs
  p.busy = true;
  S.error = null;
  render();
  try {
    await api('/api/repo/password', bkBody({ newPassword: next }));
    S.bk.password = next;
    S.newPw = { a: '', b: '', busy: false };
    S.show = {};
    S.bk.result = { kind: 'password' };
    go('backupList');
  } catch (err) {
    p.busy = false;
    S.error = err.message;
    render();
  }
}

const BK_JOBS = {
  save: { path: '/api/repo/save', title: 'Saving the file', sub: 'Writing the snapshot into one move file.', cancelNote: CANCEL_NOTES.save, phaseNames: { pack: 'Saving' } },
  files: { path: '/api/repo/restore-files', title: 'Copying the files', sub: 'They go into a new folder. Nothing you use now is changed.', cancelNote: CANCEL_NOTES.files, phaseNames: { unpack: 'Copying' } },
  snapshot: { path: '/api/repo/snapshot', title: 'Taking a snapshot', sub: 'Only what changed since the last snapshot is stored. The first one reads everything and can take 10 minutes or more.', cancelNote: 'Cancelling stops safely. Earlier snapshots are not touched.', phaseNames: { collect: 'Reading', pack: 'Saving' } },
  verify: { path: '/api/repo/verify', title: 'Checking the backups', sub: 'Every piece of every snapshot is read, decrypted and checked.', cancelNote: 'Cancelling only stops the check.', phaseNames: { unpack: 'Checked' }, body: { full: true } },
  prune: { path: '/api/repo/prune', title: 'Cleaning up', sub: 'Removing old snapshots and the space only they used.', cancelNote: CANCEL_NOTES.prune, noProgress: true },
  restore: { path: '/api/repo/restore', title: 'Restoring the snapshot', sub: 'Backing up what is here now, then writing the files from the snapshot.', cancelNote: 'Cancelling puts your current files back as they were.', phaseNames: { unpack: 'Reading the snapshot' } },
};

async function bkJob(kind, extra = {}) {
  const j = BK_JOBS[kind];
  S.bk.result = null;
  let back = kind === 'files' ? 'backupFiles' : kind === 'save' ? 'backupSave' : kind === 'restore' ? 'importReview' : 'backupList'; // where a failure returns to
  // Show the job at once: opening the folder takes a moment, and another click meanwhile would get lost.
  S.run = newRun(null, { title: j.title, sub: j.sub, cancelNote: j.cancelNote, phaseNames: j.phaseNames, noProgress: j.noProgress });
  go('backupRun');
  try {
    const { job } = await api(j.path, bkBody({ ...(j.body || {}), ...extra }));
    S.run.job = job;
    const cancel = $('#cancel-job');
    if (cancel) cancel.disabled = false;
    const data = await follow(job, onProgress);
    S.bk.result = { kind, data };
    back = 'backupList';
  } catch (err) {
    if (err.busyJob) return; // the running job is shown instead
    if (err.name === 'AbortError') S.info = kind === 'restore' ? 'The restore was cancelled. Your files are as they were before.' : kind === 'files' ? 'Cancelled. The files copied so far were removed.' : kind === 'save' ? 'Cancelled. The half-written file was removed.' : 'Stopped. Nothing already saved was changed.';
    else if (err.name === 'AgentsRunningError') {
      S.imp.running = err.running;
      S.error = 'Close Claude Code and Codex, then press Restore again.';
    } else if (err.name === 'ProcessCheckError') {
      S.imp.checkFailed = true;
      S.error = "Couldn't check whether Claude Code or Codex is open. Close them, then press Restore anyway.";
    } else if (err.name === 'NotEnoughSpaceError') S.error = `This drive is too full. It needs about ${mb(err.needed)} and ${mb(err.free)} is free.`;
    else S.error = err.message;
  }
  const keep = { error: S.error, info: S.info };
  try {
    await bkRefresh();
    if (kind === 'restore') S.state.backups = (await api('/api/backups')).backups;
  } catch {
    /* keep the old list */
  }
  S.run = null;
  go(back);
  Object.assign(S, keep);
  render();
}

async function copy(text, btn) {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text;
    document.body.append(ta);
    ta.select();
    try {
      document.execCommand('copy');
    } catch {
      /* ignore */
    }
    ta.remove();
  }
  const old = btn.innerHTML;
  btn.innerHTML = `${ic('check')}Copied`;
  setTimeout(() => (btn.innerHTML = old), 1500);
}

/* ---------- render + events ---------- */
/* ---------- folder picker ---------- */
function pickerView() {
  const p = S.pick;
  return `<div class="modal-back" id="pick-back"><div class="modal" role="dialog" aria-modal="true" aria-label="Choose a folder">
    <h3>Choose a folder</h3>
    <div class="places">${(p.places || []).map((x) => `<button class="btn small" type="button" data-pick="${esc(x.path)}">${esc(x.name)}</button>`).join('')}</div>
    <div class="path">${ic('folder')}<input id="pick-path" value="${esc(p.path || '')}" spellcheck="false" autocomplete="off" aria-label="Folder path"></div>
    <div class="dirlist" id="pick-list" tabindex="-1">
      ${p.loading ? '<p class="muted">Loading…</p>' : ''}
      ${p.parent ? `<button type="button" class="dir up" data-pick="${esc(p.parent)}">${ic('undo')}Up one level</button>` : ''}
      ${(p.dirs || []).map((d) => `<button type="button" class="dir" data-pick="${esc(d.path)}">${ic('folder')}<span>${esc(d.name)}</span></button>`).join('')}
      ${!p.loading && !(p.dirs || []).length ? '<p class="muted">No folders inside this one.</p>' : ''}
    </div>
    ${p.error ? `<div class="note bad" role="alert">${ic('alert')}<span>${esc(p.error)}</span></div>` : ''}
    <div class="actions"><button class="btn primary" type="button" id="pick-use" ${p.path ? '' : 'disabled'}>${ic('check')}Use this folder</button><button class="btn link" type="button" id="pick-cancel">Cancel</button></div>
  </div></div>`;
}
const dirOf = (p) => {
  const d = (p || '').replace(/[\\/][^\\/]*$/, '');
  return /^[A-Za-z]:$/.test(d) ? d + '\\' : d;
};
const baseOf = (p) => (p || '').split(/[\\/]/).pop();
let pickGen = 0; // a newer request, or closing the picker, makes older answers stale
async function pickLoad(path) {
  if (!S.pick) return;
  const gen = ++pickGen;
  S.pick = { ...S.pick, loading: true, error: null };
  render();
  let next;
  try {
    next = { ...(await api('/api/dirs', { path })), loading: false };
  } catch (err) {
    next = { loading: false, error: err.message };
  }
  if (gen !== pickGen || !S.pick) return;
  S.pick = { ...S.pick, ...next };
  render();
}
function pickClose() {
  pickGen++;
  S.pick = null;
}
function pickCancel() {
  const { target } = S.pick;
  pickClose();
  render();
  $(`[data-choose="${target}"]`)?.focus();
}
function pickOpen(target) {
  if (target === 'out') S.exp.out = $('#out')?.value.trim() || S.exp.out;
  const start = target === 'files' ? S.files.to : target === 'save' ? S.save.to : target === 'out' ? dirOf(S.exp.out) : S.bk.dir && !S.bk.creating ? S.bk.dir : dirOf(S.bk.dir);
  pickGen++;
  S.pick = { target, path: start, dirs: [], places: [] };
  return pickLoad(start);
}
function pickUse() {
  const p = S.pick;
  const sep = p.sep || S.state?.sep || '/';
  const dir = p.path.replace(/[\\/]+$/, '') || p.path;
  const join = (a, b) => (a.endsWith(sep) ? a + b : a + sep + b);
  if (p.target === 'out') S.exp.out = join(dir, baseOf(S.exp.out) || baseOf(S.state.defaultOut));
  else if (p.target === 'files') S.files.to = dir;
  else if (p.target === 'save') S.save.to = dir;
  else S.bk.dir = S.bk.creating && baseOf(dir) !== 'agent-move-repo' ? join(dir, 'agent-move-repo') : dir;
  pickClose();
  render();
  $(`[data-choose="${p.target}"]`)?.focus();
}

/* ---------- a job started earlier (another tab, or before a refresh) ---------- */
async function attachJob(j) {
  if (!j || (S.run?.job === j.id && S.run.following)) return;
  pickClose();
  S.run = { job: j.id, kind: j.kind, title: j.title, detail: j.detail, last: j.last, startedAt: j.startedAt, lastAt: j.lastAt || j.startedAt, following: true,
    phaseNames: j.kind === 'verify' ? { unpack: 'Checked' } : j.kind === 'snapshot' ? { collect: 'Reading', pack: 'Saving' } : j.kind === 'restore' ? { unpack: 'Reading the snapshot' } : j.kind === 'files' ? { unpack: 'Copying' } : j.kind === 'save' ? { pack: 'Saving' } : undefined, noProgress: j.kind === 'prune' };
  go('jobRun');
  let msg = null, failed = null, data = null;
  try {
    data = await follow(j.id, onProgress);
  } catch (err) {
    if (err.name === 'AbortError') msg = 'Cancelled. Nothing already saved was changed.';
    else failed = err.message;
  }
  S.run = null;
  try {
    const st = await api('/api/state');
    S.state = { ...S.state, ...st };
  } catch {
    /* keep the old state */
  }
  if (data && j.kind === 'export') {
    S.expResult = data;
    S.exp.out = data.out;
    return go('exportDone');
  }
  if (data && j.kind === 'import') {
    // This tab may not have opened the file: take its identity from the job, never from another bundle.
    S.imp = { file: data.file, label: baseOf(data.file), isUpload: false, plan: data.plan, rows: [], busy: false, installExtensions: true };
    S.impResult = data;
    S.undo = null;
    return go('importDone');
  }
  if (data) {
    S.bk.result = { kind: j.kind, data };
    if (S.bk.password && S.bk.dir) {
      try {
        await bkRefresh();
        return go('backupList');
      } catch {
        /* fall through */
      }
    }
    msg = `${j.title} finished. Open the backup folder to see the result.`;
  }
  go(['snapshot', 'verify', 'prune', 'restore', 'files', 'save'].includes(j.kind) ? 'backup' : j.kind === 'export' ? 'exportPick' : j.kind === 'import' ? 'importOpen' : 'home');
  if (j.kind === 'export' && msg) msg = 'Saving was cancelled. The half-written file was removed.';
  if (S.screen === 'backup') S.bk.dir ||= S.state?.repo || '';
  S.info = msg;
  S.error = failed;
  render();
}

/** A way to find the focused control again after the screen is drawn anew. */
function focusKey(el) {
  if (!el || !$('#screen').contains(el)) return null;
  if (el.id) return (r) => r.querySelector(`#${CSS.escape(el.id)}`);
  if (el.type === 'radio') return (r) => r.querySelector(`input[name="${el.name}"][value="${el.value}"]`);
  const [k] = Object.keys(el.dataset);
  if (!k) return null;
  const v = el.dataset[k];
  return (r) => [...r.querySelectorAll('button, input')].find((x) => x.dataset[k] === v && x.tagName === el.tagName);
}

let drawn = null; // the screen drawn last
function render() {
  rail();
  setTitle();
  const v = views[S.screen] ?? views.home;
  const needsState = !['home', 'closed'].includes(S.screen) && !S.state;
  const active = document.activeElement;
  const find = focusKey(active);
  const caret = find && ['text', 'password', 'search'].includes(active.type) ? [active.selectionStart, active.selectionEnd] : null;
  $('#screen').innerHTML = (needsState ? '<p class="loading">Looking at this computer…</p>' : v()) + (S.pick ? pickerView() : '');
  if (S.pick) $('#pick-list')?.focus();
  else if (drawn && drawn !== S.screen) {
    // A new screen: start keyboard and screen reader users at its heading.
    const h = $('#screen h2');
    h?.setAttribute('tabindex', '-1');
    h?.focus({ preventScroll: true });
  } else if (find) {
    const el = find($('#screen'));
    el?.focus({ preventScroll: true });
    if (el && caret) el.setSelectionRange(...caret);
  }
  drawn = S.screen;
}

window.addEventListener('popstate', (e) => {
  const want = e.state?.screen || 'home';
  if (S.pick) pickClose();
  // A job is on screen: stay with it (Cancel is the way out).
  if (jobShowing()) return history.pushState({ screen: 'home' }, '');
  S.screen = canShow(want) ? want : 'home';
  S.error = S.info = null;
  if (S.screen === 'undoPick') { S.undo = null; void loadCopies(); }
  render();
});

document.addEventListener('click', async (e) => {
  const t = e.target.closest('button, [data-go]');
  if (!t) return;
  if (t.dataset.themeSet) {
    theme = t.dataset.themeSet;
    try {
      localStorage.setItem('am-theme', theme);
    } catch {
      /* ignore */
    }
    applyTheme();
    return;
  }
  if (t.dataset.go) {
    if (t.dataset.go === 'undoPick') {
      S.undo = null;
      S.copies = null;
      void loadCopies();
    }
    if (t.dataset.go === 'backup') {
      if (S.bk.snaps && S.bk.password) return go('backupList');
      S.bk.dir ||= S.state?.repo || S.state?.repoSuggestion || '';
      S.bk.creating = !S.state?.repo;
    }
    return go(t.dataset.go);
  }
  if (t.dataset.choose) return pickOpen(t.dataset.choose);
  if (t.dataset.pick) return pickLoad(t.dataset.pick);
  if (t.id === 'pick-use') return pickUse();
  if (t.id === 'pick-cancel') return pickCancel();
  if (t.dataset.copy !== undefined) return copy(t.dataset.copy, t);
  if (t.dataset.reveal) return api('/api/reveal', { path: t.dataset.reveal }).catch(() => {});
  if (t.dataset.show) {
    const id = t.dataset.show;
    S.show[id] = !S.show[id];
    $(`#${id}`).type = S.show[id] ? 'text' : 'password';
    t.textContent = S.show[id] ? 'Hide' : 'Show';
    t.setAttribute('aria-pressed', String(S.show[id]));
    return;
  }
  if (t.dataset.restore) return bkReview(t.dataset.restore);
  if (t.dataset.files) return bkFiles(t.dataset.files);
  if (t.dataset.savesnap) {
    const x = S.bk.snaps.find((s) => s.id === t.dataset.savesnap);
    S.save = { id: x.id, createdAt: x.createdAt, host: x.host, bytes: x.stats.bytes, to: S.save?.to || dirOf(S.state.defaultOut) };
    return go('backupSave');
  }
  if (t.dataset.cwd !== undefined) {
    Object.assign(S.files, { cwd: t.dataset.cwd, q: '' });
    return render();
  }
  if (t.dataset.bundle) return openBundle(t.dataset.bundle, t.dataset.bundle.split(/[\\/]/).pop(), false);
  if (t.dataset.undo) return copyAction('undo', t.dataset.undo);
  if (t.dataset.delcopy) return copyAction('delete', t.dataset.delcopy);
  switch (t.id) {
    case 'do-export':
      t.disabled = true;
      return doExport();
    case 'gen-pw':
      try {
        const { password } = await api('/api/generate-password', {});
        Object.assign(S.exp, { password, password2: password, generated: true });
      } catch (err) {
        S.error = err.message;
      }
      return render();
    case 'do-import':
      t.disabled = true;
      return doImport();
    case 'import-anyway':
      t.disabled = true;
      return doImport(true);
    case 'cancel-job':
      if (!S.run?.job) return;
      S.run.cancelling = true;
      t.disabled = true;
      t.textContent = 'Cancelling…';
      return api(`/api/jobs/${S.run.job}/cancel`, {}).catch(() => {});
    case 'bk-open':
      return bkOpen();
    case 'bk-mode':
      S.bk.creating = !S.bk.creating;
      S.error = null;
      return render();
    case 'bk-snap':
      return bkJob('snapshot');
    case 'bk-verify':
      return bkJob('verify');
    case 'bk-prune':
      return bkJob('prune');
    case 'bk-newpw':
      S.newPw = { a: '', b: '', busy: false };
      return go('backupPassword');
    case 'save-pw':
      return changePassword();
    case 'save-snap':
      t.disabled = true;
      return bkJob('save', { id: S.save.id, to: S.save.to });
    case 'bk-lock':
      Object.assign(S.bk, { password: '', password2: '', snaps: null, result: null });
      S.newPw = { a: '', b: '', busy: false };
      S.files = S.save = null;
      S.show = {};
      if (S.imp.snapshot) S.imp = { file: '', plan: null, rows: [] };
      return go('backup');
    case 'files-none':
      S.files.sel.clear();
      return render();
    case 'files-copy':
      t.disabled = true;
      return bkJob('files', { id: S.files.id, paths: [...S.files.sel], to: S.files.to });
    case 'drop':
      return $('#picker').click();
    case 'open-path': {
      const v = $('#bundle-path').value.trim();
      if (v) openBundle(v, v.split(/[\\/]/).pop(), false);
      return;
    }
    case 'delete-bundle':
      if (!S.imp.confirmDelete) {
        S.imp.confirmDelete = true;
        return render();
      }
      try {
        await api('/api/delete-bundle', { file: S.imp.file });
        S.imp.deleted = true;
      } catch (err) {
        S.error = err.message;
      }
      return render();
    case 'undo-import':
      if (!S.undo?.confirm) {
        S.undo = { confirm: true };
        return render();
      }
      t.disabled = true; // it can take minutes: another click must not start it again
      t.textContent = 'Putting the files back…';
      try {
        S.undo = { done: await api('/api/undo', { dir: S.impResult.backupDir }) };
      } catch (err) {
        S.undo = null;
        S.error = err.message;
      }
      return render();
  }
});

document.addEventListener('change', (e) => {
  const id = e.target.id;
  const sel = e.target.dataset.sel;
  if (sel !== undefined) {
    const set = S.files.sel;
    if (e.target.checked) {
      for (const x of set) if (x.startsWith(sel + '/')) set.delete(x); // the folder covers them now
      set.add(sel);
    } else set.delete(sel);
  } else if (id === 'c-claude') S.exp.claude = e.target.checked;
  else if (id === 'c-codex') S.exp.codex = e.target.checked;
  else if (id === 'c-history') S.exp.history = e.target.checked;
  else if (e.target.name === 'secrets') S.exp.secrets = e.target.value;
  else if (id === 'c-logins') S.exp.logins = e.target.checked;
  else if (id === 'c-secretfiles') S.exp.secretFiles = e.target.checked;
  else if (id === 'c-dev') S.exp.dev = e.target.checked;
  else if (id === 'c-ext') S.imp.installExtensions = e.target.checked;
  else if (id === 'c-replace') S.imp.replace = e.target.checked;
  else if (id === 'picker') return uploadAndOpen(e.target.files?.[0]);
  else return;
  S.exp.out = $('#out')?.value ?? S.exp.out;
  const y = window.scrollY;
  render();
  window.scrollTo(0, y);
});
document.addEventListener('input', (e) => {
  if (e.target.id === 'out') S.exp.out = e.target.value;
  if (e.target.id === 'files-to') S.files.to = e.target.value;
  if (e.target.id === 'save-to') {
    S.save.to = e.target.value.trim();
    $('#save-snap').disabled = !S.save.to;
  }
  if (e.target.id === 'new-pw' || e.target.id === 'new-pw2') {
    S.newPw[e.target.id === 'new-pw' ? 'a' : 'b'] = e.target.value;
    $('#save-pw').disabled = !newPwReady();
  }
  if (e.target.id === 'files-q') {
    S.files.q = e.target.value;
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => S.screen === 'backupFiles' && render(), 150);
  }
  if (e.target.id === 'pw1' || e.target.id === 'pw2') {
    S.exp[e.target.id === 'pw1' ? 'password' : 'password2'] = e.target.value;
    S.exp.generated = false;
    const ok = vaultReady(S.exp);
    const btn = $('#do-export');
    if (btn) btn.disabled = !ok;
    const hint = $('#pw-hint');
    if (hint) hint.textContent = pwHint(S.exp);
  }
  if (e.target.id === 'vault-pw') S.imp.vaultPassword = e.target.value;
  if (['bk-dir', 'bk-pw', 'bk-pw2'].includes(e.target.id)) {
    const k = { 'bk-dir': 'dir', 'bk-pw': 'password', 'bk-pw2': 'password2' }[e.target.id];
    S.bk[k] = e.target.id === 'bk-dir' ? e.target.value.trim() : e.target.value;
    const b = S.bk;
    const ok = b.password.length >= MIN_PW && (!b.creating || b.password === b.password2) && !!b.dir;
    const btn = $('#bk-open');
    if (btn) btn.disabled = !ok;
  }
  if (e.target.dataset.row !== undefined) onRowEdit(+e.target.dataset.row, e.target.value);
});
document.addEventListener('keydown', (e) => {
  if (S.pick && e.key === 'Escape') return pickCancel();
  if (S.pick && e.key === 'Enter' && e.target.id === 'pick-path') return pickLoad(e.target.value.trim());
  if (e.key === 'Enter' && e.target.id === 'bundle-path') $('#open-path')?.click();
  if (e.key === 'Enter' && ['bk-pw', 'bk-pw2'].includes(e.target.id) && !$('#bk-open')?.disabled) $('#bk-open').click();
  if (e.key === 'Enter' && ['new-pw', 'new-pw2'].includes(e.target.id) && !$('#save-pw')?.disabled) $('#save-pw').click();
});
document.addEventListener('dragover', (e) => {
  if (S.screen !== 'importOpen') return;
  e.preventDefault();
  $('#drop')?.classList.add('over');
});
document.addEventListener('dragleave', (e) => {
  if (!e.relatedTarget) $('#drop')?.classList.remove('over');
});
document.addEventListener('drop', (e) => {
  if (S.screen !== 'importOpen') return;
  e.preventDefault();
  $('#drop')?.classList.remove('over');
  uploadAndOpen(e.dataTransfer?.files?.[0]);
});

/* Presence: tells the server the window is open. If the server goes away, say so. */
function watchServer() {
  const es = new EventSource(`/api/presence?t=${encodeURIComponent(token)}`);
  let fails = 0;
  es.onopen = () => (fails = 0);
  es.onerror = () => {
    if (++fails >= 3) {
      es.close();
      S.screen = 'closed';
      render();
    }
  };
}

document.querySelectorAll('.theme-slot').forEach((s) => (s.innerHTML = themeSwitch()));
applyTheme();
history.replaceState({ screen: 'home' }, '');
render();
watchServer();
loadState();
