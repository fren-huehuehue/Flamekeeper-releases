import { isBotToken } from '../shared/types';
import { DiscordError, embedOf, type Notice } from './discord';

// The Discord bot (Settings > Discord > Bot), so players can ask the server PC something in Discord and react to its
// messages. A webhook can only post, so reading "!settings" or a ✅ needs a bot connected to Discord's Gateway. It answers each command
// (settings, players, mods, power) two ways:
//   !settings     typed in any channel the bot can read (needs Message Content Intent in the Developer Portal)
//   /settings     a slash command, which works without that intent
// The bot stays connected while Flamekeeper runs and reconnects by itself, waiting longer after each failure.

const Api = 'https://discord.com/api/v10';
const Gateway = 'wss://gateway.discord.gg/?v=10&encoding=json';
const GuildMessages = 1 << 9, GuildMessageReactions = 1 << 10, MessageContent = 1 << 15;

export type Command = 'settings' | 'players' | 'mods' | 'power';
export const Commands: { name: Command; description: string }[] = [
  { name: 'settings', description: 'The current settings of the Enshrouded server' },
  { name: 'players', description: 'Who is online on the Enshrouded server' },
  { name: 'mods', description: 'The mods on the Enshrouded server; also asks the owner for them as a zip' },
  { name: 'power', description: 'What each player group may do in game' },
];

// "!players" typed anywhere (the Server tab too): the command, or null
export const commandOf = (text: string): Command | null => Commands.find((c) => text.trim().toLowerCase() === '!' + c.name)?.name ?? null;

export { isBotToken };

// What a bot may attach to a message on a Discord server without boosts
export const MaxDiscordFile = 10 * 1024 * 1024;

function answerOf(response: Response): Promise<unknown> {
  if (response.status === 401) throw new DiscordError('Discord does not accept that bot token. Developer Portal > your application > Bot > Reset Token, and paste the new one.', 401);
  if (response.status === 403) throw new DiscordError('the bot may not post in that channel (it needs View Channel and Send Messages).', 403);
  if (!response.ok) throw new DiscordError(`Discord answered HTTP ${response.status}.`, response.status);
  return response.status === 204 ? Promise.resolve(null) : response.json();
}

async function api(token: string, method: string, route: string, body?: unknown): Promise<unknown> {
  return answerOf(await fetch(Api + route, {
    method,
    headers: { Authorization: `Bot ${token}`, 'Content-Type': 'application/json', 'User-Agent': 'Flamekeeper' },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(15_000),
  }));
}

// A message with a file. fetch sets the multipart Content-Type itself.
async function postFile(token: string, channel: string, payload: unknown, file: { name: string; data: Uint8Array }): Promise<void> {
  const form = new FormData();
  form.append('payload_json', JSON.stringify(payload));
  form.append('files[0]', new Blob([new Uint8Array(file.data)], { type: 'application/zip' }), file.name);
  await answerOf(await fetch(`${Api}/channels/${channel}/messages`, {
    method: 'POST',
    headers: { Authorization: `Bot ${token}`, 'User-Agent': 'Flamekeeper' },
    body: form,
    signal: AbortSignal.timeout(120_000),
  }));
}

// Who typed a command in Discord
export interface Asker {
  id: string;
  name: string;
  channel: string;
}

interface DiscordUser { id: string; username?: string; global_name?: string | null; bot?: boolean }

const askerOf = (user: DiscordUser, nick: string | null | undefined, channel: string): Asker =>
  ({ id: user.id, name: nick ?? user.global_name ?? user.username ?? 'Someone', channel });

// For the Test button: the bot's name when the token works
export async function testBotToken(token: string): Promise<string> {
  if (!isBotToken(token)) throw new Error('That is not a Discord bot token. Developer Portal > your application > Bot > Reset Token > Copy.');
  const me = (await api(token.trim(), 'GET', '/users/@me')) as { username?: string };
  return me.username ?? 'the bot';
}

interface Payload { op: number; d: unknown; s: number | null; t: string | null }

