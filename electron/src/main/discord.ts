// Server events to a Discord channel through a webhook or a bot (Settings > Discord). Enshrouded cannot message its
// players, so this is the place to tell them the server restarts or got new settings. Messages go out one at a time
// in order; a failure is logged once, until a message gets through again, and never stops the action itself.

import type { DiscordChannel } from '../shared/types';

export type Tone = 'ok' | 'info' | 'warn' | 'error';

const Colors: Record<Tone, number> = { ok: 0x3ba55d, info: 0x5865f2, warn: 0xfaa61a, error: 0xed4245 };

export interface Notice {
  title: string;
  lines?: string[];     // shown as a list under the title
  sections?: { title: string; lines: string[] }[]; // each under its own heading (an embed field)
  code?: string[];      // log lines, shown as a code block
  tone: Tone;
}

const MaxLines = 15;

// Discord's embed limits: 25 fields of at most 1024 characters, 6000 characters in all
const MaxFields = 25, MaxFieldText = 1024, MaxEmbedText = 5800;

function fieldsOf(sections: { title: string; lines: string[] }[], used: number): { name: string; value: string }[] {
  const fields: { name: string; value: string }[] = [];
  let total = used, left = sections.reduce((n, s) => n + s.lines.length, 0);
  for (const s of sections) {
    let value = '', part = 0;
    const flush = () => {
      if (value.length === 0) return;
      fields.push({ name: part++ === 0 ? s.title : `${s.title} (more)`, value });
      total += s.title.length + value.length;
      value = '';
    };
    for (const line of s.lines) {
      const add = '• ' + line.slice(0, 300);
      if (value.length + add.length + 1 > MaxFieldText) flush();
      if (fields.length >= MaxFields - 1 || total + value.length + add.length > MaxEmbedText) {
        flush();
        fields.push({ name: '…', value: `and ${left} more change(s)` });
        return fields;
      }
      value += (value ? '\n' : '') + add;
      left--;
    }
    flush();
  }
  return fields;
}

export const isWebhook = (url: string) => /^https:\/\/(?:(?:ptb|canary)\.)?discord(?:app)?\.com\/api\/webhooks\/\d+\/[\w-]+\/?$/.test(url.trim());

export function embedOf(n: Notice, footer: string): Record<string, unknown> {
  let text = '';
  if (n.lines != null && n.lines.length > 0) {
    const shown = n.lines.slice(0, MaxLines).map((l) => '• ' + l);
    if (n.lines.length > MaxLines) shown.push(`… and ${n.lines.length - MaxLines} more`);
    text += shown.join('\n');
  }
  if (n.code != null && n.code.length > 0) text += (text ? '\n' : '') + '```\n' + n.code.slice(-8).join('\n').replace(/```/g, "'''").slice(-1500) + '\n```';
  const description = text.slice(0, 4000);
  const fields = n.sections != null ? fieldsOf(n.sections, n.title.length + description.length + footer.length) : [];
  return {
    title: n.title.slice(0, 250), description: description || undefined, fields: fields.length > 0 ? fields : undefined,
    color: Colors[n.tone], footer: { text: footer.slice(0, 200) }, timestamp: new Date().toISOString(),
  };
}

// Where messages go: a webhook URL, or a bot token with the channel it posts in
export type Target = { kind: 'webhook'; url: string } | { kind: 'bot'; token: string; channel: string };

export const BotApi = 'https://discord.com/api/v10';

// A failed call, with Discord's HTTP status (404: the message or channel is gone)
export class DiscordError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}

export class Discord {
  private queue: Promise<unknown> = Promise.resolve();
  private failing = false;

  constructor(private readonly target: () => Target | null, private readonly footer: () => string, private readonly log: (line: string) => void) {}

  get enabled() { return this.target() != null; }

  // Resolves to the message id (to edit it later), or null when it was not sent
  post(n: Notice): Promise<string | null> {
    const target = this.target();
    if (target == null) return Promise.resolve(null);
    return this.enqueue(async () => idOf(await postTo(target, { embeds: [embedOf(n, this.footer())], allowed_mentions: { parse: [] } })));
  }

  // Replaces an earlier message, for example "stopped" that turned out to be a restart
  edit(id: string, n: Notice): Promise<void> {
    const target = this.target();
    if (target == null) return Promise.resolve();
    return this.enqueue(async () => { await editAt(target, id, { embeds: [embedOf(n, this.footer())] }); }).then(() => {});
  }

