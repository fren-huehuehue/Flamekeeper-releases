import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { configChanges, configOverview, configPermissions } from '../shared/configChanges';
import { Game } from '../shared/schema';
import { ConfigFileName, createDefaultConfig, getString, parseConfig, queryPort, refusals, toJson, type JsonObject } from '../shared/serverConfig';
import {
  ModChunk, Tweaks, discordModeOf, formatDate, formatSpan, type ActivityChunk, type AppUpdateInfo, type BackupInfo, type ConfigFile, type DiscordChannel, type DiscordRole,
  type DiscordView, type HostStatus, type LogTail, type MessageOptions, type ModImportResult, type ModPackChunk, type ModsInfo, type PcSettings, type PlayerInfo,
  type RestoreResult, type SaveResult, type ScheduledAction, type ServerHost, type ServerState, type StopOutcome,
} from '../shared/types';
import { backupHasConfig, createBackup, listBackups, pruneBackups, restoreBackup } from './backups';
import {
  BotApi, Discord, DiscordError, deleteAt, editAt, embedOf, getFrom, isWebhook, parsePing, pinAt, postTo, reactAt, sendMessage, sendNotice, testWebhook,
  textChannels, webhookChannel, type Notice, type Target,
} from './discord';
import { DiscordBot, MaxDiscordFile, commandOf, isBotToken, testBotToken, type Asker, type Command } from './discordBot';
import { jokesJson, parseJokes, type Milestone } from '../shared/jokes';
import { MilestoneMemory, milestoneAt, milestoneLine } from './milestones';
import {
  ModsDir, addModRequest, buildModPack, emlLogLines, importModZip, installLoader, isEmlLog, latestLoader, listMods, loaderState, modRequests, newestEmlLog,
  removeLoader, removeMod, removeModRequest, refreshTweaks, setModEnabled, shareableMods, setPlayersToo, setTweak, tweakValues, type LoaderRelease,
} from './mods';
import { PlayerTracker } from './players';
import {
  SteamAppId, allServers, ensureSteamAppId, exePath, findServer, isAlive, killServer, memoryMb, sendCtrlC, startServer,
  udpPortInUse, type Launched,
} from './serverProcess';
import { dataDir, effectiveBackupDir, effectiveSteamCmdDir, machineName, type AppSettings } from './settings';
import { downloadSteamCmd, steamCmdIn, updateServer } from './steamcmd';
import { KeepAwake, localIp } from './windows';

// The server on this PC: process tracking, start/stop, SteamCMD, config file, backups and the activity log. It runs
// on its own timer, so automatic backups and crash reports work whether the window or a remote Flamekeeper is
// looking. One action (start, stop, update, backup, restore) runs at a time.

export class BusyError extends Error {}

interface Tracked {
  pid: number;
  startedAt: Date | null;
  launched: Launched | null;      // set when this Flamekeeper started it
  exitCode: number | null;
}

export interface AppUpdates {
  info(): AppUpdateInfo;
  install(): Promise<void>;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const MaxModUpload = 1024 * 1024 * 1024;
const ModPackName = 'enshrouded-mods.zip';

const Yes = '✅', No = '❌';

// A Server Message as Flamekeeper remembers it (in memory): who reacted to a poll, and which way it went out
interface Sent {
  id: string;
  text: string;
  at: Date;
  pinned: boolean;
  via: string;                              // targetKey of the way it was sent; only that way can delete it
  poll: { yes: Map<string, string>; no: Map<string, string> } | null;
}

const targetKey = (t: Target | null) => (t == null ? '' : t.kind === 'webhook' ? 'webhook ' + t.url.trim() : `bot ${t.channel}`);

// Warnings before a planned restart or stop, in minutes before it
const WarnAt = [30, 15, 5, 1];

export class LocalHost implements ServerHost {
  private readonly pc: PcSettings;
  private proc: Tracked | null = null;
  private starting = false;           // the launched exe may hand over to another process; not a crash yet
  private stopping = false;           // an exit during a stop is expected, not a crash
  private action: string | null = null;
  private update: AbortController | null = null;
  private lastAutoBackup = Date.now();
  private lastScan = 0;
  private refreshing: Promise<void> | null = null;
  private memory: { pid: number; mb: number; at: number } | null = null;
  private readonly timer: NodeJS.Timeout;
  private ticking = false;
  private readonly players = new PlayerTracker();
  private readonly keepAwake = new KeepAwake();
  private readonly activityLines: { seq: number; line: string }[] = [];
  private seq = 0;
  private modsChangedAt = 0;
  private lastModsBackup = 0;
  private latestEml: { at: number; release: LoaderRelease | null; error: string | null } | null = null;
  private readonly uploads = new Map<string, { file: string; size: number }>();
  private modPack: Buffer | null = null;                     // the zip of all mods while it is being fetched
  private readonly discord: Discord;
  private readonly bot: DiscordBot;
  private lastStop: { message: Promise<string | null>; at: number; ran: string } | null = null; // a start soon after is a restart
  private announced: Map<string, PlayerInfo> | null = null;  // players Discord knows are online; null = not seen yet
  private backAt: Date | null = null;                        // when a stopped server should be back (said at Stop)
  private scheduled: (ScheduledAction & { warned: Set<number> }) | null = null;
  private readonly sent: Sent[] = [];                        // the last Server Messages, newest first
  private statusShown = '';                                  // what the status message shows now, to edit only on change
  private statusBusy = false;
  private readonly milestones: MilestoneMemory;              // per player online: the playtime milestone already posted

  constructor(private readonly appSettings: AppSettings, private readonly version: string, private readonly updates: AppUpdates) {
    this.pc = appSettings.current;
    this.discord = new Discord(() => this.target(), () => this.footer(), (l) => this.log(l));
    this.bot = new DiscordBot((c, asker) => this.commandNotice(c, asker), () => this.footer(), (l) => this.log(l), (m, u, name, emoji) => this.onReaction(m, u, name, emoji));
    this.bot.setToken(this.botMode ? this.pc.discordBot : '');
    void this.findBotChannel();
    this.milestones = new MilestoneMemory(path.join(dataDir(), 'milestones.json'), (l) => this.log(l));
    this.log(`Flamekeeper ${version} started on ${machineName()}.`);
    this.timer = setInterval(() => void this.tick(), 2000);
  }

  dispose(): void {
    clearInterval(this.timer);
    this.bot.stop();
    this.keepAwake.dispose();
    this.proc?.launched?.stop();
  }

  private get serverDir() { return this.pc.serverDir; }
  private get backupDir() { return effectiveBackupDir(this.pc); }
  private get steamCmdDir() { return effectiveSteamCmdDir(this.pc); }
  private get hasServerDir() { return this.serverDir.length > 0 && isDir(this.serverDir); }
  private get isInstalled() { return this.hasServerDir && fs.existsSync(exePath(this.serverDir)); }
  get isRunning() { return this.proc != null && isAlive(this.proc.pid); }

  private configOnDisk(): JsonObject | null {
    if (!this.hasServerDir) return null;
    try { return parseConfig(fs.readFileSync(path.join(this.serverDir, ConfigFileName), 'utf8')); } catch { return null; }
  }

  private resolveDir(dir: string) { return path.resolve(this.serverDir, dir); }
  private saveDirOf(config: JsonObject | null) { return this.resolveDir(config != null ? getString(config, 'saveDirectory') ?? './savegame' : './savegame'); }
  private logDirOf(config: JsonObject | null) { return this.resolveDir(config != null ? getString(config, 'logDirectory') ?? './logs' : './logs'); }
  private get saveDir() { return this.saveDirOf(this.configOnDisk()); }

  // ================= Activity log =================

  log(line: string): void {
    const stamped = formatDate(new Date(), 'seconds') + '  ' + line;
    this.activityLines.push({ seq: ++this.seq, line: stamped });
    if (this.activityLines.length > 3000) this.activityLines.splice(0, 1000);
    fs.appendFile(this.activityFile, stamped + '\n', 'utf8', () => { /* the window still has it */ });
  }

  // Activity also goes to activity.log in the data folder, to read back after the window is closed
  private readonly activityFile = (() => {
    const file = path.join(dataDir(), 'activity.log');
    try { if (fs.statSync(file).size > 2_000_000) fs.renameSync(file, file + '.old'); } catch { /* none yet */ }
    return file;
  })();

  async activity(after: number): Promise<ActivityChunk> {
    return { last: this.seq, lines: this.activityLines.filter((a) => a.seq > after).map((a) => a.line) };
  }

  // ================= Discord =================

  private notify(n: Notice): Promise<string | null> {
    return this.discord.post(n);
  }

  private get botMode() { return discordModeOf(this.pc) === 'bot'; }

  // Where messages go now: the bot when that is chosen (and has a channel), otherwise the webhook
  private target(): Target | null {
    if (this.botMode) return this.pc.discordBot.length > 0 && this.pc.discordChannel.length > 0 ? { kind: 'bot', token: this.pc.discordBot, channel: this.pc.discordChannel } : null;
    return isWebhook(this.pc.discordWebhook) ? { kind: 'webhook', url: this.pc.discordWebhook } : null;
  }

