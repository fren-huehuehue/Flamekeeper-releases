import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { strToU8, strFromU8, unzipSync, zipSync } from 'fflate';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { MaxModRequests, addModRequest, buildModPack, formatEmlLine, importModZip, listMods, loaderState, modRequests, removeLoader, removeModRequest, refreshTweaks, removeMod, setModEnabled, setPlayersToo, setTweak, shareableMods, tweakValues } from '../src/main/mods';

let tmp: string;
let server: string;
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fk-mods-'));
  server = path.join(tmp, 'server');
  fs.mkdirSync(server);
});
afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

const manifest = (id: string, version = '1.0.0', name = id) => JSON.stringify({ id, name, version, capabilities: ['patch'], description: `The ${id} mod`, authors: ['Someone'] });

function zipFile(name: string, files: Record<string, string>): string {
  const file = path.join(tmp, name);
  fs.writeFileSync(file, zipSync(Object.fromEntries(Object.entries(files).map(([k, v]) => [k, strToU8(v)]))));
  return file;
}

function modFolder(dir: string, folder: string, json: string | null): void {
  fs.mkdirSync(path.join(server, dir, folder), { recursive: true });
  if (json != null) fs.writeFileSync(path.join(server, dir, folder, 'mod.json'), json);
}

describe('sharing mods', () => {
  it('zips the switched on mods that load, under a mods folder', () => {
    modFolder('mods', 'Good', manifest('good'));
    fs.mkdirSync(path.join(server, 'mods', 'Good', 'src'));
    fs.writeFileSync(path.join(server, 'mods', 'Good', 'src', 'mod.lua'), '-- lua');
    modFolder('mods', 'Broken', null);
    modFolder('mods-disabled', 'Off', manifest('off'));
    fs.copyFileSync(zipFile('z.zip', { 'mod.json': manifest('zipped') }), path.join(server, 'mods', 'zipped.zip'));

    const pack = buildModPack(server);
    expect(pack.count).toBe(2);
    expect(pack.loader).toBe(false);
    const files = unzipSync(pack.data);
    expect(Object.keys(files).sort()).toEqual(['mods/Good/mod.json', 'mods/Good/src/mod.lua', 'mods/zipped.zip']);
    expect(strFromU8(files['mods/Good/src/mod.lua']!)).toBe('-- lua');
  });

  it('puts EML at the top of the zip when it is installed', () => {
    modFolder('mods', 'Good', manifest('good'));
    fs.writeFileSync(path.join(server, 'dbghelp.dll'), 'dll');

    const pack = buildModPack(server);
    expect(pack.loader).toBe(true);
    expect(strFromU8(unzipSync(pack.data)['dbghelp.dll']!)).toBe('dll');
  });

  it('adds EML\'s license and source next to the dll, and only then', () => {
    modFolder('mods', 'Good', manifest('good'));
    expect(unzipSync(buildModPack(server).data)['EML-LICENSE.txt']).toBeUndefined();

    fs.writeFileSync(path.join(server, 'dbghelp.dll'), 'dll');
    const text = strFromU8(unzipSync(buildModPack(server).data)['EML-LICENSE.txt']!);
    expect(text).toContain('https://github.com/Brabb3l/kfc-parser');
    expect(text).toContain('GNU GENERAL PUBLIC LICENSE');
    expect(text).toContain('Version 3, 29 June 2007');
    expect(text).toContain('END OF TERMS AND CONDITIONS');
  });

  it('leaves Flamekeeper\'s own tweaks out of the zip', () => {
    modFolder('mods', 'Good', manifest('good'));
    setTweak(server, 'stacks', 2);

    expect(listMods(server)).toHaveLength(2);
    expect(shareableMods(server).map((m) => m.file)).toEqual(['Good']);
    const pack = buildModPack(server);
    expect(pack.count).toBe(1);
    expect(Object.keys(unzipSync(pack.data))).toEqual(['mods/Good/mod.json']);
  });

  it('refuses to zip when no mod is switched on, or only tweaks', () => {
    modFolder('mods-disabled', 'Off', manifest('off'));
    expect(() => buildModPack(server)).toThrow(/nothing to zip/);
    setTweak(server, 'stacks', 2);
    expect(() => buildModPack(server)).toThrow(/nothing to zip/);
  });

  it('keeps one request per person, up to a limit, next to the other mod notes', () => {
    const request = (user: string) => ({ user, name: `Player ${user}`, at: '2026-11-01T12:00:00.000Z', channel: '42' });
    expect(addModRequest(server, request('1'))).toBe('added');
    expect(addModRequest(server, request('1'))).toBe('waiting');
    setPlayersToo(server, 'x', true);
    expect(modRequests(server).map((r) => r.user)).toEqual(['1']);

    for (let i = 2; i <= MaxModRequests; i++) expect(addModRequest(server, request(String(i)))).toBe('added');
    expect(addModRequest(server, request('late'))).toBe('full');

    removeModRequest(server, '1');
    expect(modRequests(server)).toHaveLength(MaxModRequests - 1);
    expect(addModRequest(server, request('1'))).toBe('added');
  });
});