  private enqueue<T>(job: () => Promise<T>): Promise<T | null> {
    const run = this.queue.then(job).then((result) => {
      if (this.failing) this.log('Discord messages get through again.');
      this.failing = false;
      return result;
    }, (e: unknown) => {
      if (!this.failing) this.log(`Could not post to Discord: ${(e as Error).message}`);
      this.failing = true;
      return null;
    });
    this.queue = run;
    return run;
  }
}

const idOf = async (response: Response) => ((await response.json()) as { id?: string }).id ?? null;

// The URL of a target's messages: the webhook's own (?wait=true returns the message) or the bot's channel
function messagesOf(target: Target): string {
  return target.kind === 'webhook' ? target.url.trim().replace(/\/$/, '') + '/messages' : `${BotApi}/channels/${target.channel}/messages`;
}

export const postTo = (target: Target, body: unknown) =>
  send(target, target.kind === 'webhook' ? target.url.trim().replace(/\/$/, '') + '?wait=true' : messagesOf(target), 'POST', body);
export const editAt = (target: Target, id: string, body: unknown) => send(target, `${messagesOf(target)}/${id}`, 'PATCH', body);
export const deleteAt = (target: Target, id: string) => send(target, `${messagesOf(target)}/${id}`, 'DELETE');

// Bot only: pin, unpin, and a reaction of the bot itself (so players only have to click it)
export function pinAt(target: Target, id: string, pin: boolean): Promise<Response> {
  if (target.kind !== 'bot') throw new Error('Only a bot can pin messages (Settings > Discord).');
  return send(target, `${BotApi}/channels/${target.channel}/pins/${id}`, pin ? 'PUT' : 'DELETE');
}

export function reactAt(target: Target, id: string, emoji: string): Promise<Response> {
  if (target.kind !== 'bot') throw new Error('Only a bot can add reactions (Settings > Discord).');
  return send(target, `${messagesOf(target)}/${id}/reactions/${encodeURIComponent(emoji)}/@me`, 'PUT');
}

// GET for the bot (channel, roles) or a webhook (its channel)
export async function getFrom<T>(target: Target, url: string): Promise<T> {
  return (await (await send(target, url, 'GET')).json()) as T;
}

// Who a message pings. A webhook cannot look up names, so "@name" does nothing: it takes @here, @everyone, a user ID
// (Discord developer mode: right-click a member > Copy User ID) or a role ID (Server settings > Roles > ... > Copy
// Role ID), also in Discord's own <@id> / <@&id> form. A role is the way to ping a group of players.
export interface Ping {
  content: string;                                                      // the mentions, as Discord wants them
  allowed: { parse: string[]; users: string[]; roles: string[] };      // only these may ping
}

export function parsePing(text: string): Ping {
  const users: string[] = [], roles: string[] = [], parse: string[] = [], tokens: string[] = [], bad: string[] = [];
  for (const raw of text.split(/[\s,;]+/).filter((t) => t.length > 0)) {
    let m: RegExpExecArray | null;
    if (/^@(here|everyone)$/i.test(raw)) {
      tokens.push(raw.toLowerCase());
      if (!parse.includes('everyone')) parse.push('everyone');
    } else if ((m = /^(?:<@!?(\d{15,21})>|(\d{15,21}))$/.exec(raw))) {
      const id = m[1] ?? m[2]!;
      if (!users.includes(id)) { users.push(id); tokens.push(`<@${id}>`); }
    } else if ((m = /^(?:<@&(\d{15,21})>|&(\d{15,21}))$/.exec(raw))) {
      const id = m[1] ?? m[2]!;
      if (!roles.includes(id)) { roles.push(id); tokens.push(`<@&${id}>`); }
    } else bad.push(raw);
  }
  if (bad.length > 0)
    throw new Error(`Discord cannot ping by name (${bad.join(', ')}). Use @here, @everyone, a user ID or a role ID with & in front (for example &123456789012345678). In Discord: Settings > Advanced > Developer Mode, then right-click a member or role > Copy ID.`);
  return { content: tokens.join(' '), allowed: { parse, users, roles } };
}