  private botTarget(): Target & { kind: 'bot' } {
    const t = this.target();
    if (t?.kind !== 'bot') throw new Error('This needs the Discord bot: menu > Settings > Discord > Bot.');
    return t;
  }

  // A bot without a channel (switched from a webhook, or set before 0.9.0) posts where the webhook did
  private async findBotChannel(): Promise<void> {
    if (!this.botMode || this.pc.discordChannel.length > 0 || this.pc.discordWebhook.length === 0) return;
    const channel = await webhookChannel(this.pc.discordWebhook);
    if (channel == null || this.pc.discordChannel.length > 0) return;
    this.pc.discordChannel = channel;
    this.appSettings.save();
    this.log('Discord bot posts in the webhook\'s channel.');
  }

  private discordView(): DiscordView {
    const mode = discordModeOf(this.pc);
    const target = this.target();
    const problem = mode === 'webhook' ? null
      : this.pc.discordBot.length === 0 ? 'No bot token yet.'
      : this.pc.discordChannel.length === 0 ? 'No channel yet.'
      : this.bot.problem;
    const key = targetKey(target);
    return {
      mode, ready: target != null, botName: mode === 'bot' ? this.bot.name : null, problem,
      scheduled: this.scheduled != null ? { kind: this.scheduled.kind, at: this.scheduled.at, backMinutes: this.scheduled.backMinutes } : null,
      backAt: this.backAt?.toISOString() ?? null,
      recent: this.sent.map((m) => ({
        id: m.id, text: m.text, at: m.at.toISOString(), pinned: m.pinned, manageable: m.via === key,
        poll: m.poll != null ? { yes: [...m.poll.yes.values()], no: [...m.poll.no.values()] } : null,
      })),
    };
  }

  // ✅ or ❌ on a poll: a player counts on one side only (a later click moves them)
  private onReaction(message: string, user: string, name: string | null, emoji: string): void {
    const poll = this.sent.find((m) => m.id === message)?.poll;
    if (poll == null || (emoji !== Yes && emoji !== No)) return;
    const [side, other] = emoji === Yes ? [poll.yes, poll.no] : [poll.no, poll.yes];
    if (name == null) side.delete(user);
    else { side.set(user, name); other.delete(user); }
  }

  // "My server · GAME-PC": which server and PC a message is about, when one channel gets several
  private footer(): string {
    const name = (() => { const c = this.configOnDisk(); return c != null ? getString(c, 'name') : null; })();
    return name != null && name.trim().length > 0 ? `${name} · ${machineName()}` : machineName();
  }

  async testDiscord(webhook: string): Promise<void> {
    await testWebhook(webhook, this.footer());
  }

  async discordMessage(text: string, options?: MessageOptions): Promise<void> {
    const target = this.target();
    const command = commandOf(text);
    if (command != null) {
      await sendNotice(target, this.commandNotice(command), this.footer());
      this.log(`Answer to !${command} posted in Discord.`);
      return;
    }
    const poll = options?.poll === true, pin = options?.pin === true;
    if ((poll || pin) && target?.kind !== 'bot') throw new Error('Polls and pinning need the Discord bot (menu > Settings > Discord).');
    const ping = this.pc.discordPing.length > 0;
    const id = await sendMessage(target, text, ping ? parsePing(this.pc.discordPing) : null, this.footer());
    const m: Sent = { id, text: text.trim(), at: new Date(), pinned: false, via: targetKey(target), poll: poll ? { yes: new Map(), no: new Map() } : null };
    this.sent.unshift(m);
    this.sent.splice(8);
    const what = [ping ? `pinged ${this.pc.discordPing}` : '', poll ? 'poll' : '', pin ? 'pinned' : ''].filter((w) => w).join(', ');
    this.log(`Server message sent to Discord${what ? ` (${what})` : ''}: ${text.trim().replace(/\s+/g, ' ').slice(0, 200)}`);
    // The message is out; a reaction or pin that fails is told, but does not take it back
    const extras: string[] = [];
    if (poll) for (const emoji of [Yes, No]) await reactAt(target!, id, emoji).catch((e: Error) => extras.push(`poll: ${e.message}`));
    if (pin) await pinAt(target!, id, true).then(() => { m.pinned = true; }, (e: Error) => extras.push(`pin: ${e.message}`));
    if (extras.length > 0) throw new Error(`Posted, but not everything worked. ${extras.join(' ')}`);
  }

  async testDiscordBot(token: string): Promise<string> {
    return testBotToken(token);
  }

