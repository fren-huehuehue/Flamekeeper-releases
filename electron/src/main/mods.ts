import fs from 'node:fs';
import path from 'node:path';
import { strToU8, unzipSync, zipSync, type Zippable } from 'fflate';
import { Tweaks, nearestTweak, type ModInfo, type ModRequest, type TweakId } from '../shared/types';
import { Gpl3Text } from './gpl3';

// Mods through EML, the Enshrouded Mod Loader (github.com/Brabb3l/kfc-parser): dbghelp.dll next to
// enshrouded_server.exe loads every folder or .zip in mods\ that has a mod.json at its top. Flamekeeper keeps switched
// off mods in mods-disabled\ (EML does not look there) and its own notes in flamekeeper-mods.json.

export const ModsDir = 'mods';
export const DisabledDir = 'mods-disabled';
export const LoaderDll = 'dbghelp.dll';
const LoaderLicenseFile = 'EML-LICENSE.txt';
const EmlSource = 'https://github.com/Brabb3l/kfc-parser';
const StateFile = 'flamekeeper-mods.json';
const LatestRelease = 'https://api.github.com/repos/Brabb3l/kfc-parser/releases/latest';

interface ModsState {
  loaderVersion: string | null;   // the EML version Flamekeeper put there
  loaderSize: number;             // so a dll replaced by hand does not keep that version
  playersToo: string[];           // file names of mods each player needs as well
  modRequests: ModRequest[];      // who asked for the mods in Discord, waiting for an answer
}

const isModRequest = (r: Partial<ModRequest> | null): r is ModRequest =>
  typeof r?.user === 'string' && typeof r.name === 'string' && typeof r.at === 'string' && typeof r.channel === 'string';

export function readState(serverDir: string): ModsState {
  const state: ModsState = { loaderVersion: null, loaderSize: 0, playersToo: [], modRequests: [] };
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(serverDir, StateFile), 'utf8')) as Partial<ModsState>;
    if (typeof raw.loaderVersion === 'string') state.loaderVersion = raw.loaderVersion;
    if (typeof raw.loaderSize === 'number') state.loaderSize = raw.loaderSize;
    if (Array.isArray(raw.playersToo)) state.playersToo = raw.playersToo.filter((x): x is string => typeof x === 'string');
    if (Array.isArray(raw.modRequests)) state.modRequests = raw.modRequests.filter(isModRequest);
  } catch { /* none yet */ }
  return state;
}

function writeState(serverDir: string, state: ModsState): void {
  const file = path.join(serverDir, StateFile);
  fs.writeFileSync(file + '.tmp', JSON.stringify(state, null, 2), 'utf8');
  fs.renameSync(file + '.tmp', file);
}

// ================= Loader =================

export function loaderState(serverDir: string): { installed: boolean; version: string | null } {
  const dll = path.join(serverDir, LoaderDll);
  if (!fs.existsSync(dll)) return { installed: false, version: null };
  const state = readState(serverDir);
  return { installed: true, version: state.loaderVersion != null && fs.statSync(dll).size === state.loaderSize ? state.loaderVersion : null };
}

export interface LoaderRelease {
  version: string;
  url: string;
}

export async function latestLoader(): Promise<LoaderRelease> {
  const response = await fetch(LatestRelease, { headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'Flamekeeper' }, signal: AbortSignal.timeout(10_000) });
  if (!response.ok) throw new Error(`GitHub answered HTTP ${response.status}.`);
  const release = await response.json() as { tag_name?: string; assets?: { name?: string; browser_download_url?: string }[] };
  const asset = release.assets?.find((a) => a.name?.toLowerCase() === LoaderDll);
  if (release.tag_name == null || asset?.browser_download_url == null) throw new Error(`The latest EML release has no ${LoaderDll}.`);
  return { version: release.tag_name.replace(/^v/i, ''), url: asset.browser_download_url };
}

// Puts EML's dbghelp.dll next to the server and makes the mods folder; the server must be stopped
export async function installLoader(serverDir: string, release: LoaderRelease, log: (line: string) => void): Promise<void> {
  log(`Downloading EML ${release.version} (${LoaderDll}) ...`);
  const response = await fetch(release.url, { headers: { 'User-Agent': 'Flamekeeper' } });
  if (!response.ok) throw new Error(`EML download failed (HTTP ${response.status}).`);
  const data = Buffer.from(await response.arrayBuffer());
  const dll = path.join(serverDir, LoaderDll);
  fs.writeFileSync(dll + '.tmp', data);
  fs.renameSync(dll + '.tmp', dll);
  fs.mkdirSync(path.join(serverDir, ModsDir), { recursive: true });
  writeState(serverDir, { ...readState(serverDir), loaderVersion: release.version, loaderSize: data.length });
}

