import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DefaultPcSettings, type PcSettings } from '../shared/types';
import { ServerExe } from './serverProcess';

// Flamekeeper's own settings in %APPDATA%\Flamekeeper\flamekeeper.json, per computer name in case the file is
// shared. Same file and format (PascalCase) as the WPF version, so an upgrade keeps everything.

// --profile <name> keeps a separate set of settings and remote identity (to test two Flamekeepers on one PC)
let profileName: string | null = null;
export const profile = () => profileName;
export function setProfile(name: string | null): void {
  profileName = name != null && /^[A-Za-z0-9_-]{1,32}$/.test(name) ? name : null;
}

export const machineName = () => process.env.COMPUTERNAME ?? os.hostname().toUpperCase();

export function dataDir(): string {
  const base = path.join(process.env.APPDATA ?? path.join(os.homedir(), 'AppData', 'Roaming'), 'Flamekeeper');
  return profileName == null ? base : path.join(base, 'profiles', profileName);
}

export const defaultBackupDir = () => path.join(os.homedir(), 'Documents', 'Flamekeeper', 'Backups');
export const defaultSteamCmdDir = () =>
  path.join(process.env.LOCALAPPDATA ?? path.join(os.homedir(), 'AppData', 'Local'), 'Flamekeeper', 'steamcmd');

export const effectiveBackupDir = (pc: PcSettings) => (pc.backupDir.trim().length > 0 ? pc.backupDir : defaultBackupDir());
export const effectiveSteamCmdDir = (pc: PcSettings) => (pc.steamCmdDir.trim().length > 0 ? pc.steamCmdDir : defaultSteamCmdDir());

// Where a new install goes by default: next to Steam, as Steam's own "Enshrouded Dedicated Server" tool would.
// Without Steam that folder needs admin rights, so a plain folder on C: instead.
const SteamServerDir = 'C:\\Program Files (x86)\\Steam\\steamapps\\common\\EnshroudedServer';
export const defaultInstallDir = () => (fs.existsSync('C:\\Program Files (x86)\\Steam') ? SteamServerDir : 'C:\\EnshroudedServer');

// The usual places: a Steam library (Steam's "Enshrouded Dedicated Server" tool) or a SteamCMD install
function guessServerDir(): string {
  const candidates = [SteamServerDir, 'C:\\Program Files\\Steam\\steamapps\\common\\EnshroudedServer'];
  for (const letter of 'CDEFGHIJKLMNOPQRSTUVWXYZ') {
    const root = `${letter}:\\`;
    if (!fs.existsSync(root)) continue;
    candidates.push(path.join(root, 'SteamLibrary', 'steamapps', 'common', 'EnshroudedServer'), path.join(root, 'EnshroudedServer'), path.join(root, 'Games', 'EnshroudedServer'));
  }
  return candidates.find((d) => fs.existsSync(path.join(d, ServerExe))) ?? '';
}

const settingsFile = () => path.join(dataDir(), 'flamekeeper.json');

type PascalPc = Record<string, unknown>;
const Keys: (keyof PcSettings)[] = ['serverDir', 'steamCmdDir', 'backupDir', 'keepBackups', 'autoBackupHours', 'backupOnStop', 'hideConsole', 'validateOnUpdate', 'keepAwake', 'discordMode', 'discordWebhook', 'discordPlayers', 'discordPing', 'discordMilestones', 'discordLeaveJokes', 'discordJokes', 'discordBot', 'discordChannel', 'discordStatus', 'discordStatusMessage', 'testBuilds'];
const pascal = (key: string) => key[0]!.toUpperCase() + key.slice(1);

export class AppSettings {
  private pcs: Record<string, PascalPc> = {};
  readonly current: PcSettings;

  constructor() {
    try {
      const loaded = JSON.parse(fs.readFileSync(settingsFile(), 'utf8').replace(/^\uFEFF/, '')) as { Pcs?: Record<string, PascalPc> };
      this.pcs = loaded.Pcs ?? {};
    } catch { /* missing or broken: defaults; the next save rewrites it */ }
    const machine = machineName();
    const key = Object.keys(this.pcs).find((k) => k.toLowerCase() === machine.toLowerCase());
    const stored = key != null ? this.pcs[key]! : null;
    const pc: PcSettings = { ...DefaultPcSettings };
    if (stored == null) pc.serverDir = guessServerDir();
    else {
      for (const k of Keys) {
        const v = stored[pascal(k)];
        if (typeof v === typeof DefaultPcSettings[k]) (pc as unknown as Record<string, unknown>)[k] = v;
      }
      // Before 0.9.0 a bot only answered commands next to the webhook; such a PC keeps its bot, now for everything
      if (stored.DiscordMode === undefined && pc.discordBot.length > 0) pc.discordMode = 'bot';
    }
    this.current = pc;
  }

  save(): void {
    const machine = machineName();
    for (const k of Object.keys(this.pcs)) if (k.toLowerCase() === machine.toLowerCase()) delete this.pcs[k];
    // Keys this version does not know (written by a newer one) stay
    const old = this.pcs[machine] ?? {};
    this.pcs[machine] = { ...old, ...Object.fromEntries(Keys.map((k) => [pascal(k), this.current[k]])) };
    writeAtomic(settingsFile(), JSON.stringify({ Pcs: this.pcs }, null, 2));
  }
}

// Writes through a temporary file, so a crash never leaves half a file
export function writeAtomic(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, text, 'utf8');
  fs.renameSync(tmp, file);
}