  // Empty channel: the one the webhook posts in. Posts a test message, so a missing permission shows now.
  async testDiscordChannel(token: string, channel: string): Promise<{ bot: string; channel: string; where: string }> {
    const bot = await testBotToken(token);
    let id = channel.trim().replace(/^<#(\d+)>$/, '$1');
    if (id.length === 0) {
      id = (await webhookChannel(this.pc.discordWebhook)) ?? '';
      if (id.length === 0) throw new Error('Paste the channel ID: in Discord, Settings > Advanced > Developer Mode on, then right-click the channel > Copy Channel ID.');
    }
    if (!/^\d{15,21}$/.test(id)) throw new Error('That is not a channel ID (a number of 17 to 20 digits). Right-click the channel > Copy Channel ID.');
    const target: Target = { kind: 'bot', token: token.trim(), channel: id };
    const info = await getFrom<{ name?: string; guild_id?: string }>(target, `${BotApi}/channels/${id}`);
    const guild = info.guild_id != null ? await getFrom<{ name?: string }>(target, `${BotApi}/guilds/${info.guild_id}`).catch(() => null) : null;
    await postTo(target, { embeds: [embedOf({ title: `${bot} is connected`, lines: ['Server events will be posted in this channel by the bot.'], tone: 'info' }, this.footer())], allowed_mentions: { parse: [] } });
    return { bot, channel: id, where: `#${info.name ?? id}${guild?.name != null ? ` in ${guild.name}` : ''}` };
  }

  async discordChannels(token: string): Promise<DiscordChannel[]> {
    const target: Target = { kind: 'bot', token: token.trim(), channel: '' };
    const guilds = await getFrom<{ id: string; name?: string }[]>(target, `${BotApi}/users/@me/guilds`);
    const lists = await Promise.all(guilds.slice(0, 10).map(async (g) =>
      textChannels(g.name ?? g.id, await getFrom<{ id: string; name?: string; type: number; position?: number }[]>(target, `${BotApi}/guilds/${g.id}/channels`))));
    return lists.flat();
  }

  async discordRoles(): Promise<DiscordRole[]> {
    const target = this.botTarget();
    const channel = await getFrom<{ guild_id?: string }>(target, `${BotApi}/channels/${target.channel}`);
    if (channel.guild_id == null) return [];
    const roles = await getFrom<{ id: string; name: string; position: number; managed?: boolean }[]>(target, `${BotApi}/guilds/${channel.guild_id}/roles`);
    // @everyone has the server's own ID and the ping chips have it already; bot roles cannot be pinged usefully
    return roles.filter((r) => r.id !== channel.guild_id && !r.managed).sort((a, b) => b.position - a.position).map((r) => ({ id: r.id, name: r.name }));
  }

  async deleteDiscordMessage(id: string): Promise<void> {
    const m = this.sent.find((x) => x.id === id);
    if (m == null) throw new Error('Flamekeeper no longer knows that message.');
    if (m.via !== targetKey(this.target())) throw new Error('That message was sent the other way (webhook or bot); only that way can delete it. Delete it in Discord instead.');
    await deleteAt(this.target()!, id).catch((e: unknown) => { if (!(e instanceof DiscordError && e.status === 404)) throw e; });
    this.sent.splice(this.sent.indexOf(m), 1);
    this.log(`Server message deleted from Discord: ${m.text.replace(/\s+/g, ' ').slice(0, 80)}`);
  }

  async pinDiscordMessage(id: string, pin: boolean): Promise<void> {
    const m = this.sent.find((x) => x.id === id);
    if (m == null) throw new Error('Flamekeeper no longer knows that message.');
    await pinAt(this.botTarget(), id, pin);
    m.pinned = pin;
  }

  // ---- The status message: one pinned message (bot only) that always shows how the server is doing

  private statusNotice(): Notice {
    const running = this.isRunning;
    const time = (d: Date | string) => formatDate(d, 'time');
    const planned = this.scheduled != null ? [`${this.scheduled.kind === 'restart' ? 'Restart' : 'Stop'} planned at ${time(this.scheduled.at)}`] : [];
    if (this.update != null) return { title: '🟡 Updating', lines: ['The server is being updated; it starts again afterwards.', ...planned], tone: 'warn' };
    if (this.starting) return { title: '🟡 Starting', lines: ['It takes a moment before it shows up in the server list.'], tone: 'warn' };
    if (this.stopping) return { title: '🟡 Stopping', tone: 'warn' };
    if (running) {
      const config = this.configOnDisk();
      const players = this.players.players(this.newestServerLog(config), this.proc?.startedAt ?? null);
      const slots = config != null && typeof config.slotCount === 'number' ? config.slotCount : 16;
      const since = this.proc?.startedAt != null ? `Up since ${time(this.proc.startedAt)}` : 'Up';
      const who = players.map((p) => (p.since != null ? `${p.name} (since ${time(p.since)})` : p.name));
      return { title: `🟢 Online · ${players.length}/${slots} players`, lines: [since, ...planned, ...who], tone: 'ok' };
    }
    const back = this.backAt != null ? [this.backAt.getTime() > Date.now() ? `Back around ${time(this.backAt)} (estimate)` : `Should have been back at ${time(this.backAt)}`] : [];
    return { title: '🔴 Offline', lines: back.length > 0 ? back : ['No time given for when it is back.'], tone: 'error' };
  }

  // Edits the message only when what it shows changed; a deleted message is posted (and pinned) again
  private async updateStatusMessage(): Promise<void> {
    const target = this.target();
    if (target?.kind !== 'bot' || !this.pc.discordStatus || this.statusBusy) return;
    const n = this.statusNotice();
    const shown = JSON.stringify(n);
    if (shown === this.statusShown) return;
    this.statusBusy = true;
    try {
      const body = { embeds: [{ ...embedOf(n, this.footer()), timestamp: undefined, footer: { text: `${this.footer()} · updated ${formatDate(new Date(), 'time')}`.slice(0, 200) } }], allowed_mentions: { parse: [] } };
      const id = this.pc.discordStatusMessage;
      if (id.length > 0) {
        try {
          await editAt(target, id, body);
          this.statusShown = shown;
          return;
        } catch (e) {
          if (!(e instanceof DiscordError && e.status === 404)) throw e;
        }
      }
      const response = await postTo(target, body);
      const newId = ((await response.json()) as { id?: string }).id ?? '';
      this.pc.discordStatusMessage = newId;
      this.appSettings.save();
      this.statusShown = shown;
      this.log('Status message posted in Discord.');
      await pinAt(target, newId, true).catch((e: Error) => this.log(`Could not pin the status message: ${e.message}`));
    } catch (e) {
      if (this.statusShown !== 'failed') this.log(`Could not update the status message in Discord: ${(e as Error).message}`);
      this.statusShown = 'failed';
    } finally {
      this.statusBusy = false;
    }
  }

  // The bot goes (switched to the webhook, or the status turned off): the message says it is no longer kept up to date
  private async retireStatusMessage(target: Target | null): Promise<void> {
    const id = this.pc.discordStatusMessage;
    this.pc.discordStatusMessage = '';
    this.statusShown = '';
    if (target?.kind !== 'bot' || id.length === 0) return;
    const n: Notice = { title: '⚪ Status not kept up to date any more', lines: ['Flamekeeper no longer updates this message.'], tone: 'info' };
    await editAt(target, id, { embeds: [embedOf(n, this.footer())] }).catch(() => {});
    await pinAt(target, id, false).catch(() => {});
  }

  // ---- Planned restart or stop, with warnings in Discord

  async scheduleServer(kind: 'restart' | 'stop', minutes: number, backMinutes: number | null): Promise<void> {
    if (!Number.isFinite(minutes) || minutes < 1 || minutes > 24 * 60) throw new Error('Plan it 1 to 1440 minutes ahead.');
    if (backMinutes != null && (!Number.isFinite(backMinutes) || backMinutes < 1 || backMinutes > 7 * 24 * 60)) throw new Error('Back in 1 minute to 7 days.');
    if (!this.isRunning) throw new Error('The server is not running.');
    const at = new Date(Date.now() + Math.round(minutes) * 60_000);
    // Warnings that fall before now are skipped; the first message says how long it is
    this.scheduled = { kind, at: at.toISOString(), backMinutes: backMinutes != null ? Math.round(backMinutes) : null, warned: new Set(WarnAt.filter((w) => w >= minutes)) };
    this.log(`${kind === 'restart' ? 'Restart' : 'Stop'} planned at ${formatDate(at, 'time')}.`);
    void this.notify(this.plannedNotice(Math.round(minutes)));
  }

  async cancelSchedule(): Promise<void> {
    const s = this.scheduled;
    if (s == null) return;
    this.scheduled = null;
    this.log(`Planned ${s.kind} cancelled.`);
    void this.notify({ title: `Planned ${s.kind} cancelled`, lines: ['The server keeps running.'], tone: 'ok' });
  }

  private plannedNotice(minutes: number): Notice {
    const s = this.scheduled!;
    const what = s.kind === 'restart' ? 'restarts' : 'stops';
    const back = s.kind === 'stop' && s.backMinutes != null ? [`Back in about ${formatSpan(s.backMinutes * 60_000)} after that.`] : s.kind === 'restart' ? ['It is back after about a minute.'] : [];
    return { title: `Server ${what} in ${minutes} minute${minutes === 1 ? '' : 's'}`, lines: [`At ${formatDate(s.at, 'time')}. Find a safe spot; the world saves first.`, ...back], tone: 'warn' };
  }

  // From the timer: the warnings, and the action itself when it is time (later when Flamekeeper is busy)
  private async runSchedule(): Promise<void> {
    const s = this.scheduled;
    if (s == null) return;
    if (!this.isRunning && !this.starting) {
      this.scheduled = null;
      this.log(`Planned ${s.kind} dropped: the server is no longer running.`);
      return;
    }
    const left = (Date.parse(s.at) - Date.now()) / 60_000;
    for (const w of WarnAt) {
      if (left <= w && left > 0 && !s.warned.has(w)) {
        s.warned.add(w);
        void this.notify(this.plannedNotice(w));
        break;
      }
    }
    if (left > 0 || this.action != null) return;
    this.scheduled = null;
    const release = this.begin(`planned ${s.kind}`);
    try {
      this.log(`Planned ${s.kind} now.`);
      const outcome = await this.stopCore(false, this.pc.backupOnStop, s.kind === 'stop' ? s.backMinutes : null);
      if (outcome === 'notResponding') this.log(`Planned ${s.kind} stopped: the server does not respond. Stop it from the window.`);
      else if (s.kind === 'restart') await this.startCore();
    } catch (e) {
      this.log(`Planned ${s.kind} failed: ${(e as Error).message}`);
    } finally {
      release();
    }
  }

  // The answers to !settings, !players, !mods and !power (shared/configChanges.ts for the settings and groups)
  // asker: who typed it in Discord; none when the owner typed it on the Server tab
  private commandNotice(command: Command, asker?: Asker): Notice {
    if (command === 'mods') {
      const mods = this.hasServerDir ? listMods(this.serverDir).filter((m) => m.enabled) : [];
      const lines = mods.map((m) => `${m.name}${m.version != null ? ' ' + m.version : ''}${m.playersToo ? ' (players need it too)' : ''}`);
      const request = asker != null && this.hasServerDir && shareableMods(this.serverDir).length > 0 ? this.askForMods(asker) : null;
      return { title: 'Mods', lines: [...(lines.length > 0 ? lines : ['None: the server runs without mods.']), ...(request != null ? [request] : [])], tone: 'info' };
    }
    const config = this.configOnDisk();
    if (config == null) return { title: 'Server', lines: ['Flamekeeper cannot read enshrouded_server.json right now.'], tone: 'warn' };
    if (command === 'power') {
      const sections = configPermissions(config);
      return { title: 'What each group may do', lines: [sections.length > 0 ? 'Your group comes from the password you joined with.' : 'No groups set.'], sections, tone: 'info' };
    }
    const startedAt = this.isRunning ? this.proc?.startedAt ?? null : null;
    const players = this.currentPlayers(config, startedAt);
    const slots = typeof config.slotCount === 'number' ? config.slotCount : 16;
    const online = `${players.length}/${slots} players online`;
    if (command === 'settings')
      return { title: 'Server settings', lines: [startedAt == null ? 'The server is off.' : online + (players.length > 0 ? ': ' + players.map((p) => p.name).join(', ') : '')], sections: configOverview(config), tone: 'info' };
    if (startedAt == null) return { title: 'The server is off', tone: 'info' };
    const now = Date.now();
    const lines = players.map((p) => (p.since != null ? `${p.name}: online ${formatSpan(now - Date.parse(p.since))}` : p.name));
    return { title: online, lines: lines.length > 0 ? lines : ['Nobody is playing right now.'], tone: 'info' };
  }

  // /mods also asks the owner for the mods as a zip; the line tells the player where that stands
  private askForMods(asker: Asker): string | null {
    try {
      const result = addModRequest(this.serverDir, { user: asker.id, name: asker.name, at: new Date().toISOString(), channel: asker.channel });
      if (result === 'added') this.log(`${asker.name} asks for the mods in Discord: approve or deny it on the Mods tab.`);
      return result === 'added' ? 'Asked the server owner for the mods you need as a zip. Once approved, the bot sends it to you by DM.'
        : result === 'waiting' ? 'Your request for the mods as a zip is still waiting for the server owner.'
        : 'Too many requests for the mods are waiting; try again later.';
    } catch (e) {
      this.log(`Could not save the request for the mods from ${asker.name}: ${(e as Error).message}`);
      return null;
    }
  }

  private get watchesPlayers() {
    return this.discord.enabled && (this.pc.discordPlayers || this.pc.discordMilestones || this.pc.discordLeaveJokes) && this.isRunning;
  }

  // Joins and leaves since the last look, and playtime milestones. The first look after Flamekeeper or the server
  // started only takes note of who is in, so they are not announced again. Milestones are remembered on disk per
  // login: one that came due while Flamekeeper was closed is posted once at the next look, one already posted never
  // again. A login Flamekeeper has never seen (a fresh install, a lost file) only takes note, so a joke is never
  // posted twice.
  private announcePlayers(now: PlayerInfo[]): void {
    if (!this.watchesPlayers) {
      this.announced = null;
      return;
    }
    const current = new Map(now.map((p) => [p.name, p]));
    const before = this.announced;
    this.announced = current;
    this.milestones.keepOnly(new Set(current.keys()));
    if (before != null) {
      for (const [name, p] of before) {
        if (current.has(name)) continue;
        const span = p.since != null ? formatSpan(Date.now() - new Date(p.since).getTime()) : null;
        if (this.pc.discordLeaveJokes) {
          const title = milestoneLine('leave', name, parseJokes(this.pc.discordJokes).leave, Math.random, span ?? 'a while');
          void this.notify({ title, lines: [...(span != null ? [`Played ${span}`] : []), `${current.size} online`], tone: 'info' });
        } else if (this.pc.discordPlayers) {
          void this.notify({ title: `${name} left${span != null ? ` after ${span}` : ''}`, lines: [`${current.size} online`], tone: 'info' });
        }
      }
      if (this.pc.discordPlayers) for (const name of current.keys()) {
        if (!before.has(name)) void this.notify({ title: `${name} joined`, lines: [`${current.size} online`], tone: 'ok' });
      }
    }
    for (const p of now) {
      const since = p.since != null ? new Date(p.since) : null;
      if (since == null || Number.isNaN(since.getTime())) continue;
      const reached = milestoneAt((Date.now() - since.getTime()) / 3600_000);
      const told = this.milestones.get(p.name, since);
      if (told != null && reached <= told) continue;
      this.milestones.set(p.name, since, reached);
      if (told != null && this.pc.discordMilestones) {
        const hours = reached as Milestone;
        void this.notify({ title: milestoneLine(hours, p.name, parseJokes(this.pc.discordJokes)[hours]), tone: 'warn' });
      }
    }
  }

  private currentPlayers(config: JsonObject | null, startedAt: Date | null): PlayerInfo[] {
    const players = this.players.players(startedAt != null ? this.newestServerLog(config) : null, startedAt);
    this.announcePlayers(players);
    return players;
  }

  // ================= Actions =================

  private begin(name: string): () => void {
    if (this.action != null) throw new BusyError(`Flamekeeper is busy (${this.action}). Try again when it is done.`);
    this.action = name;
    return () => { this.action = null; };
  }

  // ================= Status =================

  private async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      await this.refreshProcess();
      this.updateKeepAwake();
      if (this.watchesPlayers) this.currentPlayers(this.configOnDisk(), this.proc?.startedAt ?? null);
      await this.runSchedule();
      void this.updateStatusMessage();
      await this.autoBackup();
    } catch (e) {
      this.log(`Background check failed: ${(e as Error).message}`);
    } finally {
      this.ticking = false;
    }
  }

