// Playtime milestones for the Discord channel (Settings > Discord): a player who has been online for 2, 4, 6, 8 or 12
// hours in one go gets teased, and the longer they play, the more unhinged it gets. A player who leaves can be sent
// off with an insult instead (off by default). {name} is the player, {time} in a leave joke how long they
// played. Lines rotate: each kind goes through all of its lines, built-in and the player's own, in a shuffled order
// before any comes back.

import fs from 'node:fs';
import { MilestoneHours, type JokeKind, type Milestone } from '../shared/jokes';
import { writeAtomic } from './settings';

export { MilestoneHours, type JokeKind, type Milestone };

export const Lines: Record<JokeKind, string[]> = {
  2: [
    '{name} has been online for 2 hours. The Flame is proud. Their posture is not.',
    '2 hours in. {name} has spent more time sorting chests than fighting.',
    '{name}: 2 hours. Drink some water, or become one with the Shroud.',
    '2 hours, {name}. "Just one more quick dungeon," they said.',
    '{name} has played for 2 hours and still has not found the bed they placed somewhere.',
    '2 hours. {name} is warming up. Nobody asked them to.',
    'Friendly reminder: {name} has been online for 2 hours. Stretch your legs, you gremlin.',
    '{name}: 2 hours in and already lost a full inventory to a ledge. Classic.',
    '2 hours. {name} has rebuilt the same wall four times. It is still crooked.',
    '{name} hit 2 hours. The cat has been staring at you the whole time.',
  ],
  4: [
    '4 hours. {name} has built more stairs than the rest of the server combined.',
    '{name} hit 4 hours. Somewhere, a houseplant is dying of neglect.',
    '4 hours, {name}. The Fell are starting to recognise you. They are not happy about it.',
    '{name} has been online for 4 hours. Your bed called. We told it you moved out.',
    '4 hours. {name} has eaten nothing but in-game mushroom soup. Real stomach: empty.',
    '{name}: 4 hours. You have officially missed a meal. Rookie numbers though.',
    '4 hours, {name}. Your crafting bench knows you better than your friends do.',
    '{name} is 4 hours deep. Their chair now has a permanent dent in their shape.',
    '4 hours. Someone check on {name}. Blink twice if the Shroud has you.',
    '{name}: 4 hours. Your mum called. She says the dishes are still there.',
  ],
  6: [
    '6 hours! {name} now legally counts as a resident of Embervale. Pay your taxes.',
    '{name} has been online for 6 hours. To them, the sun is just a rumour.',
    '6 hours. {name}, your chair has filed a restraining order.',
    '{name} reached 6 hours. Achievement unlocked: forgot what food tastes like.',
    '6 hours, {name}. The Shroud is no longer outside. It is in your room now.',
    '{name}: 6 hours. Vitamin D levels: Fell Thunderbrute.',
    '6 HOURS. {name} has started talking to the Flame Altar. It is answering.',
    '{name} has been online for 6 hours. Your houseplants have formed a support group.',
    '6 hours. {name} smells like a Fell swamp and they do not even live in one.',
    '{name}: 6 hours. Your keyboard is begging for mercy. So is your spine.',
  ],
  8: [
    '8 hours. {name} just did a full work day. Unpaid. In the Shroud. Absolute lunatic.',
    '{name}: 8 hours. At this point the Flame Altar should pay YOU rent.',
    '8 hours, {name}. Touch grass. Real grass. Not the kind you farm for fibre.',
    '{name} has been online for 8 hours. Their family has been notified. Their family does not care.',
    '8 HOURS. {name} has not blinked since lunch. Was there a lunch?',
    '{name}: 8 hours. Your body is 70% energy drink and 30% regret.',
    '8 hours. {name} now speaks fluent Fell. It is mostly screaming.',
    '{name} has been at it for 8 hours. The Shroud is scared of THEM now.',
    '8 hours, {name}. Go outside. The graphics are incredible and the render distance is insane.',
    '{name}: 8 hours. Even the Hollow Halls have closing times, you absolute goblin.',
  ],
  12: [
    '12 HOURS. {name} has transcended. Please send snacks and a priest.',
    '{name} has been online for 12 hours. We are no longer worried about the Shroud. We are worried about {name}.',
    '12 hours. {name} is now part of the save file. Deleting the world would be murder.',
    '{name}: 12 hours. The Flame has seen enough. GO. TO. SLEEP.',
    '12 HOURS?! {name}, the Flame Altar is filing for a break. Even the fire needs rest.',
    '{name} has hit 12 hours. Their soul has left their body and is now farming copper on its own.',
    '12 hours. {name} has fused with the chair. They are a centaur now. Chair-taur.',
    'BREAKING: {name} has been online for 12 hours. Scientists are baffled. Their mum is furious.',
    '12 hours, {name}. You are not playing Enshrouded anymore. Enshrouded is playing you.',
    '{name}: 12 hours. At this point we are legally required to call someone. We will not.',
  ],
  leave: [
    'Fucking finally, {name} left.',
    '{name} overstayed their welcome. By about {time}.',
    '{name} left. What a cunt.',
    '{name} is gone. The server can breathe again.',
    '{name} left after {time}. Nobody is going to miss you, mate.',
    'Thank fuck, {name} logged off. Lock the doors before they come back.',
    '{name} rage-quit. Or got bored. Either way, good riddance.',
    '{name} left without saying goodbye. Typical. Absolute rat.',
    '{name} has left the building. Someone check the chests, stuff is missing.',
    '{time} of {name} and not one useful thing built. Bye, you muppet.',
  ],
};