export class DiscordBot {
  private token = '';
  private socket: WebSocket | null = null;
  private beat: NodeJS.Timeout | null = null;
  private retry: NodeJS.Timeout | null = null;
  private seq: number | null = null;
  private acked = true;
  private failures = 0;
  private intents = GuildMessages | GuildMessageReactions | MessageContent;
  private registered = false;
  private userId: string | null = null;
  name: string | null = null;        // the bot's name while it is online
  problem: string | null = null;     // why it is not online, when Discord said so

  // onReaction: someone added (name) or removed (name null) an emoji on a message in a channel the bot reads
  constructor(private readonly answer: (command: Command, asker: Asker) => Notice, private readonly footer: () => string, private readonly log: (line: string) => void,
    private readonly onReaction: (message: string, user: string, name: string | null, emoji: string) => void = () => {}) {}

  // Empty turns the bot off; a new token reconnects
  setToken(token: string): void {
    token = token.trim();
    if (token === this.token) return;
    this.stop();
    this.token = token;
    this.intents = GuildMessages | GuildMessageReactions | MessageContent;
    this.registered = false;
    this.problem = null;
    this.failures = 0;
    if (token.length > 0) this.connect();
  }

  stop(): void {
    if (this.retry != null) clearTimeout(this.retry);
    this.retry = null;
    this.closeSocket();
    this.token = '';
    this.name = null;
  }

  private closeSocket(): void {
    if (this.beat != null) clearInterval(this.beat);
    this.beat = null;
    const socket = this.socket;
    this.socket = null;
    if (socket != null) try { socket.close(1000); } catch { /* already closed */ }
  }

  private connect(): void {
    const token = this.token;
    const socket = new WebSocket(Gateway);
    this.socket = socket;
    this.seq = null;
    socket.onmessage = (e) => {
      if (this.socket !== socket) return;
      try { this.onPayload(token, JSON.parse(String(e.data)) as Payload); } catch (err) { this.log(`Discord bot: ${(err as Error).message}`); }
    };
    socket.onclose = (e) => { if (this.socket === socket) this.onClose(e.code); };
    socket.onerror = () => { /* onclose follows */ };
  }

  private onPayload(token: string, p: Payload): void {
    if (p.s != null) this.seq = p.s;
    switch (p.op) {
      case 10: { // hello: start the heartbeat, then log in
        const every = (p.d as { heartbeat_interval: number }).heartbeat_interval;
        this.acked = true;
        this.beat = setInterval(() => {
          if (!this.acked) { this.reconnect(); return; } // no answer to the last one: the connection is dead
          this.acked = false;
          this.send({ op: 1, d: this.seq });
        }, every);
        this.send({ op: 2, d: { token, intents: this.intents, properties: { os: 'windows', browser: 'Flamekeeper', device: 'Flamekeeper' } } });
        break;
      }
      case 11: this.acked = true; break;
      case 1: this.send({ op: 1, d: this.seq }); break;
      case 7: case 9: this.reconnect(); break; // Discord asks to reconnect, or the session is gone
      case 0: this.onEvent(token, p.t, p.d); break;
    }
  }