  // Notices a server that quit (crash report) or one that runs without this Flamekeeper having started it. force:
  // look for a running server now instead of at most every 5 seconds.
  private refreshProcess(force = false): Promise<void> {
    if (this.refreshing == null) {
      this.refreshing = this.refreshCore(force).finally(() => { this.refreshing = null; });
    }
    return this.refreshing;
  }

  private async refreshCore(force: boolean): Promise<void> {
    const p = this.proc;
    if (p != null && !this.starting && !this.stopping && !isAlive(p.pid)) {
      this.proc = null;
      await this.reportUnexpectedExit(p);
    }
    if (this.proc == null && !this.stopping && !this.starting && this.hasServerDir && (force || Date.now() - this.lastScan > 5000)) {
      this.lastScan = Date.now();
      const found = await findServer(this.serverDir);
      if (found != null && this.proc == null && !this.starting) this.proc = { pid: found.pid, startedAt: found.startedAt, launched: null, exitCode: null };
    }
  }

  // While the server runs (or starts, stops or updates) Windows may not sleep or hibernate on idle
  private updateKeepAwake(): void {
    const wanted = this.pc.keepAwake && (this.isRunning || this.action != null);
    if (this.keepAwake.set(wanted, (reason) => this.log(`Could not keep this PC awake: ${reason}`)))
      this.log(wanted ? 'Keeping this PC awake while the server runs (the display may still turn off).' : 'This PC may sleep again.');
  }

  async status(): Promise<HostStatus> {
    await this.refreshProcess();
    const config = this.configOnDisk();
    const configPath = path.join(this.serverDir, ConfigFileName);
    const configExists = this.hasServerDir && fs.existsSync(configPath);
    const running = this.isRunning;
    const state: ServerState = this.update != null ? 'updating'
      : this.starting ? 'starting'
      : this.stopping ? 'stopping'
      : running ? 'running'
      : !this.isInstalled ? 'notInstalled'
      : 'stopped';
    const p = this.proc;
    let memory = 0;
    if (running && p != null) {
      if (this.memory?.pid !== p.pid || Date.now() - this.memory.at > 5000) {
        const mb = await memoryMb(p.pid).catch(() => null);
        this.memory = { pid: p.pid, mb: mb ?? 0, at: Date.now() };
      }
      memory = this.memory.mb;
    }
    const { build, text } = this.buildInfo();
    const startedAt = running ? p?.startedAt ?? null : null;
    return {
      machine: machineName(),
      version: this.version,
      state,
      running,
      busy: this.action != null,
      serverDir: this.serverDir,
      hasServerDir: this.hasServerDir,
      isInstalled: this.isInstalled,
      pid: running ? p?.pid ?? null : null,
      startedAt: startedAt?.toISOString() ?? null,
      memoryMb: memory,
      buildText: build,
      installText: text,
      localIp: localIp(),
      queryPort: config != null ? queryPort(config) : 15637,
      configExists,
      configStamp: configExists ? fs.statSync(configPath).mtimeMs : 0,
      saveDir: this.saveDirOf(config),
      backupDir: this.backupDir,
      steamCmdDir: this.steamCmdDir,
      discord: this.discordView(),
      modRequests: this.hasServerDir ? modRequests(this.serverDir) : [],
      players: this.currentPlayers(config, startedAt),
      appUpdate: this.updates.info(),
    };
  }

  private buildInfo(): { build: string; text: string } {
    let build: string, text: string;
    const manifest = path.join(this.serverDir, 'steamapps', `appmanifest_${SteamAppId}.acf`);
    if (this.hasServerDir && fs.existsSync(manifest)) {
      const acf = fs.readFileSync(manifest, 'utf8');
      const id = /"buildid"\s+"(\d+)"/.exec(acf)?.[1] ?? '';
      const updated = /"LastUpdated"\s+"(\d+)"/.exec(acf)?.[1];
      build = id.length > 0 ? `Build ${id}` : 'Installed';
      text = `Last updated: ${updated != null ? formatDate(new Date(Number(updated) * 1000), 'dayTime') : 'unknown'}`;
    } else {
      build = this.isInstalled ? 'Installed' : 'Not installed';
      text = this.isInstalled ? 'Build number unknown (not installed via SteamCMD, or never updated).' : `Installs Steam app ${SteamAppId} (Enshrouded Dedicated Server).`;
    }
    const steamCmd = steamCmdIn(this.steamCmdDir);
    text += fs.existsSync(steamCmd) ? `\nSteamCMD: ${steamCmd}` : `\nSteamCMD will be downloaded to ${this.steamCmdDir}`;
    return { build, text };
  }

  // ================= Config =================

  async config(): Promise<ConfigFile> {
    if (!this.hasServerDir) return { json: null, stamp: 0, error: null };
    const file = path.join(this.serverDir, ConfigFileName);
    if (!fs.existsSync(file)) return { json: null, stamp: 0, error: null };
    try {
      const stamp = fs.statSync(file).mtimeMs;
      const text = fs.readFileSync(file, 'utf8');
      parseConfig(text); // only to report a broken file here instead of in the editor
      return { json: text, stamp, error: null };
    } catch (e) {
      return { json: null, stamp: 0, error: `Could not read enshrouded_server.json: ${(e as Error).message}` };
    }
  }

