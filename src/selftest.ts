import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { exportBundle } from './export.js';
import { importBundle } from './import.js';
import { resolveLocations } from './locations.js';

/** Export and import a synthetic profile in a temp folder. Used to check the installed package works. */
export async function selfTest(): Promise<void> {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'agent-move-selftest-'));
  const put = async (p: string, d: string) => {
    await fsp.mkdir(path.dirname(p), { recursive: true });
    await fsp.writeFile(p, d);
  };
  try {
    const oldHome = path.join(root, 'old');
    const newHome = path.join(root, 'new');
    const proj = path.join(oldHome, 'code', 'app');
    await put(path.join(oldHome, '.claude', 'CLAUDE.md'), 'self-test');
    await put(path.join(oldHome, '.claude', '.credentials.json'), '{"token":"x"}');
    await put(path.join(oldHome, '.claude.json'), JSON.stringify({ oauthAccount: {}, projects: { [proj]: {} } }));
    await put(path.join(oldHome, '.codex', 'auth.json'), '{}');
    await put(path.join(oldHome, '.codex', 'config.toml'), `[projects.${JSON.stringify(proj)}]\ntrust_level = "trusted"\n`);
    const bundle = path.join(root, 'b.agentmove.tgz');
    await exportBundle(resolveLocations({ home: oldHome }, {}), { out: bundle, claude: true, codex: true, history: true });
    await importBundle(bundle, resolveLocations({ home: newHome }, {}), {
      maps: [], dryRun: false, backup: true, claude: true, codex: true, allowRunning: true,
    });
    const check = (ok: boolean, what: string) => {
      if (!ok) throw new Error(`self-test failed: ${what}`);
    };
    check((await fsp.readFile(path.join(newHome, '.claude', 'CLAUDE.md'), 'utf8')) === 'self-test', 'CLAUDE.md moved');
    check(!(await fsp.access(path.join(newHome, '.claude', '.credentials.json')).then(() => true, () => false)), 'credentials left out');
    check(!(await fsp.access(path.join(newHome, '.codex', 'auth.json')).then(() => true, () => false)), 'auth.json left out');
    const cj = JSON.parse(await fsp.readFile(path.join(newHome, '.claude.json'), 'utf8')) as { projects: Record<string, unknown> };
    // Claude Code on Windows keys projects with forward slashes (C:/Users/...).
    const want = path.join(newHome, 'code', 'app');
    check(Object.keys(cj.projects)[0] === (process.platform === 'win32' ? want.replace(/\\/g, '/') : want), 'project path rewritten');
    const toml = await fsp.readFile(path.join(newHome, '.codex', 'config.toml'), 'utf8');
    check(toml.includes(JSON.stringify(path.join(newHome, 'code', 'app'))), 'Codex trust path rewritten');
  } finally {
    await fsp.rm(root, { recursive: true, force: true });
  }
}
