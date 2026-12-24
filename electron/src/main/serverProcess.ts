import fs from 'node:fs';
import path from 'node:path';
import { lines, powershell, powershellLive, psQuote, run } from './proc';

// Finds, starts and stops enshrouded_server.exe for one server folder.
//
// The server must outlive Flamekeeper (closing the window or installing a Flamekeeper update must not take the game
// down). Node puts every child in a job object that is killed with Flamekeeper, so the server is started by a small
// PowerShell launcher instead: the launcher is in that job, the server it starts is not. The launcher passes on the
// server's PID, its error output (hidden console) and its exit code while Flamekeeper runs.

export const ServerExe = 'enshrouded_server.exe';
export const SteamAppId = '2278520';

export const exePath = (serverDir: string) => path.join(serverDir, ServerExe);

// Without steam_appid.txt a server started outside Steam asks Steam to relaunch it and exits at once (a Steam
// library install of the dedicated server tool does not ship the file; a SteamCMD install does)
export function ensureSteamAppId(serverDir: string): boolean {
  const file = path.join(serverDir, 'steam_appid.txt');
  if (fs.existsSync(file)) return false;
  fs.writeFileSync(file, SteamAppId);
  return true;
}

export interface ServerInfo {
  pid: number;
  path: string | null;      // null when it cannot be read (other user, elevated)
  startedAt: Date | null;
}

// Every enshrouded_server process with its path and start time
export async function allServers(): Promise<ServerInfo[]> {
  const pids = await serverPids();
  if (pids.length === 0) return [];
  const { stdout } = await powershell(
    `foreach ($id in @(${pids.join(',')})) { $p = Get-Process -Id $id -ErrorAction SilentlyContinue; if ($p) { ` +
    `$t = try { $p.StartTime.ToUniversalTime().ToString('o') } catch { '' }; "$id|$($p.Path)|$t" } }`, 20_000);
  const out: ServerInfo[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    const [id, p, t] = line.trim().split('|');
    if (!id || !/^\d+$/.test(id)) continue;
    out.push({ pid: Number(id), path: p ? p : null, startedAt: t ? new Date(t) : null });
  }
  return out;
}

// PIDs of running servers, through tasklist (fast enough to call every few seconds)
export async function serverPids(): Promise<number[]> {
  const { stdout } = await run('tasklist.exe', ['/FO', 'CSV', '/NH', '/FI', `IMAGENAME eq ${ServerExe}`], { timeout: 15_000 });
  return parseTasklist(stdout).map((t) => t.pid);
}

// Working set in MB of one process; null when it is gone
export async function memoryMb(pid: number): Promise<number | null> {
  const { stdout } = await run('tasklist.exe', ['/FO', 'CSV', '/NH', '/FI', `PID eq ${pid}`], { timeout: 15_000 });
  const t = parseTasklist(stdout)[0];
  return t != null ? Math.round(t.kb / 1024) : null;
}

// "enshrouded_server.exe","1234","Console","1","1.234.567 K" (the number format follows the Windows language)
export function parseTasklist(stdout: string): { pid: number; kb: number }[] {
  const out: { pid: number; kb: number }[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    const cells = [...line.matchAll(/"([^"]*)"/g)].map((m) => m[1]!);
    if (cells.length < 5 || !/^\d+$/.test(cells[1]!)) continue;
    out.push({ pid: Number(cells[1]), kb: Number(cells[4]!.replace(/\D/g, '')) || 0 });
  }
  return out;
}

// Is the process still there? An elevated process may not be opened, which also means it exists.
export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

// The running server from this folder; when the path cannot be read any enshrouded_server counts, since one PC
// rarely runs two
export async function findServer(serverDir: string): Promise<ServerInfo | null> {
  const all = await allServers();
  const exe = path.resolve(exePath(serverDir)).toLowerCase();
  return all.find((s) => s.path?.toLowerCase() === exe) ?? all.find((s) => s.path == null) ?? null;
}

export interface Launched {
  pid: Promise<number>;
  errors: string[];                 // the server's error output (hidden console only), last 40 lines
  exit: Promise<number | null>;     // the exit code, null when the launcher ended first (Flamekeeper closing)
  stop(): void;                     // ends the launcher only; the server keeps running
}

