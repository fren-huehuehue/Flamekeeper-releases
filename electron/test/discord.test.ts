import { describe, expect, it } from 'vitest';
import { embedOf, isWebhook, parsePing, textChannels } from '../src/main/discord';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Lines, MilestoneHours, MilestoneMemory, milestoneAt, milestoneLine, resetRotation } from '../src/main/milestones';
import { cleanLines, jokesJson, parseJokes } from '../src/shared/jokes';
import { configChanges, configOverview, configPermissions } from '../src/shared/configChanges';
import { commandOf } from '../src/main/discordBot';
import { NsPerMinute } from '../src/shared/schema';
import { createDefaultConfig, type JsonObject } from '../src/shared/serverConfig';

const copy = (o: JsonObject) => JSON.parse(JSON.stringify(o)) as JsonObject;

describe('channels to pick', () => {
  it('offers text and announcement channels in Discord\'s order', () => {
    const list = textChannels('My server', [
      { id: '3', name: 'news', type: 5, position: 2 },
      { id: '1', name: 'general', type: 0, position: 1 },
      { id: '2', name: 'voice', type: 2, position: 0 },
      { id: '4', name: 'category', type: 4, position: 0 },
    ]);
    expect(list).toEqual([{ id: '1', name: 'general', guild: 'My server' }, { id: '3', name: 'news', guild: 'My server' }]);
  });
});

describe('config changes', () => {
  it('lists changed settings with labels and never shows a password', () => {
    const before = createDefaultConfig();
    before.gameSettings = { playerHealthFactor: 1, dayTimeDuration: 30 * NsPerMinute };
    const after = copy(before);
    after.name = 'Player1';
    (after.gameSettings as JsonObject).playerHealthFactor = 1.5;
    (after.gameSettings as JsonObject).dayTimeDuration = 45 * NsPerMinute;
    const groups = after.userGroups as JsonObject[];
    const oldPassword = groups[0]!.password as string;
    groups[0]!.password = 'secret-new';
    groups[1]!.canKickBan = true;
    groups.push({ name: 'Extra', password: 'x' });
    after.bannedAccounts = ['76561190000000001'];

    const sections = configChanges(before, after);
    const of = (title: string) => sections.find((s) => s.title === title)?.lines ?? [];
    const text = JSON.stringify(sections);
    expect(text).not.toContain('secret-new');
    expect(text).not.toContain(oldPassword);
    expect(sections.map((s) => s.title)).toEqual(['Server', 'Player', 'World', 'Groups and passwords', 'Banned players']);
    expect(of('Player')).toContain('Health: 1× → **1.5×**');
    expect(of('World')).toContain('Day length: 30 min → **45 min**');
    expect(of('Server')[0]).toMatch(/^Server name: ".*" → \*\*"Player1"\*\*$/);
    expect(of('Groups and passwords')).toContain(`${groups[0]!.name as string}: password: changed`);
    expect(of('Groups and passwords')).toContain(`${groups[1]!.name as string}: Kick and ban: off → **on**`);
    expect(of('Groups and passwords')).toContain('Extra: added');
    expect(of('Banned players')).toEqual(['Banned: 76561190000000001']);
  });

  it('sees nothing when only the group order changed', () => {
    const before = createDefaultConfig();
    const after = copy(before);
    (after.userGroups as JsonObject[]).reverse();
    expect(configChanges(before, after)).toEqual([]);
  });
});

describe('settings overview', () => {
  it('shows what players care about, never passwords, and gameplay values only with Custom', () => {
    const config = createDefaultConfig();
    config.name = 'Player1';
    config.slotCount = 4;
    config.tags = ['English', 'Roleplay'];
    const plain = configOverview(config);
    const text = JSON.stringify(plain);
    expect(plain.find((s) => s.title === 'Server')?.lines).toEqual(['Server name: "Player1"', 'Player slots: 4', 'Tags: English, Roleplay']);
    expect(plain.find((s) => s.title === 'Gameplay')?.lines).toEqual([`Gameplay preset: ${String(config.gameSettingsPreset)}`]);
    expect(plain.some((s) => s.title === 'Player')).toBe(false);
    expect(text).not.toMatch(/password|0\.0\.0\.0|savegame/i);

    config.gameSettingsPreset = 'Custom';
    config.gameSettings = { playerHealthFactor: 1.5, dayTimeDuration: 45 * NsPerMinute };
    const custom = configOverview(config);
    expect(custom.find((s) => s.title === 'Player')?.lines).toContain('Health: 1.5×');
    expect(custom.flatMap((s) => s.lines)).toContain('Day length: 45 min');
  });
});

