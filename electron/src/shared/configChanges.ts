import { Game, General, NsPerMinute, Permissions, type Field } from './schema';
import type { Json, JsonObject } from './serverConfig';

// What changed between two versions of enshrouded_server.json, for the Discord channel: one section per tab group
// of the editor (Player, Enemies, ...), so "Health" reads as the player's health. Passwords are never shown, only
// that they changed. Groups are matched by name, so a reordered list is no change.

export interface ChangeSection {
  title: string;
  lines: string[];
}

interface Known { field: Field; section: string }

const TopFields = new Map<string, Known>(General.flatMap((g) => g.fields.map((field) => [field.key, { field, section: g.title }] as const)));
const GameFields = new Map<string, Known>(Game.flatMap((g) => g.fields.map((field) => [field.key, { field, section: g.title }] as const)));
const PermissionLabels = new Map(Permissions.map(([key, label]) => [key, label]));
const TopLabels: Record<string, string> = { gameSettingsPreset: 'Gameplay preset', password: 'Server password' };

const isObject = (v: Json | undefined): v is JsonObject => v != null && typeof v === 'object' && !Array.isArray(v);
const same = (a: Json | undefined, b: Json | undefined) => JSON.stringify(a) === JSON.stringify(b);
const isSecret = (key: string) => /password/i.test(key);

function show(value: Json | undefined, field?: Field): string {
  if (value === undefined) return 'not set';
  if (typeof value === 'boolean') return value ? 'on' : 'off';
  if (typeof value === 'number' && field?.kind === 'minutes') return `${Math.round((value / NsPerMinute) * 10) / 10} min`;
  if (typeof value === 'number' && field?.kind === 'factor') return `${value}×`;
  if (typeof value === 'string' && field?.choices != null) return field.choices.find(([v]) => v === value)?.[1] ?? value;
  if (typeof value === 'string') return value.length === 0 ? 'empty' : `"${value}"`;
  if (Array.isArray(value)) return value.length === 0 ? 'none' : value.map((v) => (typeof v === 'string' ? v : JSON.stringify(v))).join(', ');
  return JSON.stringify(value);
}

// "Health: 1.1× → **1×**" (Discord markdown: the new value stands out)
function changeLine(label: string, key: string, before: Json | undefined, after: Json | undefined, field?: Field): string {
  if (isSecret(key)) return `${label}: changed`;
  return `${label}: ${show(before, field)} → **${show(after, field)}**`;
}

const keysOf = (a: JsonObject, b: JsonObject) => [...new Set([...Object.keys(a), ...Object.keys(b)])];

export function configChanges(before: JsonObject, after: JsonObject): ChangeSection[] {
  const sections = new Map<string, string[]>();
  const add = (section: string, line: string) => {
    const list = sections.get(section);
    if (list == null) sections.set(section, [line]);
    else list.push(line);
  };
  for (const key of keysOf(before, after)) {
    const a = before[key], b = after[key];
    if (same(a, b)) continue;
    if (key === 'gameSettings') gameChanges(isObject(a) ? a : {}, isObject(b) ? b : {}, add);
    else if (key === 'userGroups') for (const line of groupChanges(Array.isArray(a) ? a : [], Array.isArray(b) ? b : [])) add('Groups and passwords', line);
    else if (key === 'bannedAccounts') for (const line of banChanges(Array.isArray(a) ? a : [], Array.isArray(b) ? b : [])) add('Banned players', line);
    else {
      const known = TopFields.get(key);
      add(known?.section ?? 'Server', changeLine(known?.field.label ?? TopLabels[key] ?? key, key, a, b, known?.field));
    }
  }
  // In the editor's order: General groups, then the Gameplay groups, then access
  const order = [...General.map((g) => g.title), ...Game.map((g) => g.title), 'Gameplay', 'Groups and passwords', 'Banned players'];
  const rank = (title: string) => { const i = order.indexOf(title); return i < 0 ? order.length : i; };
  return [...sections].map(([title, lines]) => ({ title, lines })).sort((x, y) => rank(x.title) - rank(y.title));
}

function gameChanges(before: JsonObject, after: JsonObject, add: (section: string, line: string) => void): void {
  for (const k of keysOf(before, after)) {
    if (same(before[k], after[k])) continue;
    const known = GameFields.get(k);
    add(known?.section ?? 'Gameplay', changeLine(known?.field.label ?? k, k, before[k], after[k], known?.field));
  }
}

function groupChanges(before: Json[], after: Json[]): string[] {
  const byName = (list: Json[]) => new Map(list.filter(isObject).map((g) => [typeof g.name === 'string' ? g.name : JSON.stringify(g.name), g]));
  const a = byName(before), b = byName(after);
  const out: string[] = [];
  for (const name of a.keys()) if (!b.has(name)) out.push(`${name}: removed`);
  for (const [name, g] of b) {
    const old = a.get(name);
    if (old == null) {
      out.push(`${name}: added`);
      continue;
    }
    for (const k of keysOf(old, g)) {
      if (same(old[k], g[k])) continue;
      out.push(changeLine(`${name}: ${PermissionLabels.get(k) ?? k}`, k, old[k], g[k]));
    }
  }
  return out;
}

function banChanges(before: Json[], after: Json[]): string[] {
  const a = new Set(before.map(String)), b = new Set(after.map(String));
  return [...[...b].filter((id) => !a.has(id)).map((id) => `Banned: ${id}`), ...[...a].filter((id) => !b.has(id)).map((id) => `Ban lifted: ${id}`)];
}

// The settings players care about, for "!settings": what the server is (name, slots, tags, chat) and how it plays.
// Never passwords, the IP or folders. Gameplay values only count with the Custom preset, so other presets are one line.
const OverviewGroups = ['Server', 'Chat'];

export function configOverview(config: JsonObject): ChangeSection[] {
  const sections: ChangeSection[] = [];
  const line = (f: Field, v: Json | undefined) => `${f.label}: ${show(v ?? (f.kind === 'tags' ? [] : f.def), f)}`;
  for (const g of General.filter((g) => OverviewGroups.includes(g.title)))
    sections.push({ title: g.title, lines: g.fields.map((f) => line(f, config[f.key])) });
  const preset = typeof config.gameSettingsPreset === 'string' ? config.gameSettingsPreset : 'Default';
  sections.push({ title: 'Gameplay', lines: [`Gameplay preset: ${preset}`] });
  if (preset === 'Custom') {
    const game = isObject(config.gameSettings) ? config.gameSettings : {};
    for (const g of Game) sections.push({ title: g.title, lines: g.fields.map((f) => line(f, game[f.key])) });
  }
  return sections;
}

// For "!power": what each group may do in game (players get a group through its password, which is never shown)
export function configPermissions(config: JsonObject): ChangeSection[] {
  const groups = Array.isArray(config.userGroups) ? config.userGroups.filter(isObject) : [];
  return groups.map((g) => {
    const can = Permissions.filter(([key]) => g[key] === true).map(([, label]) => label);
    const cannot = Permissions.filter(([key]) => g[key] !== true).map(([, label]) => label);
    const lines = [`Can: ${can.length > 0 ? can.join(', ') : 'nothing extra'}`];
    if (cannot.length > 0) lines.push(`Cannot: ${cannot.join(', ')}`);
    if (typeof g.reservedSlots === 'number' && g.reservedSlots > 0) lines.push(`Reserved slots: ${g.reservedSlots}`);
    return { title: typeof g.name === 'string' ? g.name : 'Group', lines };
  });
}
