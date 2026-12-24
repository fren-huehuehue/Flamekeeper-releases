import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';

// Running programs and PowerShell. Windows calls that Node has no API for (console Ctrl+C, power requests,
// broadcasting an environment change) go through a short PowerShell script with Add-Type.

export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

// Runs a program without a window and waits for it; output as UTF-8 text
export function run(file: string, args: string[], options: { cwd?: string; timeout?: number; verbatim?: boolean } = {}): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { cwd: options.cwd, windowsHide: true, timeout: options.timeout, windowsVerbatimArguments: options.verbatim });
    const out: Buffer[] = [], err: Buffer[] = [];
    child.stdout?.on('data', (b: Buffer) => out.push(b));
    child.stderr?.on('data', (b: Buffer) => err.push(b));
    child.once('error', reject);
    child.once('close', (code) => resolve({
      code: code ?? -1,
      stdout: Buffer.concat(out).toString('utf8'),
      stderr: Buffer.concat(err).toString('utf8'),
    }));
  });
}

// PowerShell text as a literal: '...' with quotes doubled
export const psQuote = (text: string) => `'${text.replace(/'/g, "''")}'`;

// The script goes in as -EncodedCommand (UTF-16LE base64), so no quoting rules apply; output comes back as UTF-8
function encoded(script: string): string[] {
  const full = '[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)\n' + script;
  return ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(full, 'utf16le').toString('base64')];
}

export const powershell = (script: string, timeout = 60_000) => run('powershell.exe', encoded(script), { timeout });

// A PowerShell that keeps running (it is ended with the child's kill)
export function powershellLive(script: string, options: SpawnOptions = {}): ChildProcess {
  return spawn('powershell.exe', encoded(script), { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], ...options });
}

// Calls the callback for each complete line a stream writes
export function lines(stream: NodeJS.ReadableStream | null | undefined, onLine: (line: string) => void): void {
  if (stream == null) return;
  let rest = '';
  stream.setEncoding?.('utf8');
  stream.on('data', (chunk: string | Buffer) => {
    rest += chunk.toString();
    const parts = rest.split(/\r?\n/);
    rest = parts.pop() ?? '';
    for (const p of parts) onLine(p);
  });
  stream.on('end', () => {
    if (rest.length > 0) onLine(rest);
    rest = '';
  });
}