export function startServer(serverDir: string, hideConsole: boolean): Launched {
  // Hidden: the server shares the launcher's console, which has no window, and its errors are read here.
  // Visible: ShellExecute gives the server a console window of its own.
  // "Ignore Ctrl+C" is inherited by child processes and Node starts its children with it on; switch it off first,
  // or the server would never hear the Ctrl+C that stops it cleanly
  const script = `
Add-Type -Namespace Fk -Name Ctl -MemberDefinition '[DllImport("kernel32.dll")] public static extern bool SetConsoleCtrlHandler(System.IntPtr handler, bool add);'
[Fk.Ctl]::SetConsoleCtrlHandler([System.IntPtr]::Zero, $false) | Out-Null
$psi = New-Object System.Diagnostics.ProcessStartInfo
$psi.FileName = ${psQuote(exePath(serverDir))}
$psi.WorkingDirectory = ${psQuote(serverDir)}
$hide = ${hideConsole ? '$true' : '$false'}
if ($hide) { $psi.UseShellExecute = $false; $psi.RedirectStandardError = $true } else { $psi.UseShellExecute = $true }
$p = [System.Diagnostics.Process]::Start($psi)
[Console]::Out.WriteLine('PID:' + $p.Id); [Console]::Out.Flush()
if ($hide) { while ($null -ne ($line = $p.StandardError.ReadLine())) { [Console]::Out.WriteLine('E:' + $line); [Console]::Out.Flush() } }
$p.WaitForExit()
[Console]::Out.WriteLine('EXIT:' + $p.ExitCode); [Console]::Out.Flush()
`;
  const child = powershellLive(script);
  const errors: string[] = [];
  let resolvePid!: (pid: number) => void, rejectPid!: (e: Error) => void, resolveExit!: (code: number | null) => void;
  const pid = new Promise<number>((res, rej) => { resolvePid = res; rejectPid = rej; });
  const exit = new Promise<number | null>((res) => { resolveExit = res; });
  const problems: string[] = [];
  lines(child.stdout, (line) => {
    if (line.startsWith('PID:')) resolvePid(Number(line.slice(4)));
    else if (line.startsWith('E:')) {
      const text = line.slice(2).trimEnd();
      if (text.trim().length === 0) return;
      errors.push(text);
      if (errors.length > 40) errors.shift();
    } else if (line.startsWith('EXIT:')) resolveExit(Number(line.slice(5)));
  });
  lines(child.stderr, (line) => { if (line.trim()) problems.push(line.trim()); });
  child.once('error', (e) => { rejectPid(e); resolveExit(null); });
  child.once('close', () => {
    rejectPid(new Error(problems.find((p) => !p.startsWith('At line')) ?? 'The server could not be started.'));
    resolveExit(null);
  });
  return { pid, errors, exit, stop: () => { try { child.kill(); } catch { /* gone */ } } };
}

// Ctrl+C to the server's console, so it saves and shuts down cleanly. A separate PowerShell attaches to that
// console, so Flamekeeper itself never receives the event. False when the console could not be reached.
export async function sendCtrlC(pid: number): Promise<boolean> {
  const script = `
Add-Type -Namespace Fk -Name Con -MemberDefinition @'
[DllImport("kernel32.dll", SetLastError = true)] public static extern bool AttachConsole(uint processId);
[DllImport("kernel32.dll", SetLastError = true)] public static extern bool FreeConsole();
[DllImport("kernel32.dll", SetLastError = true)] public static extern bool SetConsoleCtrlHandler(System.IntPtr handler, bool add);
[DllImport("kernel32.dll", SetLastError = true)] public static extern bool GenerateConsoleCtrlEvent(uint ctrlEvent, uint processGroupId);
'@
[Fk.Con]::FreeConsole() | Out-Null
if (-not [Fk.Con]::AttachConsole(${pid})) { exit 2 }
[Fk.Con]::SetConsoleCtrlHandler([System.IntPtr]::Zero, $true) | Out-Null
if (-not [Fk.Con]::GenerateConsoleCtrlEvent(0, 0)) { exit 3 }
Start-Sleep -Milliseconds 500
exit 0
`;
  try {
    return (await powershell(script, 30_000)).code === 0;
  } catch {
    return false;
  }
}

export async function killServer(pid: number): Promise<void> {
  await run('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { timeout: 30_000 });
}

// UDP ports something listens on (netstat), to explain a server that will not start
export async function udpPortInUse(port: number): Promise<boolean> {
  try {
    const { stdout } = await run('netstat.exe', ['-ano', '-p', 'UDP'], { timeout: 15_000 });
    return stdout.split(/\r?\n/).some((l) => new RegExp(`^\\s*UDP\\s+\\S+:${port}\\s`).test(l));
  } catch {
    return false;
  }
}
