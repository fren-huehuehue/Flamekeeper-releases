import { AllGame, General, Tags } from './schema';

// enshrouded_server.json as a plain object that the editor changes in place: keys and order the tool does not know
// about survive a save (object keys keep their order).

export const ConfigFileName = 'enshrouded_server.json';

export type Json = null | boolean | number | string | Json[] | JsonObject;
export interface JsonObject { [key: string]: Json }

// JSON as the server reads it: comments and trailing commas are allowed, a byte order mark is skipped
export function parseConfig(text: string): JsonObject {
  const value = JSON.parse(stripJsonExtras(text.replace(/^﻿/, ''))) as Json;
  if (value == null || typeof value !== 'object' || Array.isArray(value)) throw new Error('The file does not contain a JSON object.');
  return value;
}

export function stripJsonExtras(text: string): string {
  let out = '';
  let i = 0;
  const n = text.length;
  while (i < n) {
    const c = text[i]!;
    if (c === '"') {
      let j = i + 1;
      while (j < n && text[j] !== '"') j += text[j] === '\\' ? 2 : 1;
      out += text.slice(i, j + 1);
      i = j + 1;
    } else if (c === '/' && text[i + 1] === '/') {
      while (i < n && text[i] !== '\n') i++;
    } else if (c === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      i = end < 0 ? n : end + 2;
    } else if (c === ',' && /^\s*[}\]]/.test(text.slice(i + 1, i + 200).replace(/\/\/[^\n]*|\/\*[\s\S]*?\*\//g, ''))) {
      i++; // trailing comma
    } else {
      out += c;
      i++;
    }
  }
  return out;
}

export const toJson = (root: JsonObject) => JSON.stringify(root, null, 2);

export function getString(obj: JsonObject, key: string): string | null {
  const v = obj[key];
  return typeof v === 'string' ? v : null;
}

export function getNumber(obj: JsonObject, key: string): number | null {
  const v = obj[key];
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

export function getBool(obj: JsonObject, key: string): boolean | null {
  const v = obj[key];
  return typeof v === 'boolean' ? v : null;
}

function child<T extends Json>(root: JsonObject, key: string, isRight: (v: Json | undefined) => boolean, make: () => T): T {
  if (!isRight(root[key])) root[key] = make();
  return root[key] as T;
}

const isObject = (v: Json | undefined) => v != null && typeof v === 'object' && !Array.isArray(v);

export const gameSettings = (root: JsonObject) => child<JsonObject>(root, 'gameSettings', isObject, () => ({}));
export const userGroups = (root: JsonObject) => child<Json[]>(root, 'userGroups', Array.isArray, () => []);
export const bannedAccounts = (root: JsonObject) => child<Json[]>(root, 'bannedAccounts', Array.isArray, () => []);

export const groupObjects = (root: JsonObject) => userGroups(root).filter((g): g is JsonObject => isObject(g));

export const queryPort = (root: JsonObject) => getNumber(root, 'queryPort') ?? 15637;

// Values the server rejects with "Invalid Server Configuration" and then exits right away
export function refusals(root: JsonObject): string[] {
  const out: string[] = [];
  const tags = root.tags;
  const badTags = (Array.isArray(tags) ? tags : []).map((t) => (typeof t === 'string' ? t : JSON.stringify(t))).filter((t) => !Tags.includes(t));
  if (badTags.length > 0) out.push(`Tags the server does not accept: ${badTags.join(', ')}. Untick them on the General tab.`);
  for (const g of groupObjects(root)) {
    if (getBool(g, 'canEditBase') === true && getBool(g, 'canEditWorld') !== true)
      out.push(`Group '${getString(g, 'name') ?? ''}' may edit bases but not the world; the server does not allow that. Turn on Edit world or turn off Edit bases.`);
  }
  return out;
}

// Problems worth a question before saving (the refusals plus password mistakes)
export function groupProblems(root: JsonObject): string[] {
  const out = refusals(root);
  const groups = groupObjects(root);
  for (const g of groups) {
    if ((getString(g, 'password') ?? '').length === 0) out.push(`Group '${getString(g, 'name') ?? ''}' has no password: anyone gets in.`);
  }
  const count = (values: string[]) => {
    const m = new Map<string, number>();
    for (const v of values) m.set(v, (m.get(v) ?? 0) + 1);
    return m;
  };
  for (const [, n] of count(groups.map((g) => getString(g, 'password') ?? '').filter((p) => p.length > 0))) {
    if (n > 1) out.push(`${n} groups share the same password; the server cannot tell them apart.`);
  }
  for (const [name, n] of count(groups.map((g) => (getString(g, 'name') ?? '').toLowerCase()))) {
    if (n > 1) out.push(`The group name '${groups.map((g) => getString(g, 'name') ?? '').find((x) => x.toLowerCase() === name)}' is used more than once.`);
  }
  return out;
}

export function newGroup(name: string, password: string, kick: boolean, inv: boolean, world: boolean, baseEdit: boolean, baseExtend: boolean): JsonObject {
  return {
    name,
    password,
    canKickBan: kick,
    canAccessInventories: inv,
    canEditWorld: world,
    canEditBase: baseEdit,
    canExtendBase: baseExtend,
    reservedSlots: 0,
  };
}

// A fresh file with every known setting at its default and the four default groups
export function createDefaultConfig(): JsonObject {
  const root: JsonObject = {};
  for (const f of General.flatMap((g) => g.fields)) root[f.key] = f.kind === 'tags' ? [] : f.def;
  root.gameSettingsPreset = 'Default';
  const game: JsonObject = {};
  for (const f of AllGame) game[f.key] = f.def;
  root.gameSettings = game;
  root.userGroups = [
    newGroup('Admin', generatePassword(), true, true, true, true, true),
    newGroup('Friend', generatePassword(), false, true, true, true, true),
    newGroup('Guest', generatePassword(), false, false, true, false, false),
    newGroup('Visitor', generatePassword(), false, false, false, false, false),
  ];
  root.bannedAccounts = [];
  return root;
}

// No look-alike characters (0/O, 1/l/I), easy to read out over voice chat
const PasswordAlphabet = 'abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';

export function generatePassword(length = 12): string {
  const out: string[] = [];
  const bytes = new Uint8Array(1);
  while (out.length < length) {
    globalThis.crypto.getRandomValues(bytes);
    // Rejection sampling, so every character is equally likely
    if (bytes[0]! < 256 - (256 % PasswordAlphabet.length)) out.push(PasswordAlphabet[bytes[0]! % PasswordAlphabet.length]!);
  }
  return out.join('');
}
