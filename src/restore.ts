import fsp from 'node:fs/promises';
import path from 'node:path';
import { copyTree, exists, retryBusy, timestamp } from './fsutil.js';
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

/**
 * Undo an import: put back what the backup holds, moving the current files aside first.
 *
 * Each target is swapped by renames only: the backup is first staged next to the target (same
 * drive), then the current files are renamed aside and the staged copy renamed into place. If a
 * rename fails (a file is open, e.g. Claude Code or Codex is running), nothing is deleted, that
 * target is left exactly as it was, and the error says which targets were and weren't restored.
 */
export async function restoreBackup(backupDir: string, opts: RestoreOptions = {}): Promise<RestoreResult> {
  const infoPath = path.join(backupDir, BACKUP_INFO);
  const info = JSON.parse(await fsp.readFile(infoPath, 'utf8')) as BackupInfo;
  if (info.usedAt) throw new Error(`This backup was already restored on ${info.usedAt}; its files are back in place.`);
  const ts = timestamp();
  const aside = path.join(backupDir, `replaced-${ts}`);
  const restored: string[] = [];
  const failed: string[] = [];
  for (const t of info.targets) {
    if (t.restoredAt) continue; // moved back by an earlier rollback that stopped part-way
    const parent = path.dirname(t.path);
    const base = path.basename(t.path);
    const staged = path.join(parent, `${base}.agent-move-restore-${ts}`);
    const replaced = path.join(parent, `${base}.agent-move-replaced-${ts}`);
    const saved = path.join(backupDir, t.name);
    let stagedByMove = false;
    // Nothing was there before and nothing is there now (the import stopped before reaching it):
    // nothing to do. Don't even touch the folder, which may be on a network share that's offline.
    if (!t.existed && !(await exists(t.path))) continue;
    const rename = (a: string, b: string) => retryBusy(() => fsp.rename(a, b));
    try {
      await fsp.mkdir(parent, { recursive: true });
      // 1. Stage the backup next to the target. A rollback moves it (no extra space needed).
      if (t.existed) {
        if (opts.move) {
          try {
            await rename(saved, staged);
            stagedByMove = true;
          } catch {
            await copyTree(saved, staged);
          }
        } else await copyTree(saved, staged);
      }
      // 2. Rename the current files out of the way (same folder: a rename, never copy-then-delete).
      const hadCurrent = await exists(t.path);
      if (hadCurrent) await rename(t.path, replaced);
      // 3. Rename the staged backup into place; on failure put the current files back.
      if (t.existed) {
        try {
          await rename(staged, t.path);
        } catch (e) {
          if (hadCurrent) await rename(replaced, t.path).catch(() => {});
          throw e;
        }
      }
      // 4. Keep the replaced files in the backup folder (they stay next to the target if that's another drive).
      if (hadCurrent) {
        await fsp.mkdir(aside, { recursive: true });
        await fsp.rename(replaced, path.join(aside, t.name)).catch(() => {});
      }
      restored.push(t.path);
      if (stagedByMove) {
        t.restoredAt = new Date().toISOString();
        await fsp.writeFile(infoPath, JSON.stringify(info, null, 2));
      }
    } catch (e) {
      if (stagedByMove) await fsp.rename(staged, saved).catch(() => {});
      else await fsp.rm(staged, { recursive: true, force: true }).catch(() => {});
      failed.push(`${t.path} (${(e as NodeJS.ErrnoException).code ?? (e as Error).message})`);
    }
  }
  if (failed.length)
    throw new Error(
      `Could not restore ${failed.join(', ')}. A file there is probably in use: close Claude Code, Codex and the ChatGPT app (and any terminal or editor open in those folders), then try again. If it still fails, restart the computer and run the undo first.` +
        (restored.length ? ` Already restored: ${restored.join(', ')}.` : ''),
    );
  if (opts.move) await fsp.writeFile(infoPath, JSON.stringify({ ...info, usedAt: new Date().toISOString() }, null, 2));
  return { restored, setAsideDir: aside };
}
