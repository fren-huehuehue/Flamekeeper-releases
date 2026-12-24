import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { unzipSync } from 'fflate';
import { lines } from './proc';
import { SteamAppId } from './serverProcess';

// Installs and updates the dedicated server (Steam app 2278520) with SteamCMD, anonymous login.

const DownloadUrl = 'https://steamcdn-a.akamaihd.net/client/installer/steamcmd.zip';

export const steamCmdIn = (dir: string) => path.join(dir, 'steamcmd.exe');

export async function downloadSteamCmd(dir: string, log: (line: string) => void): Promise<string> {
  fs.mkdirSync(dir, { recursive: true });
  log(`Downloading SteamCMD to ${dir} ...`);
  const response = await fetch(DownloadUrl);
  if (!response.ok) throw new Error(`SteamCMD download failed (HTTP ${response.status}).`);
  const files = unzipSync(new Uint8Array(await response.arrayBuffer()));
  for (const [name, data] of Object.entries(files)) {
    if (name.endsWith('/')) continue;
    const target = path.resolve(dir, name);
    if (!target.toLowerCase().startsWith(path.resolve(dir).toLowerCase() + path.sep)) continue;
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, data);
  }
  log('SteamCMD is ready.');
  return steamCmdIn(dir);
}

// Streams SteamCMD's output line by line; returns the exit code (-1 when cancelled). SteamCMD updates itself on the
// first run. It writes UTF-8 (localised text such as "verifiëren").
export function updateServer(steamCmd: string, serverDir: string, validate: boolean, log: (line: string) => void, signal: AbortSignal): Promise<number> {
  fs.mkdirSync(serverDir, { recursive: true });
  const args = `+force_install_dir "${serverDir}" +login anonymous +app_update ${SteamAppId}${validate ? ' validate' : ''} +quit`;
  log(`> steamcmd ${args}`);
  return new Promise((resolve, reject) => {
    const child = spawn(steamCmd, [args], { cwd: path.dirname(steamCmd), windowsHide: true, windowsVerbatimArguments: true });
    const onLine = (line: string) => { if (line.trim().length > 0) log(line.trimEnd()); };
    lines(child.stdout, onLine);
    lines(child.stderr, onLine);
    const abort = () => {
      // SteamCMD starts helpers of its own; take the whole tree down
      if (child.pid != null) spawn('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true });
    };
    signal.addEventListener('abort', abort, { once: true });
    child.once('error', reject);
    child.once('close', (code) => {
      signal.removeEventListener('abort', abort);
      if (signal.aborted) {
        log('Cancelled.');
        resolve(-1);
      } else resolve(code ?? -1);
    });
  });
}