// Takes EML out: the dll and its settings go, every mod moves to mods-disabled\ (kept, so it can be switched on again).
// The game files EML changed come back with a SteamCMD validate afterwards.
export function removeLoader(serverDir: string): number {
  for (const name of [LoaderDll, 'eml.json']) fs.rmSync(path.join(serverDir, name), { force: true });
  const mods = path.join(serverDir, ModsDir);
  let moved = 0;
  if (isDir(mods)) {
    fs.mkdirSync(path.join(serverDir, DisabledDir), { recursive: true });
    for (const name of fs.readdirSync(mods)) {
      if (!isModEntry(path.join(mods, name))) continue;
      fs.renameSync(path.join(mods, name), freeName(path.join(serverDir, DisabledDir), name));
      moved++;
    }
  }
  return moved;
}

// ================= Mods =================

const manifests = new Map<string, { stamp: string; manifest: Manifest | string }>();

interface Manifest {
  id: string;
  name: string;
  version: string | null;
  description: string | null;
  authors: string[];
}

function isModEntry(full: string): boolean {
  const name = path.basename(full);
  if (name.startsWith('.')) return false; // EML skips these as well
  try {
    const stat = fs.statSync(full);
    return stat.isDirectory() || (stat.isFile() && name.toLowerCase().endsWith('.zip'));
  } catch { return false; }
}

function parseManifest(text: string): Manifest | string {
  let raw: Record<string, unknown>;
  try { raw = JSON.parse(text.replace(/^﻿/, '')) as Record<string, unknown>; } catch (e) { return `mod.json cannot be read: ${(e as Error).message}`; }
  if (typeof raw.id !== 'string' || !/^[a-z][a-z0-9_-]*$/.test(raw.id)) return 'mod.json has no valid id (lowercase letters, digits, - and _).';
  return {
    id: raw.id,
    name: typeof raw.name === 'string' && raw.name.trim().length > 0 ? raw.name : raw.id,
    version: typeof raw.version === 'string' ? raw.version : null,
    description: typeof raw.description === 'string' ? raw.description : null,
    authors: Array.isArray(raw.authors) ? raw.authors.filter((a): a is string => typeof a === 'string') : [],
  };
}

// mod.json of a mod folder or zip; cached by size and time, since a zip is read whole
function manifestOf(full: string): Manifest | string {
  const stat = fs.statSync(full);
  const json = stat.isDirectory() ? (() => { try { return fs.statSync(path.join(full, 'mod.json')); } catch { return null; } })() : null;
  const stamp = stat.isDirectory() ? `dir|${json?.size}|${json?.mtimeMs}` : `${stat.size}|${stat.mtimeMs}`;
  const cached = manifests.get(full);
  if (cached?.stamp === stamp) return cached.manifest;
  let manifest: Manifest | string;
  if (stat.isDirectory()) {
    const file = path.join(full, 'mod.json');
    manifest = fs.existsSync(file) ? parseManifest(fs.readFileSync(file, 'utf8'))
      : fs.readdirSync(full).some((n) => fs.existsSync(path.join(full, n, 'mod.json'))) ? 'mod.json is one folder too deep; EML needs it at the top of the mod folder.'
      : 'No mod.json in this folder.';
  } else {
    try {
      const files = unzipSync(fs.readFileSync(full), { filter: (f) => f.name === 'mod.json' });
      manifest = files['mod.json'] != null ? parseManifest(Buffer.from(files['mod.json']).toString('utf8')) : 'No mod.json at the top of this zip.';
    } catch (e) { manifest = `Not a readable zip: ${(e as Error).message}`; }
  }
  manifests.set(full, { stamp, manifest });
  return manifest;
}