  private onEvent(token: string, type: string | null, d: unknown): void {
    if (type === 'READY') {
      const ready = d as { user: { id: string; username: string }; application: { id: string } };
      this.name = ready.user.username;
      this.userId = ready.user.id;
      this.problem = null;
      if (this.failures > 0 || !this.registered) this.log(`Discord bot ${ready.user.username} is online${this.intents & MessageContent ? '' : ' (only / commands: ! commands need Message Content Intent)'}.`);
      this.failures = 0;
      if (!this.registered) {
        this.registered = true;
        void api(token, 'PUT', `/applications/${ready.application.id}/commands`, Commands.map((c) => ({ ...c, type: 1 })))
          .catch((e: Error) => this.log(`Discord bot: could not add the / commands: ${e.message}`));
      }
    } else if (type === 'MESSAGE_CREATE') {
      const m = d as { id: string; channel_id: string; content?: string; author?: DiscordUser; member?: { nick?: string | null } };
      const command = commandOf(m.content ?? '');
      if (command == null || m.author == null || m.author.bot) return;
      void api(token, 'POST', `/channels/${m.channel_id}/messages`, {
        embeds: [embedOf(this.answer(command, askerOf(m.author, m.member?.nick, m.channel_id)), this.footer())], message_reference: { message_id: m.id, fail_if_not_exists: false }, allowed_mentions: { parse: [] },
      }).catch((e: Error) => this.log(`Discord bot could not answer !${command}: ${e.message}`));
    } else if (type === 'MESSAGE_REACTION_ADD' || type === 'MESSAGE_REACTION_REMOVE') {
      const r = d as { message_id: string; user_id: string; emoji?: { name?: string }; member?: { nick?: string | null; user?: { username?: string; global_name?: string | null } } };
      if (r.user_id === this.userId || r.emoji?.name == null) return;
      const name = type === 'MESSAGE_REACTION_ADD' ? r.member?.nick ?? r.member?.user?.global_name ?? r.member?.user?.username ?? 'someone' : null;
      this.onReaction(r.message_id, r.user_id, name, r.emoji.name);
    } else if (type === 'INTERACTION_CREATE') {
      // In a Discord server the user is under member, in a DM directly on the interaction
      const i = d as { id: string; token: string; type: number; channel_id?: string; data?: { name?: string }; user?: DiscordUser; member?: { nick?: string | null; user?: DiscordUser } };
      const command = Commands.find((c) => c.name === i.data?.name);
      const user = i.member?.user ?? i.user;
      if (i.type !== 2 || command == null || user == null) return;
      void api(token, 'POST', `/interactions/${i.id}/${i.token}/callback`, {
        type: 4, data: { embeds: [embedOf(this.answer(command.name, askerOf(user, i.member?.nick, i.channel_id ?? '')), this.footer())], allowed_mentions: { parse: [] } },
      }).catch((e: Error) => this.log(`Discord bot could not answer /${command.name}: ${e.message}`));
    }
  }

  // A DM, with a file if given. A DiscordError with status 403 means the player does not accept DMs from the bot.
  async directMessage(user: string, content: string, file?: { name: string; data: Uint8Array }): Promise<void> {
    const dm = await api(this.token, 'POST', '/users/@me/channels', { recipient_id: user }) as { id: string };
    const payload = { content, allowed_mentions: { parse: [] } };
    if (file != null) await postFile(this.token, dm.id, payload, file);
    else await api(this.token, 'POST', `/channels/${dm.id}/messages`, payload);
  }

  // A message in a channel that pings only this player
  async tellInChannel(channel: string, user: string, content: string): Promise<void> {
    await api(this.token, 'POST', `/channels/${channel}/messages`, { content: `<@${user}> ${content}`, allowed_mentions: { users: [user] } });
  }

  private send(payload: unknown): void {
    if (this.socket?.readyState === WebSocket.OPEN) this.socket.send(JSON.stringify(payload));
  }

  private reconnect(): void {
    this.closeSocket();
    this.schedule(1000);
  }

  private onClose(code: number): void {
    this.closeSocket();
    this.name = null;
    if (code === 4004) {
      this.problem = 'Discord does not accept the bot token.';
      this.log('Discord bot: Discord does not accept the bot token; the bot is off until a new one is saved.');
      return;
    }
    if (code === 4014 && this.intents & MessageContent) {
      // Message Content Intent is off in the Developer Portal: still connect, for the slash command
      this.log('Discord bot: Message Content Intent is off (Developer Portal > Bot), so it answers the / commands but not the ! ones.');
      this.intents = GuildMessageReactions;
      this.schedule(1000);
      return;
    }
    this.failures++;
    this.problem = `The bot lost its connection to Discord (code ${code}); it keeps trying.`;
    if (this.failures === 1) this.log(`Discord bot lost its connection (code ${code}); reconnecting.`);
    this.schedule(Math.min(300_000, 5000 * 2 ** Math.min(6, this.failures - 1)));
  }

  private schedule(ms: number): void {
    if (this.retry != null || this.token.length === 0) return;
    this.retry = setTimeout(() => { this.retry = null; if (this.token.length > 0) this.connect(); }, ms);
  }
}