describe('discord commands', () => {
  it('knows the four commands, any case, nothing else', () => {
    expect(['!settings', ' !Players ', '!mods', '!POWER'].map(commandOf)).toEqual(['settings', 'players', 'mods', 'power']);
    expect(commandOf('!settings please')).toBeNull();
    expect(commandOf('settings')).toBeNull();
  });

  it('lists what each group may do, never its password', () => {
    const config = createDefaultConfig();
    const sections = configPermissions(config);
    expect(sections.length).toBe((config.userGroups as JsonObject[]).length);
    const admin = sections.find((s) => s.title === 'Admin');
    expect(admin?.lines[0]).toMatch(/^Can: Kick and ban/);
    expect(JSON.stringify(sections)).not.toMatch(/password/i);
  });
});

describe('playtime milestones', () => {
  it('reaches 2, 4, 6, 8 and 12 hours and names the player in every line', () => {
    expect([0, 1.9, 2, 3.5, 4, 7.9, 8, 11.99, 12, 30].map(milestoneAt)).toEqual([0, 0, 2, 2, 4, 6, 8, 8, 12, 12]);
    for (const h of MilestoneHours) {
      for (const r of [0, 0.3, 0.6, 0.99]) {
        const line = milestoneLine(h, 'Player1', [], () => r);
        expect(line).toContain('Player1');
        expect(line).not.toContain('{name}');
      }
    }
  });

  it('keeps own jokes per milestone, rotates them with the built-in ones and refuses overlong ones', () => {
    const own = parseJokes(JSON.stringify({ 2: [' {name} owns this ', '', '{name} owns this', 7], 99: ['x'], 4: 'nope' }));
    expect(own[2]).toEqual(['{name} owns this']);
    expect(own[4]).toEqual([]);
    expect(jokesJson(own)).toBe(JSON.stringify({ 2: ['{name} owns this'], 4: [], 6: [], 8: [], 12: [], leave: [] }));
    expect(parseJokes(JSON.stringify({ leave: ['Bye {name}'] })).leave).toEqual(['Bye {name}']);
    expect(jokesJson(parseJokes(''))).toBe('');
    expect(parseJokes('not json')[2]).toEqual([]);
    expect(() => cleanLines(['x'.repeat(301)])).toThrow(/too long/);

    resetRotation();
    const seen = new Set(Array.from({ length: Lines[2].length + 1 }, () => milestoneLine(2, 'Player1', own[2])));
    expect(seen.has('Player1 owns this')).toBe(true);
    expect(seen.size).toBe(Lines[2].length + 1);
  });

  it('sends off a leaving player by name and time played', () => {
    resetRotation();
    for (let i = 0; i < Lines.leave.length; i++) {
      const line = milestoneLine('leave', 'Player2', [], Math.random, '4 h 12 min');
      expect(line).toContain('Player2');
      expect(line).not.toMatch(/\{name\}|\{time\}/);
    }
    expect(Lines.leave.filter((l) => l.includes('{time}')).length).toBeGreaterThan(0);
  });

  it('rotates: every line once before any comes back, and never the same twice in a row', () => {
    for (const h of [...MilestoneHours, 'leave' as const]) {
      const count = Lines[h].length;
      expect(count).toBeGreaterThanOrEqual(8);
      resetRotation();
      const seen: string[] = [];
      for (let i = 0; i < count * 3; i++) seen.push(milestoneLine(h, 'X'));
      for (let i = 1; i < seen.length; i++) expect(seen[i]).not.toBe(seen[i - 1]);
      for (const k of [0, 1, 2]) expect(new Set(seen.slice(k * count, (k + 1) * count)).size).toBe(count);
    }
  });
  it('remembers posted milestones per login across a restart and survives a broken file', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fk-milestones-'));
    const file = path.join(dir, 'milestones.json');
    const login = new Date('2026-10-29T08:58:00Z');
    const a = new MilestoneMemory(file);
    expect(a.get('Player2', login)).toBeNull(); // never seen: take note, post nothing
    a.set('Player2', login, 2);
    a.set('Player3', login, 0);

    const b = new MilestoneMemory(file); // Flamekeeper restarted
    expect(b.get('Player2', new Date(login.getTime() + 60_000))).toBe(2); // same login, start time found a bit apart
    expect(b.get('Player2', new Date(login.getTime() + 3 * 3600_000))).toBeNull(); // logged in again later
    expect(b.get('Player3', login)).toBe(0);
    b.keepOnly(new Set(['Player2']));
    expect(new MilestoneMemory(file).get('Player3', login)).toBeNull();

    for (const broken of ['', 'not json', '[]', 'null', '{"Player2":{"since":"x","hours":4}}', '{"Player2":{"since":1,"hours":5}}']) {
      fs.writeFileSync(file, broken);
      expect(new MilestoneMemory(file).get('Player2', login)).toBeNull();
    }
    const errors: string[] = [];
    new MilestoneMemory(path.join(file, 'not-a-dir', 'x.json'), (e) => errors.push(e)).set('Player2', login, 2);
    expect(errors[0]).toMatch(/Could not save/);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe('discord', () => {
  it('accepts only webhook URLs', () => {
    expect(isWebhook('https://discord.com/api/webhooks/123456/abc-DEF_1')).toBe(true);
    expect(isWebhook(' https://canary.discord.com/api/webhooks/1/x ')).toBe(true);
    expect(isWebhook('https://evil.example/api/webhooks/1/x')).toBe(false);
    expect(isWebhook('http://discord.com/api/webhooks/1/x')).toBe(false);
  });

  it('pings only what it was given, and refuses names', () => {
    const p = parsePing('@Here, 123456789012345678 <@!223456789012345678> &323456789012345678 <@&423456789012345678> 123456789012345678');
    expect(p.content).toBe('@here <@123456789012345678> <@223456789012345678> <@&323456789012345678> <@&423456789012345678>');
    expect(p.allowed).toEqual({ parse: ['everyone'], users: ['123456789012345678', '223456789012345678'], roles: ['323456789012345678', '423456789012345678'] });
    expect(parsePing('  ').content).toBe('');
    expect(() => parsePing('@some_player @ünïcode')).toThrow(/cannot ping by name/);
  });

  it('cuts long lists and keeps code blocks closed', () => {
    const embed = embedOf({ title: 'T', lines: Array.from({ length: 20 }, (_, i) => `line ${i}`), code: ['a ```b'], tone: 'error' }, 'Srv · PC');
    const text = embed.description as string;
    expect(text).toContain('… and 5 more');
    expect(text).not.toContain('line 15');
    expect(text.match(/```/g)?.length).toBe(2);
  });

  it('shows every change as a field per section, within Discord limits', () => {
    const many = Array.from({ length: 30 }, (_, i) => `Setting number ${i}: 1× → **2×**`);
    const embed = embedOf({ title: 'Server settings changed', sections: [{ title: 'Player', lines: many }, { title: 'World', lines: ['Day length: 30 min → **45 min**'] }], tone: 'info' }, 'Srv · PC');
    const fields = embed.fields as { name: string; value: string }[];
    expect(fields.map((f) => f.name)).toEqual(['Player', 'World']);
    expect(fields[0]!.value.split('\n')).toHaveLength(30);
    expect(fields.every((f) => f.value.length <= 1024)).toBe(true);

    const huge = embedOf({ title: 'T', sections: [{ title: 'A', lines: Array.from({ length: 400 }, (_, i) => `line ${i} `.repeat(4)) }], tone: 'info' }, '');
    const hugeFields = huge.fields as { name: string; value: string }[];
    expect(hugeFields.length).toBeLessThanOrEqual(25);
    expect(hugeFields.reduce((n, f) => n + f.name.length + f.value.length, 0)).toBeLessThanOrEqual(6000);
    expect(hugeFields.at(-1)!.value).toMatch(/^and \d+ more change/);
  });
});