export function listMods(serverDir: string): ModInfo[] {
  const state = readState(serverDir);
  const out: ModInfo[] = [];
  for (const [dir, enabled] of [[ModsDir, true], [DisabledDir, false]] as const) {
    const root = path.join(serverDir, dir);
    if (!isDir(root)) continue;
    for (const file of fs.readdirSync(root)) {
      const full = path.join(root, file);
      if (!isModEntry(full)) continue;
      const m = manifestOf(full);
      out.push(typeof m === 'string'
        ? { file, id: null, name: file, version: null, description: null, authors: [], enabled, playersToo: state.playersToo.includes(file), problem: m }
        : { file, ...m, enabled, playersToo: state.playersToo.includes(file), problem: null });
    }
  }
  // EML refuses two mods with the same id
  for (const m of out) {
    if (m.enabled && m.id != null && out.some((o) => o !== m && o.enabled && o.id === m.id))
      m.problem = `Another switched on mod has the same id (${m.id}); switch one of them off.`;
  }
  return out.sort((a, b) => a.name.localeCompare(b.name, 'en', { sensitivity: 'base' }));
}

// Where a mod is now; refuses names that leave the folder
function locate(serverDir: string, file: string): { full: string; enabled: boolean } {
  if (file.length === 0 || path.basename(file) !== file || file === '.' || file === '..') throw new Error(`Not a mod name: ${file}`);
  for (const [dir, enabled] of [[ModsDir, true], [DisabledDir, false]] as const) {
    const full = path.join(serverDir, dir, file);
    if (fs.existsSync(full)) return { full, enabled };
  }
  throw new Error(`Mod not found: ${file}`);
}

export function setModEnabled(serverDir: string, file: string, enabled: boolean): void {
  const at = locate(serverDir, file);
  if (at.enabled === enabled) return;
  const target = path.join(serverDir, enabled ? ModsDir : DisabledDir, file);
  if (fs.existsSync(target)) throw new Error(`${file} is in both mods and mods-disabled; remove one of them first.`);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.renameSync(at.full, target);
}

export function removeMod(serverDir: string, file: string): void {
  fs.rmSync(locate(serverDir, file).full, { recursive: true, force: true });
  setPlayersToo(serverDir, file, false);
}

export function setPlayersToo(serverDir: string, file: string, on: boolean): void {
  const state = readState(serverDir);
  const has = state.playersToo.includes(file);
  if (has === on) return;
  state.playersToo = on ? [...state.playersToo, file] : state.playersToo.filter((f) => f !== file);
  writeState(serverDir, state);
}

// ================= Sharing the mods =================

export const MaxModRequests = 20;
export const MaxModPack = 1024 * 1024 * 1024;

export const modRequests = (serverDir: string) => readState(serverDir).modRequests;

// One open request per person, and a limit so nobody can fill the list by typing the command under many accounts
export function addModRequest(serverDir: string, request: ModRequest): 'added' | 'waiting' | 'full' {
  const state = readState(serverDir);
  if (state.modRequests.some((r) => r.user === request.user)) return 'waiting';
  if (state.modRequests.length >= MaxModRequests) return 'full';
  state.modRequests.push(request);
  writeState(serverDir, state);
  return 'added';
}

export function removeModRequest(serverDir: string, user: string): void {
  const state = readState(serverDir);
  state.modRequests = state.modRequests.filter((r) => r.user !== user);
  writeState(serverDir, state);
}

// What a player can get: switched on mods that EML can load, without Flamekeeper's own tweaks (they work on the server
// alone, and carry the owner's settings)
export function shareableMods(serverDir: string): ModInfo[] {
  const tweaks = new Set(Object.values(TweakMods).map((t) => t.folder));
  return listMods(serverDir).filter((m) => m.enabled && m.problem == null && !tweaks.has(m.file));
}

// EML is GPL-3: whoever passes it on includes the license and says where its source is
function loaderLicense(serverDir: string): string {
  const { version } = loaderState(serverDir);
  return [
    `EML, the Enshrouded Mod Loader (${LoaderDll} in this zip)${version != null ? `, version ${version}` : ''}`,
    'Passed on unchanged. EML comes under the GNU General Public License, version 3, printed below.',
    `Source code: ${EmlSource}${version != null ? `/tree/v${version}` : ''}`,
    '',
    Gpl3Text,
  ].join('\n');
}

