import fsp from 'node:fs/promises';
import path from 'node:path';
import { exists, timestamp } from './fsutil.js';
import { BACKUP_INFO, type BackupInfo } from './import.js';
import type { Locations } from './locations.js';

export interface BackupEntry {
  dir: string;
  info: BackupInfo;
}

/** Backups made by import, newest first. */
export async function listBackups(loc: Locations): Promise<BackupEntry[]> {
  const root = path.join(loc.home, '.agent-move-backups');
  let names: string[] = [];
  try {
    names = await fsp.readdir(root);
  } catch {
    return [];
  }
  const out: BackupEntry[] = [];
  for (const name of names.sort().reverse()) {
    const dir = path.join(root, name);
    try {
      const info = JSON.parse(await fsp.readFile(path.join(dir, BACKUP_INFO), 'utf8')) as BackupInfo;
      if (!info.usedAt) out.push({ dir, info }); // already moved back by a rollback
    } catch {
      /* not one of ours, or an older backup without backup.json */
    }
  }
  return out;
}

export interface RestoreResult {
  restored: string[];
  /** Where the files that were in place before the restore were moved. Nothing is deleted. */
  setAsideDir: string;
}

export interface RestoreOptions {
  /**
   * Move the backup back into place instead of copying it. Needs no extra disk space,
   * but uses the backup up: it can't be restored a second time. The automatic rollback
   * after a failed import uses this.
   */
  move?: boolean;
}

/** Undo an import: put back what the backup holds, moving the current files aside first. */
export async function restoreBackup(backupDir: string, opts: RestoreOptions = {}): Promise<RestoreResult> {
  const infoPath = path.join(backupDir, BACKUP_INFO);
  const info = JSON.parse(await fsp.readFile(infoPath, 'utf8')) as BackupInfo;
  if (info.usedAt) throw new Error(`This backup was already restored on ${info.usedAt}; its files are back in place.`);
  const aside = path.join(backupDir, `replaced-${timestamp()}`);
  const restored: string[] = [];
  for (const t of info.targets) {
    if (await exists(t.path)) {
      await fsp.mkdir(aside, { recursive: true });
      await move(t.path, path.join(aside, t.name));
    }
    if (t.existed) {
      await fsp.mkdir(path.dirname(t.path), { recursive: true });
      if (opts.move) await move(path.join(backupDir, t.name), t.path);
      else await fsp.cp(path.join(backupDir, t.name), t.path, { recursive: true, verbatimSymlinks: true });
    }
    restored.push(t.path);
  }
  if (opts.move) await fsp.writeFile(infoPath, JSON.stringify({ ...info, usedAt: new Date().toISOString() }, null, 2));
  return { restored, setAsideDir: aside };
}

async function move(from: string, to: string): Promise<void> {
  try {
    await fsp.rename(from, to);
  } catch {
    // Different drive or locked folder: copy, then remove the original (retrying past antivirus locks).
    await fsp.cp(from, to, { recursive: true, verbatimSymlinks: true });
    try {
      await fsp.rm(from, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    } catch (e) {
      throw new Error(`Copied ${from} to ${to}, but couldn't remove the original (${(e as Error).message}). Close programs using it and try again.`);
    }
  }
}
