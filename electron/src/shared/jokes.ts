// Playtime milestones, leaving, and the players' own jokes for them (Settings > Discord). Own jokes are kept in the
// settings as JSON, {"2": ["..."], "4": [...], "leave": [...]}, and rotate together with the built-in ones. {name} is
// the player; in leave jokes {time} is how long they played.

export const MilestoneHours = [2, 4, 6, 8, 12] as const;
export type Milestone = (typeof MilestoneHours)[number];

// What a joke is for: a playtime milestone, or a player leaving
export type JokeKind = Milestone | 'leave';
export const JokeKinds: readonly JokeKind[] = [...MilestoneHours, 'leave'];

export type OwnJokes = Record<JokeKind, string[]>;

const MaxPerMilestone = 50, MaxLength = 300;

export const emptyJokes = (): OwnJokes => ({ 2: [], 4: [], 6: [], 8: [], 12: [], leave: [] });

// Lenient: anything that is not a list of texts under a known milestone is left out
export function parseJokes(json: string): OwnJokes {
  const out = emptyJokes();
  if (json.trim().length === 0) return out;
  let value: unknown;
  try { value = JSON.parse(json); } catch { return out; }
  if (value == null || typeof value !== 'object') return out;
  for (const k of JokeKinds) {
    const list = (value as Record<string, unknown>)[String(k)];
    if (Array.isArray(list)) out[k] = cleanLines(list.filter((l): l is string => typeof l === 'string'));
  }
  return out;
}

// Trims, drops empty lines and doubles, and refuses what Discord or the rotation cannot take
export function cleanLines(lines: string[]): string[] {
  const out = [...new Set(lines.map((l) => l.trim()).filter((l) => l.length > 0))];
  const long = out.find((l) => l.length > MaxLength);
  if (long != null) throw new Error(`A joke is too long (at most ${MaxLength} characters): "${long.slice(0, 40)}..."`);
  if (out.length > MaxPerMilestone) throw new Error(`At most ${MaxPerMilestone} own jokes of each kind.`);
  return out;
}

export function jokesJson(jokes: OwnJokes): string {
  return JokeKinds.some((k) => jokes[k].length > 0) ? JSON.stringify(jokes) : '';
}