// The shareable mods plus EML itself and its license, in one zip with dbghelp.dll and a mods folder at the top:
// unzipped in the game folder, they land where they belong. A mod that is a zip itself goes in as it is.
export function buildModPack(serverDir: string): { data: Uint8Array; count: number; loader: boolean } {
  const mods = shareableMods(serverDir);
  if (mods.length === 0) throw new Error("No mods to share are switched on (Flamekeeper's own tweaks stay on the server), so there is nothing to zip.");
  const entries: Zippable = {};
  let total = 0;
  const add = (full: string, entry: string) => {
    total += fs.statSync(full).size;
    if (total > MaxModPack) throw new Error('The mods together are larger than 1 GB, too much to zip here. Use the Mods folder.');
    entries[entry] = fs.readFileSync(full);
  };
  const addFolder = (folder: string, entry: string) => {
    for (const item of fs.readdirSync(folder, { withFileTypes: true })) {
      if (item.isDirectory()) addFolder(path.join(folder, item.name), `${entry}/${item.name}`);
      else if (item.isFile()) add(path.join(folder, item.name), `${entry}/${item.name}`);
    }
  };
  for (const mod of mods) {
    const full = path.join(serverDir, ModsDir, mod.file);
    if (fs.statSync(full).isDirectory()) addFolder(full, `${ModsDir}/${mod.file}`);
    else add(full, `${ModsDir}/${mod.file}`);
  }
  const loader = fs.existsSync(path.join(serverDir, LoaderDll));
  if (loader) {
    add(path.join(serverDir, LoaderDll), LoaderDll);
    entries[LoaderLicenseFile] = strToU8(loaderLicense(serverDir));
  }
  return { data: zipSync(entries, { level: 6 }), count: mods.length, loader };
}

export interface ImportResult {
  added: string[];      // names of the mods that came in
  replaced: string[];   // older versions they took the place of (same id)
}

// A zip with mod.json at the top goes into mods\ as it is; a zip with one or more folders that each have a mod.json at
// their top (the usual Nexus download) is unpacked, one mod folder each. A mod with the id of one that is there
// already replaces it and keeps its on/off state.
export function importModZip(serverDir: string, zipPath: string, originalName: string): ImportResult {
  const data = fs.readFileSync(zipPath);
  let files: Record<string, Uint8Array>;
  try { files = unzipSync(data); } catch (e) { throw new Error(`${originalName} is not a readable zip: ${(e as Error).message}`); }
  // Windows PowerShell 5's Compress-Archive writes backslashes in entry names
  files = Object.fromEntries(Object.entries(files).map(([name, content]) => [name.replace(/\\/g, '/'), content]));
  const existing = listMods(serverDir);
  const result: ImportResult = { added: [], replaced: [] };

  // Puts one mod in place; returns where it goes, after taking out an older one with the same id
  const place = (manifest: Manifest | string, wanted: string): string => {
    if (typeof manifest === 'string') throw new Error(`${originalName}: ${manifest}`);
    const old = existing.find((m) => m.id === manifest.id);
    let dir = path.join(serverDir, ModsDir);
    if (old != null) {
      const at = locate(serverDir, old.file);
      if (!at.enabled) dir = path.join(serverDir, DisabledDir);
      fs.rmSync(at.full, { recursive: true, force: true });
      if (old.playersToo) setPlayersToo(serverDir, old.file, false);
      result.replaced.push(old.version != null ? `${old.name} ${old.version}` : old.name);
    }
    result.added.push(manifest.version != null ? `${manifest.name} ${manifest.version}` : manifest.name);
    fs.mkdirSync(dir, { recursive: true });
    return freeName(dir, wanted);
  };

  if (files['mod.json'] != null) {
    const target = place(parseManifest(Buffer.from(files['mod.json']).toString('utf8')), safeName(originalName.replace(/\.zip$/i, '')) + '.zip');
    fs.copyFileSync(zipPath, target);
    return result;
  }

  const tops = new Set(Object.keys(files).map((n) => n.split('/')[0]!).filter((n) => n.length > 0));
  const modTops = [...tops].filter((t) => files[`${t}/mod.json`] != null);
  if (modTops.length === 0) {
    const deeper = Object.keys(files).some((n) => n.endsWith('/mod.json'));
    throw new Error(deeper ? `${originalName}: mod.json is too deep in the zip. Unpack it and zip the folder that holds mod.json.` : `${originalName} has no mod.json, so it is not an EML mod.`);
  }
  for (const top of modTops) {
    const target = place(parseManifest(Buffer.from(files[`${top}/mod.json`]!).toString('utf8')), safeName(top));
    const root = path.resolve(target).toLowerCase() + path.sep;
    for (const [entry, content] of Object.entries(files)) {
      if (!entry.startsWith(top + '/') || entry.endsWith('/')) continue;
      const dest = path.resolve(target, entry.slice(top.length + 1));
      if (!dest.toLowerCase().startsWith(root)) continue; // no paths outside the mod folder
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, content);
    }
  }
  return result;
}

