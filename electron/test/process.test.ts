import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { LocalHost } from '../src/main/localHost';
import { powershell, psQuote } from '../src/main/proc';
import { isAlive } from '../src/main/serverProcess';
import type { AppSettings } from '../src/main/settings';
import { DefaultPcSettings, type PcSettings } from '../src/shared/types';

// Start, Ctrl+C stop, crash report and restore against a fake enshrouded_server.exe (a small console program that
// saves on Ctrl+C). Slow and Windows only: FK_PROCESS_TEST=1 npx vitest run test/process.test.ts

const run = process.env.FK_PROCESS_TEST === '1' ? describe : describe.skip;

const FakeServer = `
using System;
using System.IO;
using System.Threading;
class Program {
  static int Main() {
    Console.Error.WriteLine("fake server started");
    var done = new ManualResetEvent(false);
    Console.CancelKeyPress += (s, e) => { e.Cancel = true; done.Set(); };
    if (File.Exists("crash.txt")) { File.Delete("crash.txt"); Thread.Sleep(1500); Console.Error.WriteLine("Invalid Server Configuration"); return 3; }
    done.WaitOne();
    File.WriteAllText(Path.Combine("savegame", "world"), "saved at " + DateTime.Now.Ticks);
    return 0;
  }
}`;

run('server process', () => {
  let tmp: string;
  let host: LocalHost;
  let pc: PcSettings;
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const waitFor = async (check: () => Promise<boolean> | boolean, ms = 20_000) => {
    for (let t = 0; t < ms; t += 250) {
      if (await check()) return true;
      await sleep(250);
    }
    return false;
  };
  const activity = async () => (await host.activity(0)).lines.join('\n');

  beforeAll(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fk-proc-'));
    const server = path.join(tmp, 'server');
    fs.mkdirSync(path.join(server, 'savegame'), { recursive: true });
    fs.writeFileSync(path.join(server, 'savegame', 'world'), 'original');
    const exe = path.join(server, 'enshrouded_server.exe');
    const { code, stderr } = await powershell(`Add-Type -TypeDefinition ${psQuote(FakeServer)} -OutputAssembly ${psQuote(exe)} -OutputType ConsoleApplication`, 120_000);
    expect(code, stderr).toBe(0);
    pc = { ...DefaultPcSettings, serverDir: server, backupDir: path.join(tmp, 'backups'), keepAwake: true };
    const settings = { current: pc, save() {} } as unknown as AppSettings;
    host = new LocalHost(settings, 'test', { info: () => ({ state: 'disabled', current: 'test', version: null, progress: null, error: null }), install: async () => {} });
  }, 180_000);

  afterAll(async () => {
    await host?.stopServer(true).catch(() => {});
    host?.dispose();
    await sleep(500);
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('starts and stops cleanly with Ctrl+C, then backs up', async () => {
    await host.startServer();
    const s = await host.status();
    expect(s.state).toBe('running');
    expect(s.pid).not.toBeNull();
    expect(fs.existsSync(path.join(pc.serverDir, 'steam_appid.txt'))).toBe(true);
    expect(await waitFor(async () => (await activity()).includes('Keeping this PC awake'), 10_000)).toBe(true);

    expect(await host.stopServer(false)).toBe('stopped');
    expect(isAlive(s.pid!)).toBe(false);
    expect(fs.readFileSync(path.join(pc.serverDir, 'savegame', 'world'), 'utf8')).toMatch(/^saved at/);
    expect((await host.backups()).map((b) => b.label)).toEqual(['stop']);
  }, 90_000);

  it('finds a server it did not start (Flamekeeper restarted)', async () => {
    await host.startServer();
    const pid = (await host.status()).pid!;
    const settings = { current: pc, save() {} } as unknown as AppSettings;
    const second = new LocalHost(settings, 'test', { info: () => ({ state: 'disabled', current: 'test', version: null, progress: null, error: null }), install: async () => {} });
    try {
      expect(await waitFor(async () => (await second.status()).pid === pid)).toBe(true);
    } finally {
      second.dispose();
    }
    expect(await host.stopServer(false)).toBe('stopped');
  }, 90_000);

  it('restores a backup while running: stop, safety backup, restore, start again', async () => {
    const world = path.join(pc.serverDir, 'savegame', 'world');
    fs.writeFileSync(world, 'the chosen state');
    await host.makeBackup('manual');
    const chosen = (await host.backups()).find((b) => b.label === 'manual')!.name;
    await host.startServer();
    const before = (await host.status()).pid;

    const result = await host.restoreBackup(chosen, false, false);
    expect(result.outcome).toBe('restored');
    expect(result.restarted).toBe(true);
    expect(result.safety).toMatch(/before-restore\.zip$/);
    expect(fs.readFileSync(world, 'utf8')).toBe('the chosen state');
    const after = await host.status();
    expect(after.state).toBe('running');
    expect(after.pid).not.toBe(before);
    expect(await host.stopServer(false)).toBe('stopped');
  }, 120_000);

  it('reports a server that quits on its own, with its error output', async () => {
    fs.writeFileSync(path.join(pc.serverDir, 'crash.txt'), '');
    await host.startServer().catch(() => {});
    expect(await waitFor(async () => (await activity()).includes('stopped on its own'))).toBe(true);
    const text = await activity();
    expect(text).toContain('exit code 3');
    expect(text).toContain('Invalid Server Configuration');
  }, 60_000);
});
