import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createBackup, listBackups, pruneBackups, restoreBackup, backupHasConfig } from '../src/main/backups';
import { PlayerTracker } from '../src/main/players';
import { FrameReader, frame, isAllowedPeer } from '../src/main/remote/protocol';
import { parseTasklist } from '../src/main/serverProcess';
import { createDefaultConfig, generatePassword, groupProblems, parseConfig, refusals, toJson } from '../src/shared/serverConfig';
import { formatSpan } from '../src/shared/types';

let tmp: string;
beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fk-test-')); });
afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

describe('server config', () => {
  it('reads comments, trailing commas and a byte order mark, and keeps unknown keys in order', () => {
    const text = '﻿{\n  // name\n  "name": "A // not a comment",\n  "zzz": 1, /* block */\n  "tags": ["English",],\n}';
    const root = parseConfig(text);
    expect(root.name).toBe('A // not a comment');
    expect(Object.keys(root)).toEqual(['name', 'zzz', 'tags']);
    expect(toJson(root)).toContain('"zzz": 1');
  });

  it('finds what the server refuses', () => {
    const root = createDefaultConfig();
    expect(refusals(root)).toEqual([]);
    root.tags = ['English', 'Pirates'];
    (root.userGroups as Record<string, unknown>[])[0]!.canEditWorld = false;
    const found = refusals(root);
    expect(found).toHaveLength(2);
    expect(found[0]).toContain('Pirates');
  });

  it('warns about shared and empty passwords', () => {
    const root = createDefaultConfig();
    const groups = root.userGroups as Record<string, unknown>[];
    groups[1]!.password = groups[0]!.password;
    groups[2]!.password = '';
    const problems = groupProblems(root);
    expect(problems.some((p) => p.includes('share the same password'))).toBe(true);
    expect(problems.some((p) => p.includes('has no password'))).toBe(true);
  });

  it('makes readable passwords', () => {
    const p = generatePassword();
    expect(p).toHaveLength(12);
    expect(p).not.toMatch(/[01OIl]/);
  });
});

describe('backups', () => {
  function server() {
    const dir = path.join(tmp, 'server');
    const save = path.join(dir, 'savegame');
    fs.mkdirSync(path.join(save, 'sub'), { recursive: true });
    fs.writeFileSync(path.join(save, 'world'), 'old world');
    fs.writeFileSync(path.join(save, 'sub', 'char'), 'old char');
    fs.writeFileSync(path.join(dir, 'enshrouded_server.json'), '{"name":"old"}');
    return { dir, save, backups: path.join(tmp, 'backups') };
  }

  it('backs up and restores the savegame, and the config only when asked', async () => {
    const s = server();
    const zip = await createBackup(s.dir, s.save, s.backups, 'manual');
    expect(backupHasConfig(zip)).toBe(true);
    fs.writeFileSync(path.join(s.save, 'world'), 'new world');
    fs.writeFileSync(path.join(s.save, 'extra'), 'made later');
    fs.writeFileSync(path.join(s.dir, 'enshrouded_server.json'), '{"name":"new"}');

    await restoreBackup(zip, s.dir, s.save, false);
    expect(fs.readFileSync(path.join(s.save, 'world'), 'utf8')).toBe('old world');
    expect(fs.readFileSync(path.join(s.save, 'sub', 'char'), 'utf8')).toBe('old char');
    expect(fs.existsSync(path.join(s.save, 'extra'))).toBe(false);
    expect(fs.readFileSync(path.join(s.dir, 'enshrouded_server.json'), 'utf8')).toBe('{"name":"new"}');

    await restoreBackup(zip, s.dir, s.save, true);
    expect(fs.readFileSync(path.join(s.dir, 'enshrouded_server.json'), 'utf8')).toBe('{"name":"old"}');
  });

  it('lists newest first with labels, and two backups in one second get their own names', async () => {
    const s = server();
    await createBackup(s.dir, s.save, s.backups, 'stop');
    await createBackup(s.dir, s.save, s.backups, 'stop');
    const list = listBackups(s.backups);
    expect(list).toHaveLength(2);
    expect(list[0]!.name).not.toBe(list[1]!.name);
    expect(list.every((b) => b.label === 'stop')).toBe(true);
  });

  it('prunes old automatic backups but never manual ones or the excepted one', () => {
    const dir = path.join(tmp, 'b');
    fs.mkdirSync(dir);
    const names = ['20260101-000000-auto.zip', '20260102-000000-manual.zip', '20260103-000000-auto.zip', '20260104-000000-stop.zip'];
    names.forEach((n, i) => {
      fs.writeFileSync(path.join(dir, n), 'x');
      const t = new Date(2026, 0, i + 1);
      fs.utimesSync(path.join(dir, n), t, t);
    });
    expect(pruneBackups(dir, 1, '20260101-000000-auto.zip')).toBe(1);
    expect(fs.readdirSync(dir).sort()).toEqual(['20260101-000000-auto.zip', '20260102-000000-manual.zip', '20260104-000000-stop.zip']);
  });
});