// ================= Tweaks =================

// Flamekeeper's own mods: one small EML patch per tweak (Bigger stacks, Faster crafting, More chest slots), each in
// mods\flamekeeper-<name> like any other mod (so it shows in the list). The chosen value is read back from its mod.lua.
const TweakLine = /^local MULTIPLIER = (\d+(?:\.\d+)?)$/m;

interface TweakMod {
  folder: string;
  id: string;
  description: (x: number) => string;
  body: string[];   // Lua after "local MULTIPLIER = x"
}

const TweakMods: Record<TweakId, TweakMod> = {
  stacks: {
    folder: 'flamekeeper-stacks',
    id: 'flamekeeper_stacks',
    description: (x) => `Stacks hold ${x}x as many items.`,
    body: [
      'local CAP = 65535 -- maxStackSize is a u16',
      'local n = 0',
      'for _, item in ipairs(game.assets.get_resources_by_type("keen::ItemInfo")) do',
      '  local d = item.data',
      '  if d.maxStackSize > 1 then',
      '    d.maxStackSize = math.min(math.floor(d.maxStackSize * MULTIPLIER), CAP)',
      '    n = n + 1',
      '  end',
      'end',
      'print("Bigger stacks: x" .. MULTIPLIER .. " on " .. n .. " items")',
    ],
  },
  crafting: {
    folder: 'flamekeeper-crafting',
    id: 'flamekeeper_crafting',
    description: (x) => `Timed recipes (smelter, kiln, loom...) take 1/${x} of the time.`,
    body: [
      'local n = 0',
      'for _, recipe in ipairs(game.assets.get_resources_by_type("keen::RecipeRegistryResource")[1].data.recipes) do',
      '  local d = recipe.craftingDuration.value -- nanoseconds',
      '  if d > 0 then',
      '    recipe.craftingDuration.value = math.max(1, math.floor(d / MULTIPLIER))',
      '    n = n + 1',
      '  end',
      'end',
      'print("Faster crafting: x" .. MULTIPLIER .. " on " .. n .. " recipes")',
    ],
  },
  chestSlots: {
    folder: 'flamekeeper-chest-slots',
    id: 'flamekeeper_chest_slots',
    description: (x) => `Chests you build get ${x}x as many slots; placed chests keep theirs until rebuilt.`,
    body: [
      'local CAP = 255 -- slot counts are a u8',
      '-- Player-built storage: Prop_Decoration_T0..T6_Storage_* (plain and magic chests)',
      'local n = 0',
      'for _, r in ipairs(game.assets.get_resources_by_type("keen::ecs::TemplateResource")) do',
      '  local t = r.data',
      '  if string.match(t.name, "^Prop_Decoration_T%d_Storage_") then',
      '    for _, comp in ipairs(t.components) do',
      '      if comp.type == "keen::ecs::InventorySetup" then',
      '        local slots = math.min(comp.value.genericSlotCount * MULTIPLIER, CAP)',
      '        comp.value.genericSlotCount = slots',
      '        comp.value.availableSlotCount = slots',
      '        n = n + 1',
      '      elseif comp.type == "keen::ecs::InventorySetupOverwrite" then',
      '        comp.value.genericSlotCount = math.min(comp.value.genericSlotCount * MULTIPLIER, CAP)',
      '      end',
      '    end',
      '  end',
      'end',
      'print("More chest slots: x" .. MULTIPLIER .. " on " .. n .. " chest types")',
    ],
  },
  fishing: {
    folder: 'flamekeeper-fishing',
    id: 'flamekeeper_fishing',
    description: (x) => `The fish's bar fills ${x}x as fast when you steer against it, fish bite sooner and you get more time to click.`,
    body: [
      '-- The fish templates carry the minigame values; the server runs the minigame and tells players its state.',
      '-- Rounds and bite attempts are rounded, so small steps leave them alone and only the bar and the waiting change.',
      'local function fewer(v) return math.max(1, math.floor(v / MULTIPLIER + 0.5)) end',
      'local function scale(t, by) t.value = math.floor(t.value * by) end',
      'local n = 0',
      'for _, r in ipairs(game.assets.get_resources_by_type("keen::ecs::TemplateResource")) do',
      '  for _, comp in ipairs(r.data.components) do',
      '    if comp.type == "keen::ecs::Fishable" and comp.value.isFish then',
      '      local f = comp.value',
      '      f.endurance = f.endurance / MULTIPLIER -- the bar you fill by steering against the fish',
      '      f.fightsToPlay = fewer(f.fightsToPlay)',
      '      f.minBiteAttempts = fewer(f.minBiteAttempts)',
      '      f.maxBiteAttempts = math.max(f.minBiteAttempts, fewer(f.maxBiteAttempts))',
      '      scale(f.minTimeUntilVisible, 1 / MULTIPLIER)',
      '      scale(f.maxTimeUntilVisible, 1 / MULTIPLIER)',
      '      scale(f.quickTimeEventTimeFrame, MULTIPLIER) -- the time to click',
      '      n = n + 1',
      '    end',
      '  end',
      'end',
      'print("Faster fishing: x" .. MULTIPLIER .. " on " .. n .. " fish")',
    ],
  },
  catches: {
    folder: 'flamekeeper-catches',
    id: 'flamekeeper_catches',
    description: (x) => `Legendary fish and junk loot come up ${x}x as often, lower rarities less so; shoes and junk ${x}x less.`,
    body: [
      '-- Linear over the rarities: Common stays, Legendary gets MULTIPLIER (x^step was far too strong)',
      'local STEP = { Common = 0, Uncommon = 1, Rare = 2, Epic = 3, Legendary = 4 }',
      'local rarity = {}',
      'for _, item in ipairs(game.assets.get_resources_by_type("keen::ItemInfo")) do',
      '  rarity[item.data.itemId.value] = STEP[item.data.rarity] or 0',
      'end',
      'local function boost(entry) entry.weight = entry.weight * (1 + (MULTIPLIER - 1) * (rarity[entry.item.value] or 0) / 4) end',
      'local tables, junk = 0, 0',
      'for _, r in ipairs(game.assets.get_resources_by_type("keen::fishing::FishSpawnTableResource")) do',
      '  local t = r.data',
      '  for _, e in ipairs(t.fishEntries) do boost(e) end',
      '  for _, e in ipairs(t.shoeEntries) do e.percentage = e.percentage / MULTIPLIER end',
      '  t.trashEntry.percentage = t.trashEntry.percentage / MULTIPLIER',
      '  tables = tables + 1',
      'end',
      '-- What a piece of junk holds when you do catch one',
      'for _, r in ipairs(game.assets.get_resources_by_type("keen::fishing::TrashLootTableResource")) do',
      '  for _, e in ipairs(r.data.entries) do boost(e) end',
      '  junk = junk + 1',
      'end',
      'print("Better catches: x" .. MULTIPLIER .. " on " .. tables .. " fishing spots and " .. junk .. " junk tables")',
    ],
  },
};