  // Refuses with conflict when the file changed after the caller read it (another PC, or the server rewrote it)
  async saveConfig(json: string, stamp: number, force: boolean): Promise<SaveResult> {
    if (!this.hasServerDir) throw new Error('No server folder chosen.');
    const parsed = parseConfig(json);
    const file = path.join(this.serverDir, ConfigFileName);
    const current = fs.existsSync(file) ? fs.statSync(file).mtimeMs : 0;
    if (!force && current !== stamp) return { conflict: true, stamp: current };
    const before = this.configOnDisk();
    writeConfig(file, parsed);
    this.log(`enshrouded_server.json saved (previous version: ${ConfigFileName}.bak).`);
    const sections = configChanges(before ?? {}, parsed);
    if (sections.length > 0) {
      const count = sections.reduce((n, s) => n + s.lines.length, 0);
      const lines = [`${count} change${count === 1 ? '' : 's'}` + (this.isRunning ? '; they apply when the server restarts.' : '.')];
      const preset = parsed.gameSettingsPreset;
      if (sections.some((s) => Game.some((g) => g.title === s.title)) && typeof preset === 'string' && preset !== 'Custom')
        lines.push(`The gameplay preset is ${preset}, so the server ignores these gameplay values until it is Custom.`);
      void this.notify({ title: 'Server settings changed', lines, sections, tone: 'info' });
    }
    return { conflict: false, stamp: fs.statSync(file).mtimeMs };
  }

  async createConfig(): Promise<void> {
    if (!this.hasServerDir) throw new Error('No server folder chosen.');
    const file = path.join(this.serverDir, ConfigFileName);
    if (fs.existsSync(file)) throw new Error('enshrouded_server.json already exists.');
    writeConfig(file, createDefaultConfig());
    this.log('Created a default enshrouded_server.json with a new password per group.');
    void this.notify({ title: 'Default server settings created', lines: ['New passwords for every group.'], tone: 'info' });
  }

  // ================= Start / stop =================

  async startServer(): Promise<void> {
    const release = this.begin('starting');
    try { await this.startCore(); } finally { release(); }
  }

  private async startCore(): Promise<void> {
    await this.refreshProcess(true);
    if (!this.isInstalled) throw new Error('The server is not installed in this folder.');
    if (this.isRunning) throw new Error('The server is already running.');
    this.starting = true;
    try {
      try {
        if (ensureSteamAppId(this.serverDir)) this.log('Created steam_appid.txt in the server folder, so the server can start without Steam.');
      } catch (e) { this.log(`Could not create steam_appid.txt: ${(e as Error).message}`); }
      try {
        const refreshed = refreshTweaks(this.serverDir);
        if (refreshed.length > 0) this.log(`Tweaks updated to this Flamekeeper's version: ${refreshed.join(', ')}.`);
      } catch (e) { this.log(`Could not update the tweaks: ${(e as Error).message}`); }

      const launched = startServer(this.serverDir, this.pc.hideConsole);
      const pid = await launched.pid;
      const tracked: Tracked = { pid, startedAt: new Date(), launched, exitCode: null };
      void launched.exit.then((code) => { tracked.exitCode = code; });
      this.proc = tracked;
      this.lastAutoBackup = Date.now();
      this.log(`Server started (PID ${pid}).`);

      // The exe can hand over to another process (for example a relaunch through Steam); follow it
      for (let i = 0; i < 20 && !isAlive(pid); i++) {
        await sleep(1000);
        const other = await findServer(this.serverDir);
        if (other != null) {
          this.proc = { pid: other.pid, startedAt: other.startedAt, launched: null, exitCode: null };
          this.log(`The server continued as PID ${other.pid}.`);
          break;
        }
      }
      if (isAlive(pid)) await sleep(1500);
    } finally {
      this.starting = false;
    }
    await this.refreshProcess(true);
    this.announceStart();
  }

  // A start within 10 minutes of a stop turns that "stopped" message into "restarted", so the channel shows one line
  private announceStart(): void {
    const stop = this.lastStop;
    this.lastStop = null;
    this.backAt = null;
    if (!this.isRunning) return; // it quit right away: the crash report says so
    if (stop == null || Date.now() - stop.at > 10 * 60_000) {
      void this.notify({ title: 'Server started', lines: ['It takes a moment before it shows up in the server list.'], tone: 'ok' });
      return;
    }
    const n: Notice = { title: 'Server restarted', lines: [`Offline for ${formatSpan(Date.now() - stop.at)}` + (stop.ran ? `, ran ${stop.ran} before` : '')], tone: 'ok' };
    void stop.message.then(async (id) => { if (id != null) await this.discord.edit(id, n); else await this.notify(n); });
  }

  // force: kill at once (after notResponding). Without force: Ctrl+C and wait up to 30 seconds.
  async stopServer(force: boolean, backMinutes: number | null = null): Promise<StopOutcome> {
    if (backMinutes != null && (!Number.isFinite(backMinutes) || backMinutes < 1 || backMinutes > 7 * 24 * 60)) throw new Error('Back in 1 minute to 7 days.');
    const release = this.begin('stopping');
    try { return await this.stopCore(force, this.pc.backupOnStop, backMinutes); } finally { release(); }
  }

  // backMinutes: how long it stays down, for Discord; null = not said
  private async stopCore(force: boolean, backupAfter: boolean, backMinutes: number | null = null): Promise<StopOutcome> {
    await this.refreshProcess(true);
    const p = this.proc;
    if (p == null || !isAlive(p.pid)) return 'notRunning';
    this.stopping = true;
    this.backAt = backMinutes != null ? new Date(Date.now() + Math.round(backMinutes) * 60_000) : null;
    try {
      if (force) {
        await killServer(p.pid);
        for (let i = 0; i < 20 && isAlive(p.pid); i++) await sleep(500);
        this.log('Server force-stopped.');
        this.announceStop(p, 'Server force-stopped', ['It did not save first: progress since the last autosave is lost.']);
      } else {
        this.log('Stopping the server (Ctrl+C, so it saves cleanly)...');
        if (await sendCtrlC(p.pid)) {
          for (let i = 0; i < 60 && isAlive(p.pid); i++) await sleep(500);
        } else this.log('Could not reach the server console.');
        if (isAlive(p.pid)) {
          this.log('The server has not stopped after 30 seconds.');
          void this.notify({ title: 'Server does not respond to stop', lines: ['It is still running; it may be force-stopped.'], tone: 'warn' });
          return 'notResponding';
        }
        this.log('Server stopped.');
        this.announceStop(p, 'Server stopped', []);
      }
      if (this.proc === p) this.proc = null;
      if (this.scheduled != null) {
        this.scheduled = null;
        this.log('The planned restart or stop is dropped: the server stopped.');
      }
      if (backupAfter) await this.backupCore('stop');
      return 'stopped';
    } finally {
      this.stopping = false;
    }
  }

  private announceStop(p: Tracked, title: string, lines: string[]): void {
    const ran = p.startedAt != null ? formatSpan(Date.now() - p.startedAt.getTime()) : '';
    const back = this.backAt != null ? [`Back in about ${formatSpan(this.backAt.getTime() - Date.now() + 30_000)} (around ${formatDate(this.backAt, 'time')})`] : [];
    this.lastStop = { message: this.notify({ title, lines: [...back, ...(ran ? [`Ran ${ran}`] : []), ...lines], tone: 'warn' }), at: Date.now(), ran };
  }

  // The server quit on its own: say so, show the telling lines of its log and check the usual causes
  private async reportUnexpectedExit(p: Tracked): Promise<void> {
    const before = this.seq;
    try { await this.reportExitCore(p); } finally {
      // The same report in Discord: the first line as the title, the log lines as code, the checks as a list
      const lines = this.activityLines.filter((a) => a.seq > before).map((a) => a.line.slice(10));
      const code = lines.filter((l) => l.startsWith('    ') && !l.startsWith('    Check: ')).map((l) => l.trim());
      const checks = lines.filter((l) => l.startsWith('    Check: ')).map((l) => l.slice(11));
      void this.notify({ title: lines[0] ?? 'The server stopped on its own.', lines: checks, code, tone: 'error' });
    }
  }