describe('mods', () => {
  it('lists folders and zips from mods and mods-disabled, with what is wrong', () => {
    modFolder('mods', 'Bigger Bags', manifest('bigger-bags', '1.2.0', 'Bigger Bags'));
    modFolder('mods', 'broken', '{ not json');
    modFolder('mods', '.hidden', manifest('hidden'));
    modFolder('mods-disabled', 'nested', null);
    fs.mkdirSync(path.join(server, 'mods-disabled', 'nested', 'inner'));
    fs.writeFileSync(path.join(server, 'mods-disabled', 'nested', 'inner', 'mod.json'), manifest('nested'));
    fs.copyFileSync(zipFile('z.zip', { 'mod.json': manifest('zipped') }), path.join(server, 'mods', 'zipped.zip'));
    fs.writeFileSync(path.join(server, 'mods', 'readme.txt'), 'not a mod');

    const mods = listMods(server);
    expect(mods.map((m) => m.file)).toEqual(['Bigger Bags', 'broken', 'nested', 'zipped.zip']);
    const bags = mods[0]!;
    expect(bags).toMatchObject({ id: 'bigger-bags', name: 'Bigger Bags', version: '1.2.0', enabled: true, authors: ['Someone'], problem: null });
    expect(mods[1]!.problem).toContain('cannot be read');
    expect(mods[2]).toMatchObject({ enabled: false });
    expect(mods[2]!.problem).toContain('too deep');
    expect(mods[3]).toMatchObject({ id: 'zipped', enabled: true, problem: null });
  });

  it('flags two switched on mods with the same id', () => {
    modFolder('mods', 'a', manifest('same'));
    modFolder('mods', 'b', manifest('same'));
    modFolder('mods-disabled', 'c', manifest('same'));
    const mods = listMods(server);
    expect(mods.filter((m) => m.problem != null).map((m) => m.file)).toEqual(['a', 'b']);
  });

  it('switches mods off and on by moving them, and removes them', () => {
    modFolder('mods', 'one', manifest('one'));
    setPlayersToo(server, 'one', true);
    setModEnabled(server, 'one', false);
    expect(fs.existsSync(path.join(server, 'mods-disabled', 'one', 'mod.json'))).toBe(true);
    expect(listMods(server)[0]).toMatchObject({ enabled: false, playersToo: true });
    setModEnabled(server, 'one', true);
    expect(fs.existsSync(path.join(server, 'mods', 'one'))).toBe(true);
    removeMod(server, 'one');
    expect(listMods(server)).toEqual([]);
    expect(() => setModEnabled(server, '..', true)).toThrow();
    expect(() => removeMod(server, 'missing')).toThrow(/not found/);
  });

  it('imports a zip with mod.json at the top as it is', () => {
    const result = importModZip(server, zipFile('dl.zip', { 'mod.json': manifest('top', '2.0.0', 'Top Mod'), 'patch.lua': '--' }), 'Top Mod-12-2-0.zip');
    expect(result).toEqual({ added: ['Top Mod 2.0.0'], replaced: [] });
    expect(fs.readdirSync(path.join(server, 'mods'))).toEqual(['Top Mod-12-2-0.zip']);
    expect(listMods(server)[0]).toMatchObject({ id: 'top', problem: null });
  });

  it('unpacks a zip with mod folders one level deep and replaces an older version, keeping it off', () => {
    modFolder('mods-disabled', 'old-copy', manifest('deep', '1.0.0'));
    const zip = zipFile('dl.zip', {
      'DeepMod/mod.json': manifest('deep', '1.1.0'),
      'DeepMod/scripts/a.lua': 'return 1',
      'Second/mod.json': manifest('second'),
      'Second/../../evil.txt': 'no',
    });
    const result = importModZip(server, zip, 'pack.zip');
    expect(result.added).toEqual(['deep 1.1.0', 'second 1.0.0']);
    expect(result.replaced).toEqual(['deep 1.0.0']);
    expect(fs.readFileSync(path.join(server, 'mods-disabled', 'DeepMod', 'scripts', 'a.lua'), 'utf8')).toBe('return 1');
    expect(fs.existsSync(path.join(server, 'mods-disabled', 'old-copy'))).toBe(false);
    expect(fs.existsSync(path.join(server, 'mods', 'Second', 'mod.json'))).toBe(true);
    expect(fs.existsSync(path.join(tmp, 'evil.txt'))).toBe(false);
  });

  it('refuses a zip without mod.json', () => {
    expect(() => importModZip(server, zipFile('x.zip', { 'readme.txt': 'hi' }), 'x.zip')).toThrow(/no mod.json/);
    expect(() => importModZip(server, zipFile('y.zip', { 'a/b/mod.json': manifest('y') }), 'y.zip')).toThrow(/too deep/);
    fs.writeFileSync(path.join(tmp, 'bad.zip'), 'not a zip');
    expect(() => importModZip(server, path.join(tmp, 'bad.zip'), 'bad.zip')).toThrow(/not a readable zip/);
  });

  it('turning off EML removes the dll and switches every mod off', () => {
    fs.writeFileSync(path.join(server, 'dbghelp.dll'), 'dll');
    fs.writeFileSync(path.join(server, 'eml.json'), '{}');
    modFolder('mods', 'one', manifest('one'));
    modFolder('mods-disabled', 'one', manifest('one-old'));
    expect(loaderState(server)).toEqual({ installed: true, version: null });
    expect(removeLoader(server)).toBe(1);
    expect(loaderState(server).installed).toBe(false);
    expect(fs.existsSync(path.join(server, 'eml.json'))).toBe(false);
    expect(fs.readdirSync(path.join(server, 'mods-disabled')).sort()).toEqual(['one', 'one (2)']);
  });

  it('writes, reads back and removes tweak mods', () => {
    expect(tweakValues(server)).toEqual({ stacks: 1, crafting: 1, chestSlots: 1, fishing: 1, catches: 1 });
    setTweak(server, 'stacks', 5);
    setTweak(server, 'crafting', 3);
    setTweak(server, 'chestSlots', 2);
    setTweak(server, 'fishing', 1.5);
    setTweak(server, 'catches', 1.35);
    expect(tweakValues(server)).toEqual({ stacks: 5, crafting: 3, chestSlots: 2, fishing: 1.5, catches: 1.35 });
    expect(listMods(server).map((m) => m.id).sort()).toEqual(['flamekeeper_catches', 'flamekeeper_chest_slots', 'flamekeeper_crafting', 'flamekeeper_fishing', 'flamekeeper_stacks']);
    expect(listMods(server).every((m) => m.enabled && m.problem == null)).toBe(true);
    expect(fs.readFileSync(path.join(server, 'mods', 'flamekeeper-crafting', 'src', 'mod.lua'), 'utf8')).toContain('local MULTIPLIER = 3');

    const stacks = listMods(server).find((m) => m.id === 'flamekeeper_stacks')!;
    setModEnabled(server, stacks.file, false);
    expect(tweakValues(server).stacks).toBe(1);
    setTweak(server, 'stacks', 2);
    expect(listMods(server).filter((m) => m.id === 'flamekeeper_stacks')).toHaveLength(1);

    for (const id of ['stacks', 'crafting', 'chestSlots', 'fishing', 'catches']) setTweak(server, id, 1);
    expect(listMods(server)).toEqual([]);
    expect(() => setTweak(server, 'crafting', 10)).toThrow();
    expect(() => setTweak(server, 'fishing', 1.03)).toThrow();
    expect(() => setTweak(server, 'chestSlots', 1.5)).toThrow();
    expect(() => setTweak(server, 'nope', 2)).toThrow();
  });

  it('brings tweak mods from an older Flamekeeper up to date', () => {
    setTweak(server, 'catches', 1.5);
    const lua = path.join(server, 'mods', 'flamekeeper-catches', 'src', 'mod.lua');
    fs.writeFileSync(lua, 'local MULTIPLIER = 3\nprint("old")\n', 'utf8');
    expect(refreshTweaks(server)).toEqual(['Better catches']);
    expect(fs.readFileSync(lua, 'utf8')).toContain('(MULTIPLIER - 1)');
    expect(tweakValues(server).catches).toBe(2); // 3 is past the slider: its end
    expect(refreshTweaks(server)).toEqual([]);
  });

  it('reads EML log lines', () => {
    const line = JSON.stringify({ timestamp: '2026-10-25T10:01:02.000Z', level: 'WARN', fields: { message: 'Mod failed', path: 'mods/x' }, target: 'eml' });
    expect(formatEmlLine(line)).toMatch(/^\d\d:\d\d:\d\d WARN  Mod failed {2}path=mods\/x$/);
    expect(formatEmlLine('plain text')).toBe('plain text');
  });
});