export function tweakValues(serverDir: string): Record<TweakId, number> {
  const out = {} as Record<TweakId, number>;
  for (const t of Tweaks) {
    try {
      const lua = fs.readFileSync(path.join(serverDir, ModsDir, TweakMods[t.id].folder, 'src', 'mod.lua'), 'utf8');
      out[t.id] = Number(TweakLine.exec(lua)?.[1] ?? 1);
    } catch { out[t.id] = 1; }
  }
  return out;
}

// Before a start: tweak mods written by an older Flamekeeper get this version's Lua (same value, or the nearest
// one this version allows)
export function refreshTweaks(serverDir: string): string[] {
  const refreshed: string[] = [];
  for (const [t, value] of Object.entries(tweakValues(serverDir)) as [TweakId, number][]) {
    if (value === 1) continue;
    const file = path.join(serverDir, ModsDir, TweakMods[t].folder, 'src', 'mod.lua');
    const before = fs.readFileSync(file, 'utf8');
    setTweak(serverDir, t, nearestTweak(t, value));
    if (fs.readFileSync(file, 'utf8') !== before) refreshed.push(Tweaks.find((x) => x.id === t)!.name);
  }
  return refreshed;
}

// 1 takes the tweak's mod out (also a switched off copy); anything else writes it in mods\
export function setTweak(serverDir: string, id: string, value: number): void {
  const def = Tweaks.find((t) => t.id === id);
  if (def == null) throw new Error(`Unknown tweak: ${id}`);
  if (Math.abs(nearestTweak(def.id, value) - value) > 1e-9) throw new Error(`${def.name} cannot be set to ${value}.`);
  const mod = TweakMods[def.id];
  for (const dir of [ModsDir, DisabledDir]) fs.rmSync(path.join(serverDir, dir, mod.folder), { recursive: true, force: true });
  setPlayersToo(serverDir, mod.folder, false);
  if (value === 1) return;
  const root = path.join(serverDir, ModsDir, mod.folder);
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  fs.writeFileSync(path.join(root, 'mod.json'), JSON.stringify({
    id: mod.id,
    name: def.name,
    version: '1.0.0',
    capabilities: ['patch'],
    description: `${mod.description(value)} (set on the Mods tab in Flamekeeper)`,
    authors: ['Flamekeeper'],
  }, null, 2), 'utf8');
  fs.writeFileSync(path.join(root, 'src', 'mod.lua'), [
    `-- Written by Flamekeeper (Mods tab > Tweaks > ${def.name}); changing it there rewrites this file.`,
    `local MULTIPLIER = ${nearestTweak(def.id, value)}`,
    ...mod.body,
    '',
  ].join('\n'), 'utf8');
}

