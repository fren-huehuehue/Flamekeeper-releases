import fs from 'node:fs';
import path from 'node:path';
import { unzip, zip, type Unzipped, type Zippable } from 'fflate';
import { ConfigFileName } from '../shared/serverConfig';
import type { BackupInfo } from '../shared/types';

// Zip backups of the savegame folder plus enshrouded_server.json: <yyyyMMdd-HHmmss>[-label].zip. Same layout as
// the WPF version, so old backups restore as well.

const ConfigEntry = 'config/' + ConfigFileName;
const SavePrefix = 'savegame/';

// Made by hand: never cleaned up ("handmatig" from 0.1.x)
export const isManual = (label: string) => label === 'manual' || label === 'handmatig';

export function listBackups(backupDir: string): BackupInfo[] {
  let names: string[];
  try { names = fs.readdirSync(backupDir).filter((n) => n.toLowerCase().endsWith('.zip')); } catch { return []; }
  const out: BackupInfo[] = [];
  for (const name of names) {
    try {
      const stat = fs.statSync(path.join(backupDir, name));
      const base = name.slice(0, -4);
      const dash = base.indexOf('-', 9);
      out.push({ name, created: stat.mtime.toISOString(), size: stat.size, label: base.length > 16 && dash > 0 ? base.slice(dash + 1) : '' });
    } catch { /* removed meanwhile */ }
  }
  return out.sort((a, b) => b.created.localeCompare(a.created));
}

const two = (n: number) => String(n).padStart(2, '0');
const stamp = (d: Date) => `${d.getFullYear()}${two(d.getMonth() + 1)}${two(d.getDate())}-${two(d.getHours())}${two(d.getMinutes())}${two(d.getSeconds())}`;

function walk(dir: string, rel = ''): string[] {
  const out: string[] = [];
  for (const e of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
    const r = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) out.push(...walk(dir, r));
    else if (e.isFile()) out.push(r);
  }
  return out;
}

const zipAsync = (files: Zippable) => new Promise<Uint8Array>((resolve, reject) => zip(files, { level: 6 }, (e, data) => (e ? reject(e) : resolve(data))));
const unzipAsync = (data: Uint8Array) => new Promise<Unzipped>((resolve, reject) => unzip(data, (e, files) => (e ? reject(e) : resolve(files))));

// Node opens files with full sharing, so a backup works while the server is running (it saves a few files at a
// time; a backup right after a clean stop is the safest). Compression runs off the main thread.
export async function createBackup(serverDir: string, saveDir: string, backupDir: string, label = ''): Promise<string> {
  fs.mkdirSync(backupDir, { recursive: true });
  const nameNow = () => stamp(new Date()) + (label.length > 0 ? '-' + label : '') + '.zip';
  let name = nameNow();
  // Two backups in the same second must not overwrite each other: wait for the next one
  while (fs.existsSync(path.join(backupDir, name))) {
    await new Promise((r) => setTimeout(r, 250));
    name = nameNow();
  }
  const files: Zippable = {};
  if (fs.existsSync(saveDir)) {
    for (const rel of walk(saveDir)) {
      const full = path.join(saveDir, rel);
      files[SavePrefix + rel] = [fs.readFileSync(full), { mtime: fs.statSync(full).mtime }];
    }
  }
  const config = path.join(serverDir, ConfigFileName);
  if (fs.existsSync(config)) files[ConfigEntry] = [fs.readFileSync(config), { mtime: fs.statSync(config).mtime }];
  const target = path.join(backupDir, name);
  const tmp = target + '.tmp';
  fs.writeFileSync(tmp, await zipAsync(files));
  fs.renameSync(tmp, target);
  return target;
}

// Replaces the savegame folder with the backup's; the server must be stopped
export async function restoreBackup(zipPath: string, serverDir: string, saveDir: string, includeConfig: boolean): Promise<void> {
  const files = await unzipAsync(fs.readFileSync(zipPath));
  fs.mkdirSync(saveDir, { recursive: true });
  for (const rel of walk(saveDir)) fs.rmSync(path.join(saveDir, rel), { force: true });
  const root = path.resolve(saveDir).toLowerCase() + path.sep;
  for (const [entry, data] of Object.entries(files)) {
    if (entry.startsWith(SavePrefix) && !entry.endsWith('/')) {
      const dest = path.resolve(saveDir, entry.slice(SavePrefix.length));
      if (!dest.toLowerCase().startsWith(root)) continue; // no paths outside the folder
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, data);
    } else if (includeConfig && entry === ConfigEntry) {
      fs.writeFileSync(path.join(serverDir, ConfigFileName), data);
    }
  }
}

// Keeps the newest <keep> automatic backups; ones made by hand are kept as well. `except` is never removed.
export function pruneBackups(backupDir: string, keep: number, except?: string): number {
  if (keep <= 0) return 0;
  let removed = 0;
  for (const b of listBackups(backupDir).filter((b) => !isManual(b.label)).slice(keep)) {
    if (b.name === except) continue;
    try {
      fs.rmSync(path.join(backupDir, b.name));
      removed++;
    } catch { /* in use */ }
  }
  return removed;
}

// Entry names are stored as plain text in a zip
export function backupHasConfig(zipPath: string): boolean {
  const data = fs.readFileSync(zipPath);
  return data.includes(Buffer.from(ConfigEntry, 'utf8'));
}