  private async reportExitCore(p: Tracked): Promise<void> {
    if (p.launched != null) await Promise.race([p.launched.exit, sleep(1500)]); // lets the last error output arrive
    const ran = p.startedAt != null ? ` after ${formatSpan(Date.now() - p.startedAt.getTime())}` : '';
    this.log(`The server stopped on its own (exit code ${p.exitCode ?? '?'}${ran}).`);

    const errors = p.launched?.errors ?? [];
    if (errors.length > 0) {
      this.log('The server reported:');
      for (const line of errors.slice(-25)) this.log('    ' + line.trim());
    }

    const config = this.configOnDisk();
    const log = this.newestServerLog(config);
    if (log != null && (p.startedAt == null || fs.statSync(log).mtimeMs >= p.startedAt.getTime() - 2000)) {
      const { text } = readTail(log);
      let lines = text.split('\n').map((l) => l.replace(/\r$/, ''));
      const session = lines.findLastIndex((l) => /open log file/i.test(l));
      if (session > 0) lines = lines.slice(session);
      let telling = lines.filter((l) => /^\[(E|W) /.test(l) || /error|fail|invalid|could not|unable|exception|already in use/i.test(l)).slice(-15);
      if (telling.length === 0) {
        const end = lines.findIndex((l) => l.includes('start destruction step'));
        telling = lines.slice(0, end > 0 ? end : lines.length).slice(-15);
      }
      this.log(`Last relevant lines from ${path.basename(log)}:`);
      for (const line of telling) this.log('    ' + line);
    } else if (errors.length === 0) this.log('The server wrote nothing to its log, so it quit before it really started.');

    // A mod can stop the server from starting; EML says which
    if (loaderState(this.serverDir).installed) {
      const eml = newestEmlLog(this.serverDir);
      const recent = eml != null && (p.startedAt == null || fs.statSync(eml).mtimeMs >= p.startedAt.getTime() - 2000);
      const telling = recent ? emlLogLines(eml, 200).filter((l) => /\b(WARN|ERROR)\b/.test(l)).slice(-10) : [];
      if (telling.length > 0) {
        this.log(`Mod loader (EML) warnings and errors from ${path.basename(eml!)}:`);
        for (const line of telling) this.log('    ' + line);
      }
      this.log('    Check: mods are on (EML). If the server keeps quitting, switch the newest mod off on the Mods tab.');
    }

    for (const hint of await this.startProblems(errors.length > 0)) this.log('    Check: ' + hint);
  }

  // Usual reasons for a server that quits right away
  private async startProblems(gotErrors: boolean): Promise<string[]> {
    const out: string[] = [];
    const file = path.join(this.serverDir, ConfigFileName);
    if (fs.existsSync(file)) {
      try { out.push(...refusals(parseConfig(fs.readFileSync(file, 'utf8')))); } catch (e) { out.push(`enshrouded_server.json cannot be read: ${(e as Error).message}`); }
    }
    const exe = path.resolve(exePath(this.serverDir)).toLowerCase();
    for (const s of await allServers().catch(() => [])) {
      out.push(s.path == null
        ? `another enshrouded_server.exe is running (PID ${s.pid}); stop it in Task Manager.`
        : `enshrouded_server.exe is still running (PID ${s.pid}) from ${s.path.toLowerCase() === exe ? 'this folder' : s.path}; stop it first.`);
    }
    const config = this.configOnDisk();
    const port = config != null ? queryPort(config) : 15637;
    if (await udpPortInUse(port)) out.push(`UDP port ${port} is already in use by another program.`);
    if (!fs.existsSync(path.join(this.serverDir, 'steam_appid.txt'))) out.push('steam_appid.txt is missing in the server folder (Flamekeeper creates it on the next start).');
    if (this.pc.hideConsole && !gotErrors) out.push("switch off 'Hide server console' and start again to see the server's own messages.");
    return out;
  }

  // ================= SteamCMD =================

  async updateServer(): Promise<void> {
    const release = this.begin('updating');
    try {
      if (!this.hasServerDir) {
        // Installing on a fresh PC: the chosen folder may not exist yet
        if (this.serverDir.length === 0) throw new Error('Choose a server folder first.');
        fs.mkdirSync(this.serverDir, { recursive: true });
      }
      await this.refreshProcess(true);
      if (this.isRunning) throw new Error('Stop the server before updating.');
      const before = this.buildInfo().build;
      try {
        await this.steamCmdCore(this.pc.validateOnUpdate);
      } catch (e) {
        if (!/cancelled/.test((e as Error).message)) void this.notify({ title: 'Server update failed', lines: [(e as Error).message], tone: 'error' });
        throw e;
      }
      const after = this.buildInfo().build;
      if (after !== before) void this.notify({ title: before === 'Not installed' ? 'Server installed' : 'Server updated', lines: [before === 'Not installed' ? after : `${before} → ${after}`], tone: 'ok' });
    } finally {
      release();
    }
  }

  private async steamCmdCore(validate: boolean): Promise<void> {
    const abort = new AbortController();
    this.update = abort;
    try {
      let success = false;
      let steamCmd = steamCmdIn(this.steamCmdDir);
      if (!fs.existsSync(steamCmd)) steamCmd = await downloadSteamCmd(this.steamCmdDir, (l) => this.log(l));
      const code = await updateServer(steamCmd, this.serverDir, validate, (line) => {
        if (line.includes(`Success! App '${SteamAppId}'`)) success = true;
        this.log(line);
      }, abort.signal);
      this.log(success ? 'Server is up to date.' : `SteamCMD finished with code ${code}; check the output above.`);
      if (!success) throw new Error(abort.signal.aborted ? 'Update cancelled.' : 'Update did not succeed, see Activity.');
    } catch (e) {
      if (!/cancelled|did not succeed/.test((e as Error).message)) this.log(`Update failed: ${(e as Error).message}`);
      throw e;
    } finally {
      this.update = null;
    }
  }

  async cancelUpdate(): Promise<void> {
    this.update?.abort();
  }

  // ================= Backups =================

  async backups(): Promise<BackupInfo[]> {
    return listBackups(this.backupDir);
  }

  async makeBackup(label: string): Promise<void> {
    const release = this.begin('backing up');
    try { await this.backupCore(label); } finally { release(); }
  }

  // Logs instead of throwing, so a failed backup after a stop does not hide that the stop worked. Returns the
  // backup's name, null when it failed.
  private async backupCore(label: string, prune = true): Promise<string | null> {
    if (!this.hasServerDir) return null;
    label = label.toLowerCase().replace(/[^a-z0-9-]/g, '');
    try {
      const file = await createBackup(this.serverDir, this.saveDir, this.backupDir, label);
      const pruned = prune ? pruneBackups(this.backupDir, this.pc.keepBackups) : 0;
      this.log(`Backup made: ${path.basename(file)}` + (pruned > 0 ? ` (${pruned} old ones removed)` : ''));
      return path.basename(file);
    } catch (e) {
      this.log(`Backup failed: ${(e as Error).message}`);
      void this.notify({ title: 'Backup failed', lines: [(e as Error).message], tone: 'error' });
      return null;
    }
  }

  private async autoBackup(): Promise<void> {
    if (this.pc.autoBackupHours <= 0 || !this.isRunning || this.action != null) return;
    if (Date.now() - this.lastAutoBackup < this.pc.autoBackupHours * 3600_000) return;
    const release = this.begin('backing up');
    try {
      this.lastAutoBackup = Date.now();
      await this.backupCore('auto');
    } finally {
      release();
    }
  }

  private backupPath(name: string): string {
    if (name.length === 0 || path.basename(name) !== name || !name.toLowerCase().endsWith('.zip')) throw new Error(`Not a backup name: ${name}`);
    const file = path.join(this.backupDir, name);
    if (!fs.existsSync(file)) throw new Error(`Backup not found: ${name}`);
    return file;
  }

  // One action for the whole restore: stop the server (cleanly, so it saves), back up that state, put the chosen
  // backup back and start the server again when it was running. When the server does not stop, nothing changes and
  // the caller may try again with force.
  async restoreBackup(name: string, withConfig: boolean, force: boolean): Promise<RestoreResult> {
    const release = this.begin('restoring');
    try {
      const file = this.backupPath(name);
      await this.refreshProcess(true);
      const wasRunning = this.isRunning;
      if (wasRunning) {
        this.log(`Restoring ${name}: stopping the server first.`);
        if (await this.stopCore(force, false) === 'notResponding') return { outcome: 'notResponding', safety: null, restarted: false };
      }
      withConfig = withConfig && backupHasConfig(file);
      // Not pruned yet: the chosen backup may be the oldest one
      const safety = await this.backupCore('before-restore', false);
      if (safety == null) throw new Error('The backup of the current state failed, so nothing was restored. See Activity.');
      await restoreBackup(file, this.serverDir, this.saveDir, withConfig);
      this.log(`Backup restored: ${name}` + (withConfig ? ' (with enshrouded_server.json)' : '') + `. The state before it is in ${safety}.`);
      const made = listBackups(this.backupDir).find((b) => b.name === name)?.created;
      void this.notify({
        title: 'Backup restored', tone: 'warn',
        lines: [`The world is back to ${made != null ? formatDate(made, 'dayTime') : name}` + (withConfig ? ', with its server settings' : ''), 'Progress made after that is gone (kept in a backup).'],
      });
      const pruned = pruneBackups(this.backupDir, this.pc.keepBackups, name);
      if (pruned > 0) this.log(`${pruned} old automatic backup(s) removed.`);
      let restarted = false;
      if (wasRunning) {
        this.log('Starting the server again.');
        try {
          await this.startCore();
          restarted = true;
        } catch (e) {
          this.log(`The server did not start again: ${(e as Error).message}`);
        }
      }
      return { outcome: 'restored', safety, restarted };
    } finally {
      release();
    }
  }

  async deleteBackup(name: string): Promise<void> {
    fs.rmSync(this.backupPath(name));
    this.log(`Backup deleted: ${name}`);
  }

  async backupHasConfig(name: string): Promise<boolean> {
    return backupHasConfig(this.backupPath(name));
  }

  // ================= Settings =================

  async settings(): Promise<PcSettings> {
    return { ...this.pc };
  }

  async saveSettings(s: PcSettings): Promise<void> {
    const dirChanged = s.serverDir.trim().toLowerCase() !== this.pc.serverDir.toLowerCase();
    if (dirChanged && this.action != null) throw new Error(`Flamekeeper is busy (${this.action}); change the folder when it is done.`);
    // Checked before anything changes, so a refusal leaves every setting as it was
    const webhook = s.discordWebhook.trim();
    if (webhook.length > 0 && !isWebhook(webhook)) throw new Error('That is not a Discord webhook URL.');
    const ping = parsePing(s.discordPing).content; // refuses names, which Discord cannot ping
    const jokes = jokesJson(parseJokes(s.discordJokes)); // refuses jokes that are too long or too many
    const bot = s.discordBot.trim();
    if (bot.length > 0 && !isBotToken(bot)) throw new Error('That is not a Discord bot token.');
    const mode = discordModeOf(s);
    const channel = s.discordChannel.trim();
    if (channel.length > 0 && !/^\d{15,21}$/.test(channel)) throw new Error('That is not a Discord channel ID.');
    if (dirChanged) {
      this.proc = null;
      this.lastScan = 0;
    }
    this.pc.serverDir = s.serverDir.trim();
    this.pc.steamCmdDir = s.steamCmdDir.trim();
    this.pc.backupDir = s.backupDir.trim();
    this.pc.keepBackups = Math.max(0, Math.floor(s.keepBackups) || 0);
    this.pc.autoBackupHours = Math.max(0, Math.floor(s.autoBackupHours) || 0);
    this.pc.backupOnStop = s.backupOnStop;
    this.pc.hideConsole = s.hideConsole;
    this.pc.validateOnUpdate = s.validateOnUpdate;
    this.pc.keepAwake = s.keepAwake;
    if (webhook !== this.pc.discordWebhook && mode === 'webhook') this.log(webhook.length > 0 ? 'Server events now go to the Discord channel.' : 'Discord messages are off.');
    // The bot's status message stays behind with a note when the bot goes, its channel changes or the status is turned off
    const before = this.target();
    const statusGoes = before?.kind === 'bot' && (mode !== 'bot' || bot !== this.pc.discordBot || channel !== this.pc.discordChannel || !s.discordStatus);
    if (statusGoes) void this.retireStatusMessage(before);
    if (mode !== discordModeOf(this.pc)) this.log(mode === 'bot' ? 'Discord now goes through the bot.' : 'Discord now goes through the webhook; bot features are off.');
    this.pc.discordMode = mode;
    this.pc.discordChannel = channel;
    this.pc.discordStatus = s.discordStatus;
    this.pc.discordWebhook = webhook;
    this.pc.discordPlayers = s.discordPlayers;
    this.pc.discordMilestones = s.discordMilestones;
    this.pc.discordLeaveJokes = s.discordLeaveJokes;
    this.pc.discordJokes = jokes;
    this.pc.discordPing = ping;
    if (bot !== this.pc.discordBot && mode === 'bot') this.log(bot.length > 0 ? 'Discord bot connecting: it answers !settings, !players, !mods and !power (and the same / commands).' : 'Discord bot is off.');
    this.pc.discordBot = bot;
    this.bot.setToken(mode === 'bot' ? bot : '');
    void this.findBotChannel();
    if (dirChanged) this.log(`Server folder: ${this.serverDir}`);
    this.appSettings.save();
  }

  // ================= Server log =================

  private newestServerLog(config = this.configOnDisk()): string | null {
    const dir = this.logDirOf(config);
    if (!this.hasServerDir || !isDir(dir)) return null;
    let best: { file: string; time: number } | null = null;
    for (const name of fs.readdirSync(dir)) {
      if (!name.toLowerCase().endsWith('.log') || isEmlLog(name)) continue;
      try {
        const time = fs.statSync(path.join(dir, name)).mtimeMs;
        if (best == null || time > best.time) best = { file: path.join(dir, name), time };
      } catch { /* removed meanwhile */ }
    }
    return best?.file ?? null;
  }

  async serverLog(known: number): Promise<LogTail> {
    if (!this.hasServerDir) return { length: -2, path: null, text: 'No server folder chosen.' };
    const config = this.configOnDisk();
    const file = this.newestServerLog(config);
    if (file == null) return { length: 0, path: null, text: known === 0 ? null : `No log file in ${this.logDirOf(config)} yet.` };
    const size = fs.statSync(file).size;
    if (size === known) return { length: size, path: file, text: null };
    const tail = readTail(file);
    return { length: size, path: tail.path, text: tail.text };
  }

  // ================= Mods =================

  // The newest EML on GitHub, looked up once an hour (after a failure: again in 10 minutes)
  private async latestEmlRelease(force: boolean): Promise<{ release: LoaderRelease | null; error: string | null }> {
    if (force || this.latestEml == null || Date.now() - this.latestEml.at > 3600_000) {
      try {
        this.latestEml = { at: Date.now(), release: await latestLoader(), error: null };
      } catch (e) {
        this.latestEml = { at: Date.now() - 50 * 60_000, release: this.latestEml?.release ?? null, error: `Could not check for the newest EML: ${(e as Error).message}` };
      }
    }
    return this.latestEml;
  }

  async mods(): Promise<ModsInfo> {
    const modsDir = path.join(this.serverDir, ModsDir);
    const latest = await this.latestEmlRelease(false);
    const base = { loaderLatest: latest.release?.version ?? null, loaderError: latest.error, modsDir };
    if (!this.hasServerDir) return { ...base, loaderInstalled: false, loaderVersion: null, mods: [], changedSinceStart: false, tweaks: { stacks: 1, crafting: 1, chestSlots: 1, fishing: 1, catches: 1 }, log: [], logPath: null };
    const loader = loaderState(this.serverDir);
    const log = newestEmlLog(this.serverDir);
    const startedAt = this.isRunning ? this.proc?.startedAt?.getTime() ?? 0 : null;
    return {
      ...base,
      loaderInstalled: loader.installed,
      loaderVersion: loader.version,
      mods: listMods(this.serverDir),
      changedSinceStart: startedAt != null && this.modsChangedAt > startedAt,
      tweaks: tweakValues(this.serverDir),
      log: log != null ? emlLogLines(log, 80) : [],
      logPath: log,
    };
  }

  // One mod change: a "before-mods" backup first (at most one per 15 minutes, so a row of clicks makes one), then the
  // change. EML reads mods when the server starts, so a change while it runs applies on the next start.
  private async modChange<T>(name: string, change: () => T | Promise<T>, needsStopped = false): Promise<T> {
    const release = this.begin(name);
    try {
      if (!this.hasServerDir) throw new Error('No server folder chosen.');
      await this.refreshProcess(true);
      if (needsStopped && this.isRunning) throw new Error('Stop the server first.');
      if (Date.now() - this.lastModsBackup > 15 * 60_000 && (await this.backupCore('before-mods')) != null) this.lastModsBackup = Date.now();
      try {
        const result = await change();
        this.modsChangedAt = Date.now();
        return result;
      } catch (e) {
        const code = (e as NodeJS.ErrnoException).code;
        if (code === 'EBUSY' || code === 'EPERM') throw new Error('Windows would not let Flamekeeper change it: a file is in use (by the running server?). Stop the server and try again.');
        throw e;
      }
    } finally {
      release();
    }
  }

  async installModLoader(): Promise<string> {
    return this.modChange('installing EML', async () => {
      const { release, error } = await this.latestEmlRelease(true);
      if (release == null) throw new Error(error ?? 'The newest EML could not be found.');
      const had = loaderState(this.serverDir);
      await installLoader(this.serverDir, release, (l) => this.log(l));
      this.log(had.installed ? `EML updated to ${release.version}.` : `EML ${release.version} installed. Mods in ${path.join(this.serverDir, ModsDir)} load when the server starts.`);
      void this.notify({ title: had.installed ? `Mod loader updated to EML ${release.version}` : `Mods turned on (EML ${release.version})`, tone: 'info' });
      return release.version;
    }, true);
  }

  // Back to a plain server: EML out, every mod switched off (kept in mods-disabled), game files checked by SteamCMD
  async turnOffMods(): Promise<void> {
    await this.modChange('turning off mods', async () => {
      const moved = removeLoader(this.serverDir);
      this.log(`EML removed${moved > 0 ? `; ${moved} mod(s) switched off (kept in mods-disabled)` : ''}. SteamCMD now checks the game files.`);
      await this.steamCmdCore(true);
      fs.rmSync(path.join(this.serverDir, 'enshrouded_server.kfc.bak'), { force: true });
      this.log('Mods are off: the server runs without EML.');
      void this.notify({ title: 'Mods turned off', lines: ['The server runs without mods; players do not need any.'], tone: 'info' });
    }, true);
  }

  async setModEnabled(file: string, enabled: boolean): Promise<void> {
    await this.modChange(enabled ? 'switching a mod on' : 'switching a mod off', () => setModEnabled(this.serverDir, file, enabled));
    this.log(`Mod ${enabled ? 'on' : 'off'}: ${file}`);
    this.announceMod(`Mod ${enabled ? 'on' : 'off'}`, file);
  }

  async removeMod(file: string): Promise<void> {
    const name = this.modName(file);
    await this.modChange('removing a mod', () => removeMod(this.serverDir, file));
    this.log(`Mod removed: ${file}`);
    this.announceMod('Mod removed', file, name);
  }

  private modName(file: string): string {
    try { return listMods(this.serverDir).find((m) => m.file === file)?.name ?? file; } catch { return file; }
  }

  private announceMod(title: string, file: string, name = this.modName(file)): void {
    const mod = (() => { try { return listMods(this.serverDir).find((m) => m.file === file) ?? null; } catch { return null; } })();
    const lines = [name + (mod?.version != null ? ` ${mod.version}` : '')];
    if (mod?.playersToo === true && mod.enabled) lines.push('Players need this mod on their own PC too.');
    if (this.isRunning) lines.push('Applies when the server restarts.');
    void this.notify({ title, lines, tone: 'info' });
  }

  async setModPlayersToo(file: string, on: boolean): Promise<void> {
    if (!this.hasServerDir) throw new Error('No server folder chosen.');
    setPlayersToo(this.serverDir, file, on);
  }

  async setTweak(id: string, value: number): Promise<void> {
    const name = Tweaks.find((t) => t.id === id)?.name ?? id;
    await this.modChange(`changing ${name}`, () => setTweak(this.serverDir, id, value));
    const what = value === 1 ? `${name} off` : `${name}: ${value}x`;
    this.log(what);
    void this.notify({ title: what, lines: this.isRunning ? ['Applies when the server restarts.'] : [], tone: 'info' });
  }


  // Collects a zip in a temporary file, chunk by chunk; the last chunk puts the mod in place
  async uploadMod(upload: string, name: string, offset: number, data: string, last: boolean): Promise<ModImportResult | null> {
    if (!/^[A-Za-z0-9]{8,64}$/.test(upload)) throw new Error('Invalid upload.');
    if (path.basename(name) !== name || !name.toLowerCase().endsWith('.zip')) throw new Error('Only a .zip file can be added as a mod.');
    const chunk = Buffer.from(data, 'base64');
    if (chunk.length > ModChunk) throw new Error('Upload chunk too large.');
    let u = this.uploads.get(upload);
    if (offset === 0) {
      // One upload at a time is the normal case; leftovers of broken ones go
      for (const old of this.uploads.values()) fs.rmSync(old.file, { force: true });
      this.uploads.clear();
      u = { file: path.join(os.tmpdir(), `flamekeeper-mod-${upload}.zip`), size: 0 };
      fs.writeFileSync(u.file, '');
      this.uploads.set(upload, u);
    }
    if (u == null || offset !== u.size) throw new Error('The upload got out of step; add the mod again.');
    if (u.size + chunk.length > MaxModUpload) {
      this.uploads.delete(upload);
      fs.rmSync(u.file, { force: true });
      throw new Error('That zip is larger than 1 GB.');
    }
    fs.appendFileSync(u.file, chunk);
    u.size += chunk.length;
    if (!last) return null;
    this.uploads.delete(upload);
    try {
      const file = u.file;
      const result = await this.modChange('adding a mod', () => importModZip(this.serverDir, file, name));
      this.log(`Mod added from ${name}: ${result.added.join(', ')}` + (result.replaced.length > 0 ? ` (replaces ${result.replaced.join(', ')})` : ''));
      for (const added of result.added) this.announceMod(result.replaced.length > 0 ? 'Mod updated' : 'Mod added', added);
      return result;
    } finally {
      fs.rmSync(u.file, { force: true });
    }
  }

  // The zip stays in memory until its last chunk is fetched
  async modPackChunk(offset: number): Promise<ModPackChunk> {
    if (!this.hasServerDir) throw new Error('No server folder chosen.');
    if (offset === 0) this.modPack = Buffer.from(buildModPack(this.serverDir).data);
    const pack = this.modPack;
    if (pack == null || offset < 0 || offset >= pack.length) throw new Error('The download got out of step; zip the mods again.');
    if (offset + ModChunk >= pack.length) this.modPack = null;
    return { name: ModPackName, size: pack.length, data: pack.subarray(offset, offset + ModChunk).toString('base64') };
  }

  async answerModRequest(user: string, approve: boolean): Promise<void> {
    if (!this.hasServerDir) throw new Error('No server folder chosen.');
    const request = modRequests(this.serverDir).find((r) => r.user === user);
    if (request == null) throw new Error('That request is no longer there.');
    this.botTarget(); // says what to do when the bot is off
    if (!approve) {
      removeModRequest(this.serverDir, user);
      this.log(`Request for the mods from ${request.name} denied.`);
      void this.bot.directMessage(user, 'The server owner did not approve your request for the mods.')
        .catch((e: Error) => this.log(`Could not tell ${request.name} by DM: ${e.message}`));
      return;
    }

    const { data, count, loader } = buildModPack(this.serverDir);
    const size = `${(data.length / (1024 * 1024)).toFixed(1)} MB`;
    const tooLarge = async (): Promise<never> => {
      removeModRequest(this.serverDir, user);
      this.log(`The mods (${size}) are too large for a Discord message; ${request.name} did not get them.`);
      await this.bot.directMessage(user, 'Your request for the mods is approved, but they are too large for Discord. The server owner will share them another way.')
        .catch((e: Error) => this.log(`Could not tell ${request.name} by DM: ${e.message}`));
      throw new Error(`The zip is ${size} and a Discord bot can send at most ${MaxDiscordFile / (1024 * 1024)} MB. ${request.name} was told you will share it another way: use Zip all mods and send it yourself.`);
    };
    if (data.length > MaxDiscordFile) return tooLarge();
    const text = loader
      ? 'Here are the mods of the server, with the mod loader EML. Unzip this in your Enshrouded folder, so dbghelp.dll and the mods folder land next to enshrouded.exe.'
      : 'Here are the mods of the server. Unzip this in your Enshrouded folder, so the mods folder lands next to enshrouded.exe.';
    try {
      await this.bot.directMessage(user, text, { name: ModPackName, data });
    } catch (e) {
      const status = (e as DiscordError).status;
      if (status === 413) return tooLarge();
      if (status !== 403) throw e;
      if (request.channel.length > 0) {
        await this.bot.tellInChannel(request.channel, user, 'the mods are approved, but I cannot send you a DM. Allow DMs from this Discord server (Privacy Settings), then ask the owner to approve again.')
          .catch((err: Error) => this.log(`Could not tell ${request.name} in the channel: ${err.message}`));
      }
      throw new Error(`${request.name} does not accept DMs from the bot, and was asked in Discord to allow them. The request stays here: approve it again after that.`);
    }
    removeModRequest(this.serverDir, user);
    this.log(`${count} mod(s) sent to ${request.name} by Discord DM (${size}).`);
  }

  // ================= Flamekeeper itself =================

  async installAppUpdate(): Promise<void> {
    if (this.action != null) throw new BusyError(`Flamekeeper is busy (${this.action}). Update it when that is done.`);
    this.log('Installing the Flamekeeper update; Flamekeeper restarts in a moment. The server keeps running.');
    await this.updates.install();
  }
}

// Keeps the previous version next to it as .bak, then writes atomically via a temp file
function writeConfig(file: string, root: JsonObject): void {
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, toJson(root), 'utf8');
  if (fs.existsSync(file)) fs.copyFileSync(file, file + '.bak');
  fs.renameSync(tmp, file);
}

// Last ~96 KB of a log; Node reads with sharing, so this works while the server writes it
function readTail(file: string): { path: string | null; text: string } {
  try {
    const tail = 96 * 1024;
    const size = fs.statSync(file).size;
    const start = Math.max(0, size - tail);
    const buffer = Buffer.alloc(size - start);
    const fd = fs.openSync(file, 'r');
    try { fs.readSync(fd, buffer, 0, buffer.length, start); } finally { fs.closeSync(fd); }
    let text = buffer.toString('utf8');
    if (start > 0) text = text.slice(text.indexOf('\n') + 1);
    return { path: file, text };
  } catch (e) {
    return { path: null, text: (e as Error).message };
  }
}

function isDir(p: string): boolean {
  try { return fs.statSync(p).isDirectory(); } catch { return false; }
}