// ================= EML's log =================

// EML writes JSON lines to logs\<date>.eml.log next to the server (the server's working folder)
export function newestEmlLog(serverDir: string): string | null {
  const dir = path.join(serverDir, 'logs');
  if (!isDir(dir)) return null;
  let best: { file: string; time: number } | null = null;
  for (const name of fs.readdirSync(dir)) {
    if (!isEmlLog(name)) continue;
    try {
      const time = fs.statSync(path.join(dir, name)).mtimeMs;
      if (best == null || time > best.time) best = { file: path.join(dir, name), time };
    } catch { /* removed meanwhile */ }
  }
  return best?.file ?? null;
}

export const isEmlLog = (name: string) => /eml\.log$/i.test(name);

// The last lines as "12:01:02 WARN message key=value"
export function emlLogLines(file: string, count: number): string[] {
  let text: string;
  try {
    const size = fs.statSync(file).size;
    const start = Math.max(0, size - 128 * 1024);
    const buffer = Buffer.alloc(size - start);
    const fd = fs.openSync(file, 'r');
    try { fs.readSync(fd, buffer, 0, buffer.length, start); } finally { fs.closeSync(fd); }
    text = buffer.toString('utf8');
  } catch (e) { return [(e as Error).message]; }
  return text.split('\n').filter((l) => l.trim().length > 0).slice(-count).map(formatEmlLine);
}

export function formatEmlLine(line: string): string {
  try {
    const e = JSON.parse(line) as { timestamp?: string; level?: string; fields?: Record<string, unknown> };
    const { message, ...rest } = e.fields ?? {};
    const time = e.timestamp != null ? new Date(e.timestamp) : null;
    const clock = time != null && !Number.isNaN(time.getTime()) ? time.toTimeString().slice(0, 8) + ' ' : '';
    const extra = Object.entries(rest).map(([k, v]) => `${k}=${typeof v === 'string' ? v : JSON.stringify(v)}`).join(' ');
    return `${clock}${(e.level ?? '').padEnd(5)} ${String(message ?? '')}${extra ? '  ' + extra : ''}`;
  } catch {
    return line.trimEnd();
  }
}

// ================= Helpers =================

function isDir(p: string): boolean {
  try { return fs.statSync(p).isDirectory(); } catch { return false; }
}

const safeName = (name: string) => name.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/^\.+/, '').trim() || 'mod';

// name, or "name (2)" when that is taken
function freeName(dir: string, name: string): string {
  const ext = name.toLowerCase().endsWith('.zip') ? '.zip' : '';
  const base = ext ? name.slice(0, -4) : name;
  let candidate = path.join(dir, name);
  for (let i = 2; fs.existsSync(candidate); i++) candidate = path.join(dir, `${base} (${i})${ext}`);
  return candidate;
}
