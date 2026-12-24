import type { ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { app } from 'electron';
import { lines, powershell, powershellLive, psQuote, run } from './proc';
import { profile } from './settings';

// Start with Windows, the firewall rules, the fk command on PATH and keeping the PC awake.

const RunKey = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';
const runValue = () => 'Flamekeeper' + (profile() != null ? ` (${profile()})` : '');
const startArgs = () => ['--minimized', ...(profile() != null ? ['--profile', profile()!] : [])];

async function runEntry(): Promise<string | null> {
  const { code, stdout } = await run('reg.exe', ['query', RunKey, '/v', runValue()], { timeout: 10_000 });
  if (code !== 0) return null;
  const m = / {4}REG_\w+ {4}(.*)$/m.exec(stdout);
  return m?.[1]?.trim() ?? null;
}

// True only when the entry starts this Flamekeeper (not the old WPF exe on Google Drive)
export async function startsWithWindows(): Promise<boolean> {
  const entry = await runEntry();
  return entry != null && entry.toLowerCase().includes(process.execPath.toLowerCase());
}

export function setStartsWithWindows(on: boolean): void {
  app.setLoginItemSettings({ openAtLogin: on, path: process.execPath, args: startArgs(), name: runValue() });
}

// The WPF version started itself through a PowerShell that waited for Google Drive; once this version is
// installed, that entry would start the old exe next to this one. Point it here instead.
export async function takeOverAutostart(): Promise<boolean> {
  if (!app.isPackaged) return false;
  const entry = await runEntry();
  if (entry == null || entry.toLowerCase().includes(process.execPath.toLowerCase())) return false;
  setStartsWithWindows(true);
  return true;
}

const RemoteRule = 'Flamekeeper remote access';
const GameRule = 'Enshrouded server (Flamekeeper)';
const TailscaleRule = 'Flamekeeper remote access (Tailscale)';
const TailscaleRange = '100.64.0.0/10';

// TCP port for remote access (private networks, plus Tailscale addresses on any network type, because Windows may
// file the Tailscale adapter under Public) and the game's UDP ports (all profiles, so friends can join). Asks for
// admin once; false when the prompt was declined or netsh failed.
export async function addFirewallRules(remotePort: number, queryPort: number): Promise<boolean> {
  const gamePorts = `${queryPort - 1}-${queryPort}`;
  const commands = [
    `netsh advfirewall firewall delete rule name="${RemoteRule}"`,
    `netsh advfirewall firewall add rule name="${RemoteRule}" dir=in action=allow protocol=TCP localport=${remotePort} profile=private`,
    `netsh advfirewall firewall delete rule name="${TailscaleRule}"`,
    `netsh advfirewall firewall add rule name="${TailscaleRule}" dir=in action=allow protocol=TCP localport=${remotePort} remoteip=${TailscaleRange} profile=any`,
    `netsh advfirewall firewall delete rule name="${GameRule}"`,
    `netsh advfirewall firewall add rule name="${GameRule}" dir=in action=allow protocol=UDP localport=${gamePorts} profile=any`,
  ].join(' & ');
  const { code } = await powershell(
    `try { Start-Process cmd.exe -ArgumentList ${psQuote('/c ' + commands)} -Verb RunAs -WindowStyle Hidden -Wait -ErrorAction Stop } catch { exit 1 }`,
    120_000);
  if (code !== 0) return false; // UAC prompt declined
  return firewallRulesPresent(remotePort, queryPort);
}

// All three rules exist with these ports. Reading rules needs no admin.
export async function firewallRulesPresent(remotePort: number, queryPort: number): Promise<boolean> {
  const checks = await Promise.all([
    ruleHasPort(RemoteRule, String(remotePort)),
    ruleHasPort(TailscaleRule, String(remotePort)),
    ruleHasPort(GameRule, `${queryPort - 1}-${queryPort}`),
  ]);
  return checks.every(Boolean);
}

async function ruleHasPort(rule: string, port: string): Promise<boolean> {
  try {
    const { code, stdout } = await run('netsh.exe', [`advfirewall firewall show rule name="${rule}"`], { timeout: 15_000, verbatim: true });
    return code === 0 && new RegExp(`^\\S[^:]*:\\s+${port}\\s*$`, 'm').test(stdout);
  } catch {
    return false;
  }
}

// ---------- fk on PATH ----------

// fk.cmd and fk.ps1 ship next to the app (resources\cli), so "fk approve" works in any new terminal once that
// folder is on the user's PATH
export const fkDir = () => (app.isPackaged ? path.join(process.resourcesPath, 'cli') : path.join(app.getAppPath(), 'cli'));
export const fkAvailable = () => fs.existsSync(path.join(fkDir(), 'fk.cmd'));

const expand = (text: string) => text.replace(/%([^%]+)%/g, (all, name: string) => {
  const key = Object.keys(process.env).find((k) => k.toLowerCase() === name.toLowerCase());
  return key != null ? process.env[key] ?? all : all;
});
const sameDir = (a: string, b: string) => expand(a.trim()).replace(/[\\/]+$/, '').toLowerCase() === b.replace(/[\\/]+$/, '').toLowerCase();

export async function fkOnPath(): Promise<boolean> {
  const { stdout } = await run('reg.exe', ['query', 'HKCU\\Environment', '/v', 'Path'], { timeout: 10_000 });
  const m = / {4}REG_\w+ {4}(.*)$/m.exec(stdout);
  return (m?.[1] ?? '').split(';').some((d) => d.trim().length > 0 && sameDir(d, fkDir()));
}

// Written with the value's own kind (REG_EXPAND_SZ stays expandable), then announced so new terminals see it
export async function addFkToPath(): Promise<void> {
  const { code, stderr } = await powershell(`
$dir = ${psQuote(fkDir())}
$key = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey('Environment')
$raw = [string]$key.GetValue('Path', '', 'DoNotExpandEnvironmentNames')
$kind = if ($key.GetValueNames() -contains 'Path') { $key.GetValueKind('Path') } else { [Microsoft.Win32.RegistryValueKind]::ExpandString }
$path = $raw.TrimEnd(';')
$key.SetValue('Path', $(if ($path) { $path + ';' + $dir } else { $dir }), $kind)
Add-Type -Namespace Fk -Name Env -MemberDefinition '[DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern System.IntPtr SendMessageTimeout(System.IntPtr h, uint m, System.IntPtr w, string l, uint f, uint t, out System.IntPtr r);'
$r = [System.IntPtr]::Zero
[Fk.Env]::SendMessageTimeout([System.IntPtr]0xFFFF, 0x1A, [System.IntPtr]::Zero, 'Environment', 2, 5000, [ref]$r) | Out-Null
`);
  if (code !== 0) throw new Error(stderr.trim() || 'PATH could not be changed.');
}

// ---------- Keep awake ----------

// Keeps Windows from sleeping or hibernating on idle while the server runs; the display may still turn off. A power
// request (SystemRequired) held by a small PowerShell, so `powercfg /requests` shows who holds it; Windows drops it
// when that PowerShell ends, also when Flamekeeper crashes.
export class KeepAwake {
  private child: ChildProcess | null = null;

  get active(): boolean { return this.child != null; }

  // True when the state changed
  set(on: boolean, onLost: (reason: string) => void): boolean {
    if (on === this.active) return false;
    if (!on) {
      const child = this.child;
      this.child = null;
      child?.kill();
      return true;
    }
    const child = powershellLive(`
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class FkPower {
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    public struct REASON_CONTEXT { public uint Version; public uint Flags; [MarshalAs(UnmanagedType.LPWStr)] public string Reason; public IntPtr Pad1; public IntPtr Pad2; }
    [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr PowerCreateRequest(ref REASON_CONTEXT context);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool PowerSetRequest(IntPtr handle, int type);
    public static bool Hold(string reason) {
        var c = new REASON_CONTEXT { Version = 0, Flags = 1, Reason = reason };
        var h = PowerCreateRequest(ref c);
        if (h == IntPtr.Zero || h == new IntPtr(-1)) return false;
        return PowerSetRequest(h, 1);
    }
}
'@
if (-not [FkPower]::Hold('Flamekeeper: Enshrouded server is running')) { [Console]::Out.WriteLine('FAIL'); exit 1 }
[Console]::Out.WriteLine('OK')
while ($true) { Start-Sleep -Seconds 3600 }
`);
    this.child = child;
    lines(child.stdout, (line) => { if (line.trim() === 'FAIL' && this.child === child) { this.child = null; onLost('Windows refused the request to stay awake.'); } });
    child.once('exit', () => {
      if (this.child !== child) return;
      this.child = null;
      onLost('The keep-awake helper stopped.');
    });
    return true;
  }

  dispose(): void {
    this.child?.kill();
    this.child = null;
  }
}

// The address other PCs on the network reach this PC on: the first private IPv4 of a real adapter
export function localIp(): string {
  const skip = /vethernet|virtualbox|vmware|hyper-v|tailscale|loopback|wsl|zerotier|bluetooth/i;
  const candidates: { name: string; address: string }[] = [];
  for (const [name, list] of Object.entries(os.networkInterfaces())) {
    for (const a of list ?? []) if (a.family === 'IPv4' && !a.internal) candidates.push({ name, address: a.address });
  }
  const isPrivate = (ip: string) => /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(ip);
  return candidates.find((c) => !skip.test(c.name) && isPrivate(c.address))?.address
    ?? candidates.find((c) => !skip.test(c.name))?.address
    ?? candidates[0]?.address
    ?? '127.0.0.1';
}