// The highest milestone reached after this many hours online, 0 for none yet
export function milestoneAt(hoursOnline: number): number {
  let reached = 0;
  for (const h of MilestoneHours) if (hoursOnline >= h) reached = h;
  return reached;
}

// What is left to say per milestone; refilled (shuffled) when it runs out, never starting with the line just used
// A changed set of own jokes starts that milestone's round afresh
const bags = new Map<JokeKind, { lines: string[]; bag: number[] }>();
const lastUsed = new Map<JokeKind, string>();

// Starts every rotation afresh (tests)
export function resetRotation(): void {
  bags.clear();
  lastUsed.clear();
}

// One line for this milestone (or for leaving, after time played), from the built-in ones plus the player's own
export function milestoneLine(hours: JokeKind, name: string, own: string[] = [], random = Math.random, time = 'a while'): string {
  const lines = [...Lines[hours], ...own];
  const kept = bags.get(hours);
  let bag = kept != null && kept.lines.length === lines.length && kept.lines.every((l, i) => l === lines[i]) ? kept.bag : null;
  if (bag == null || bag.length === 0) {
    bag = lines.map((_, i) => i);
    for (let i = bag.length - 1; i > 0; i--) {
      const j = Math.floor(random() * (i + 1)) % (i + 1);
      [bag[i], bag[j]] = [bag[j]!, bag[i]!];
    }
    if (bag.length > 1 && lines[bag[bag.length - 1]!] === lastUsed.get(hours)) [bag[0], bag[bag.length - 1]] = [bag[bag.length - 1]!, bag[0]!];
    bags.set(hours, { lines, bag });
  }
  const line = lines[bag.pop()!]!;
  lastUsed.set(hours, line);
  return line.replaceAll('{name}', name).replaceAll('{time}', time);
}

// The milestone already posted per player and login, kept on disk so a restart of Flamekeeper neither repeats a joke
// nor skips one that came due while it was closed. A login is known by its start time; two looks within a couple of
// minutes of each other count as the same login (the server's start time is found two ways, a little apart).
// A broken or missing file only means nothing is known yet, and nothing unknown is ever posted.
const SameLoginMs = 2 * 60_000;

interface Told { since: number; hours: number }

export class MilestoneMemory {
  private told = new Map<string, Told>();

  constructor(private readonly file: string, private readonly onError: (message: string) => void = () => {}) {
    try {
      const data = JSON.parse(fs.readFileSync(file, 'utf8')) as unknown;
      if (data == null || typeof data !== 'object' || Array.isArray(data)) return;
      for (const [name, t] of Object.entries(data as Record<string, unknown>)) {
        const { since, hours } = (t ?? {}) as Record<string, unknown>;
        if (typeof since === 'number' && Number.isFinite(since) && typeof hours === 'number' && (hours === 0 || MilestoneHours.some((h) => h === hours))) {
          this.told.set(name, { since, hours });
        }
      }
    } catch {
      // no file yet, or not readable: start empty
    }
  }

  // The milestone already posted for this login (0 = none yet); null when this login is not known
  get(name: string, since: Date): number | null {
    const t = this.told.get(name);
    return t != null && Math.abs(t.since - since.getTime()) <= SameLoginMs ? t.hours : null;
  }

  set(name: string, since: Date, hours: number): void {
    const t = this.told.get(name);
    if (t != null && t.since === since.getTime() && t.hours === hours) return;
    this.told.set(name, { since: since.getTime(), hours });
    this.save();
  }

  // Forgets the players who are no longer online
  keepOnly(names: Set<string>): void {
    let changed = false;
    for (const name of [...this.told.keys()]) if (!names.has(name)) changed = this.told.delete(name) || changed;
    if (changed) this.save();
  }

  private save(): void {
    try {
      writeAtomic(this.file, JSON.stringify(Object.fromEntries(this.told), null, 2));
    } catch (e) {
      this.onError(`Could not save the playtime milestones: ${(e as Error).message}`);
    }
  }
}