// One try, and once more after Discord's rate limit says how long to wait
async function send(target: Target, url: string, method: string, body?: unknown): Promise<Response> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json', 'User-Agent': 'Flamekeeper' };
  if (target.kind === 'bot') headers.Authorization = `Bot ${target.token.trim()}`;
  for (let attempt = 0; ; attempt++) {
    const response = await fetch(url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(15_000) });
    if (response.status === 429 && attempt === 0) {
      const wait = Number(((await response.json().catch(() => ({}))) as { retry_after?: number }).retry_after ?? 2);
      await new Promise((r) => setTimeout(r, Math.min(30, Math.max(0.5, wait)) * 1000));
      continue;
    }
    const aboutMessage = url.includes('/messages/') || url.includes('/pins/');
    if (target.kind === 'webhook' && (response.status === 401 || (response.status === 404 && !aboutMessage)))
      throw new DiscordError('the webhook does not exist (any more); make a new one in the Discord channel.', response.status);
    if (response.status === 401) throw new DiscordError('Discord does not accept the bot token. Developer Portal > your application > Bot > Reset Token, and paste the new one.', 401);
    if (response.status === 403) throw new DiscordError(`the bot may not do that in this channel (it needs View Channel, Send Messages, Embed Links, Add Reactions and Read Message History${url.includes('/pins/') ? ', and Pin Messages to pin' : ''}).`, 403);
    if (response.status === 404) throw new DiscordError(aboutMessage ? 'that message is gone from Discord.' : 'Discord does not know that channel (was it deleted?), or the bot is not in its server. Choose the channel again under Settings > Discord.', 404);
    if (!response.ok) throw new DiscordError(`Discord answered HTTP ${response.status}.`, response.status);
    return response;
  }
}

const pingBody = (embed: Record<string, unknown>, ping?: Ping | null) => (ping != null && ping.content.length > 0
  ? { content: ping.content, embeds: [embed], allowed_mentions: ping.allowed }
  : { embeds: [embed], allowed_mentions: { parse: [] } });

// For the Test button: errors go back to the window instead of the log
export async function testWebhook(url: string, footer: string): Promise<void> {
  if (!isWebhook(url)) throw new Error('That is not a Discord webhook URL. In Discord: channel settings > Integrations > Webhooks > New Webhook > Copy Webhook URL.');
  await postTo({ kind: 'webhook', url }, pingBody(embedOf({ title: 'Flamekeeper is connected', lines: ['Server events will be posted in this channel.'], tone: 'info' }, footer)));
}

// What a Discord server's channel list offers to post in: text (type 0) and announcement (5) channels, in Discord's order
export function textChannels(guild: string, channels: { id: string; name?: string; type: number; position?: number }[]): DiscordChannel[] {
  return channels.filter((c) => c.type === 0 || c.type === 5)
    .sort((a, b) => (a.position ?? 0) - (b.position ?? 0))
    .map((c) => ({ id: c.id, name: c.name ?? c.id, guild }));
}

// The channel a webhook posts in, so switching to a bot can keep the same channel
export async function webhookChannel(url: string): Promise<string | null> {
  if (!isWebhook(url)) return null;
  try { return (await getFrom<{ channel_id?: string }>({ kind: 'webhook', url }, url.trim())).channel_id ?? null; } catch { return null; }
}

// A notice right away instead of in the queue, with errors back to the window ("!settings" on the Server tab)
export async function sendNotice(target: Target | null, n: Notice, footer: string): Promise<void> {
  if (target == null) throw new Error('Set up Discord first (menu > Settings > Discord).');
  await postTo(target, pingBody(embedOf(n, footer)));
}

// A message typed on the Server tab, with the pings when set; errors go back to the window. Gives the message's id.
export async function sendMessage(target: Target | null, text: string, ping: Ping | null, footer: string): Promise<string> {
  if (target == null) throw new Error('Set up Discord first (menu > Settings > Discord).');
  const body = text.trim();
  if (body.length === 0) throw new Error('Type a message first.');
  if (body.length > 4000) throw new Error('That message is too long for Discord (at most 4000 characters).');
  const embed = { title: 'Server message', description: body, color: Colors.warn, footer: { text: footer.slice(0, 200) }, timestamp: new Date().toISOString() };
  const id = await idOf(await postTo(target, pingBody(embed, ping)));
  if (id == null) throw new Error('Discord did not say which message it posted.');
  return id;
}