describe('players', () => {
  it('follows joins and leaves in the server log', () => {
    const log = path.join(tmp, 'enshrouded_server.log');
    const start = new Date(Date.now() - 3600_000);
    fs.writeFileSync(log, [
      '[I 00:01:39,744] [online] Added peer 0(1) (steamid:76561190000000002)',
      "[I 00:01:45,472] [server] Machine '1': Player '0(0)' logged in",
      "[I 00:01:45,474] [server] Player 'Player1' logged in with Permissions:",
      '',
    ].join('\n'));
    const tracker = new PlayerTracker();
    const players = tracker.players(log, start);
    expect(players).toHaveLength(1);
    expect(players[0]!.steamId).toBe('76561190000000002');
    expect(new Date(players[0]!.since!).getTime()).toBe(start.getTime() + 105_000);
    fs.appendFileSync(log, "[I 01:48:21,546] [server] Remove Player 'Player1'\n");
    expect(tracker.players(log, start)).toHaveLength(0);
    expect(tracker.players(log, null)).toHaveLength(0);
  });
});

describe('remote protocol', () => {
  it('frames messages and reads them back in pieces', () => {
    const bytes = Buffer.concat([frame({ id: 1, m: 'status' }), frame({ id: 2, ok: true, r: { a: 'é' } })]);
    const reader = new FrameReader();
    expect(reader.push(bytes.subarray(0, 7))).toEqual([]);
    const out = reader.push(bytes.subarray(7));
    expect(out.map((m) => m.id)).toEqual([1, 2]);
    expect(out[1]!.r).toEqual({ a: 'é' });
  });

  it('only lets the local network and Tailscale in', () => {
    for (const ok of ['127.0.0.1', '::1', '192.168.1.20', '::ffff:10.0.0.5', '172.20.1.1', '100.101.5.6', 'fe80::1', 'fd7a:115c::1']) expect(isAllowedPeer(ok)).toBe(true);
    for (const bad of ['8.8.8.8', '::ffff:8.8.8.8', '172.32.0.1', '100.128.0.1', '2001:db8::1', undefined]) expect(isAllowedPeer(bad)).toBe(false);
  });
});

describe('misc', () => {
  it('reads tasklist output in any number format', () => {
    const out = '"enshrouded_server.exe","4321","Console","1","1.234.567 K"\r\n"enshrouded_server.exe","99","Services","0","12,345 K"\r\n';
    expect(parseTasklist(out)).toEqual([{ pid: 4321, kb: 1234567 }, { pid: 99, kb: 12345 }]);
    expect(parseTasklist('INFO: No tasks are running which match the specified criteria.')).toEqual([]);
  });

  it('formats time spans', () => {
    expect(formatSpan(12_000)).toBe('12s');
    expect(formatSpan(7 * 60_000)).toBe('7m');
    expect(formatSpan(3 * 3600_000 + 12 * 60_000)).toBe('3h 12m');
    expect(formatSpan(28 * 3600_000)).toBe('1d 4h');
  });
});
