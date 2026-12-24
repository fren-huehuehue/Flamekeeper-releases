// Everything the window does with a server crosses as these plain objects, whether the server runs on this PC
// (LocalHost) or on a paired PC (RemoteHost, through the Flamekeeper there). Times are ISO strings.

export type ServerState = 'notInstalled' | 'stopped' | 'starting' | 'running' | 'stopping' | 'updating';

export type StopOutcome = 'stopped' | 'notResponding' | 'notRunning';

// Flamekeeper's own settings for the PC that runs the server
export interface PcSettings {
  serverDir: string;
  steamCmdDir: string;
  backupDir: string;
  keepBackups: number;
  autoBackupHours: number;
  backupOnStop: boolean;
  hideConsole: boolean;
  validateOnUpdate: boolean;
  keepAwake: boolean;
  discordMode: string;        // how messages reach Discord: 'webhook' (post only) or 'bot' (everything; DiscordModes)
  discordWebhook: string;     // a Discord channel webhook that gets the server's events; empty = off
  discordPlayers: boolean;    // also post players joining and leaving
  discordPing: string;        // who a typed message pings: @here, @everyone, <@user id>, <@&role id>
  discordMilestones: boolean; // a joke in the channel when someone has played 2, 4, 6, 8 or 12 hours in one go
  discordLeaveJokes: boolean; // a player who leaves is sent off with an insult instead of a plain "left"
  discordJokes: string;       // own jokes for the milestones and for leaving, as JSON (shared/jokes.ts); empty = built-in only
  discordBot: string;         // a Discord bot token: with discordMode 'bot' it posts everything and answers !settings
  discordChannel: string;     // the channel ID the bot posts in
  discordStatus: boolean;     // bot: one pinned message in the channel that always shows the server's state
  discordStatusMessage: string; // the ID of that message (kept by the server PC itself)
  testBuilds: boolean;       // also update to Flamekeeper test builds (GitHub prereleases), before they are released
}

export const DefaultPcSettings: PcSettings = {
  serverDir: '',
  steamCmdDir: '',
  backupDir: '',
  keepBackups: 20,
  autoBackupHours: 0,
  backupOnStop: true,
  hideConsole: true,
  validateOnUpdate: false,
  keepAwake: true,
  discordMode: 'webhook',
  discordWebhook: '',
  discordPlayers: true,
  discordPing: '',
  discordMilestones: false,
  discordLeaveJokes: false,
  discordJokes: '',
  discordBot: '',
  discordChannel: '',
  discordStatus: true,
  discordStatusMessage: '',
  testBuilds: false,
};

// A webhook can only post (and edit or delete what it posted); a bot can also read the channel. What each way can
// do, also shown when someone switches, so it is clear what stops working.
export type DiscordMode = 'webhook' | 'bot';
export const DiscordModes: { mode: DiscordMode; name: string; summary: string }[] = [
  { mode: 'webhook', name: 'Webhook', summary: 'Simple: paste one URL. Flamekeeper can only post in the channel.' },
  { mode: 'bot', name: 'Bot', summary: 'Everything: a Discord bot posts, reads replies and reactions, pins and answers commands.' },
];
// Only a bot can do these; with a webhook they are off
export const BotOnly = [
  'A pinned status message that keeps itself up to date: online or offline, who plays, when it is back',
  '!settings, !players, !mods and !power (and the same / commands) answered in Discord',
  'Polls: a Server Message with ✅ / ❌ under it, and who reacted, here',
  'Pings picked from your Discord roles instead of typing IDs',
  'Pinning Server Messages',
];
// These work either way
export const BothModes = ['Server events (start, stop, crashes, settings, updates, backups, mods, players)', 'Server Messages with pings', 'Planned restarts and stops with warnings', 'How long the server stays down, when you stop it', 'Deleting your recent Server Messages'];

export const discordModeOf = (pc: PcSettings): DiscordMode => (pc.discordMode === 'bot' ? 'bot' : 'webhook');

// The Discord side of the status, for the Server tab and Settings
export interface DiscordView {
  mode: DiscordMode;
  ready: boolean;             // messages go out: a webhook, or a bot token with a channel
  botName: string | null;     // the bot, once it is online
  problem: string | null;     // why the bot does not work, when it does not
  scheduled: ScheduledAction | null;
  backAt: string | null;      // when a stopped server should be back (the estimate given at Stop)
  recent: SentMessage[];      // the last Server Messages, newest first
}

export interface ScheduledAction {
  kind: 'restart' | 'stop';
  at: string;
  backMinutes: number | null; // stop: how long it stays down, when given
}

export interface SentMessage {
  id: string;
  text: string;
  at: string;
  pinned: boolean;
  manageable: boolean;        // sent the way messages go now, so it can be deleted (and pinned by a bot)
  poll: { yes: string[]; no: string[] } | null;
}

export interface MessageOptions {
  poll: boolean;              // bot: ✅ and ❌ under it, and keep count
  pin: boolean;               // bot: pin it in the channel
}

export interface DiscordRole {
  id: string;
  name: string;
}

// A channel the bot could post in, to pick by name
export interface DiscordChannel {
  id: string;
  name: string;
  guild: string;              // the Discord server it is in
}

export const isBotToken = (token: string) => /^[\w-]{20,}\.[\w-]{4,}\.[\w-]{20,}$/.test(token.trim());

// A player in the game right now, read from the server log
export interface PlayerInfo {
  name: string;
  steamId: string | null;
  since: string | null;
}

// A newer Flamekeeper, as the Flamekeeper on the server's PC sees it
export type AppUpdateState = 'disabled' | 'idle' | 'checking' | 'none' | 'available' | 'downloading' | 'ready' | 'error';

export interface AppUpdateInfo {
  state: AppUpdateState;
  current: string;
  version: string | null;     // the newer version, when there is one
  progress: number | null;    // 0-100 while downloading
  error: string | null;
}

export interface HostStatus {
  machine: string;
  version: string;            // Flamekeeper's version on that PC
  state: ServerState;
  running: boolean;
  busy: boolean;
  serverDir: string;
  hasServerDir: boolean;
  isInstalled: boolean;
  pid: number | null;
  startedAt: string | null;
  memoryMb: number;
  buildText: string;
  installText: string;
  localIp: string;
  queryPort: number;
  configExists: boolean;
  configStamp: number;
  saveDir: string;
  backupDir: string;
  steamCmdDir: string;
  players: PlayerInfo[];
  appUpdate: AppUpdateInfo;
  discord?: DiscordView;      // missing from a Flamekeeper before 0.9.0
  modRequests?: ModRequest[]; // missing from a Flamekeeper before 0.9.12
}

export interface ActivityChunk {
  last: number;
  lines: string[];
}

export interface ConfigFile {
  json: string | null;
  stamp: number;
  error: string | null;
}

export interface SaveResult {
  conflict: boolean;
  stamp: number;
}

export interface LogTail {
  length: number;
  path: string | null;
  text: string | null;        // null when the log did not change since the known length
}

export interface BackupInfo {
  name: string;
  created: string;
  size: number;
  label: string;
}

// Restoring stops the server first; when it does not stop, nothing is restored and the window may force it
export interface RestoreResult {
  outcome: 'restored' | 'notResponding';
  safety: string | null;      // the backup of the state before the restore
  restarted: boolean;
}

// A mod in mods\ (on) or mods-disabled\ (off) of the server folder
export interface ModInfo {
  file: string;               // its folder or zip name
  id: string | null;          // from mod.json; null when that cannot be read
  name: string;
  version: string | null;
  description: string | null;
  authors: string[];
  enabled: boolean;
  playersToo: boolean;        // players need it on their own PC as well
  problem: string | null;     // why EML will not load it
}

export interface ModsInfo {
  loaderInstalled: boolean;
  loaderVersion: string | null;   // null when installed by hand
  loaderLatest: string | null;    // the newest EML on GitHub, null when unknown
  loaderError: string | null;     // why the newest could not be checked
  mods: ModInfo[];
  modsDir: string;
  changedSinceStart: boolean;     // mods changed while the server runs: they apply on the next start
  tweaks: Record<TweakId, number>; // Flamekeeper's own tweak mods; 1 = off
  log: string[];                  // last lines of EML's log
  logPath: string | null;
}

// Someone asked for the mods with /mods or !mods in Discord; waits for the owner's answer on the Mods tab
export interface ModRequest {
  user: string;               // Discord user id
  name: string;               // as Discord shows them
  at: string;
  channel: string;            // where they asked, for a message when a DM does not arrive
}

// A piece of the zip of all switched on mods; size is the whole zip
export interface ModPackChunk {
  name: string;
  size: number;
  data: string;               // base64
}

// Flamekeeper's own server-side tweaks on the Mods tab (each one a small EML mod); 1 = normal. A slider from 1 to
// max in steps of TweakStep (like the factors in the server settings), or fixed choices with their button labels.
export const Tweaks = [
  { id: 'stacks', name: 'Bigger stacks', max: 10 },
  { id: 'crafting', name: 'Faster crafting', max: 5 },
  { id: 'chestSlots', name: 'More chest slots', choices: [[1, 'Normal'], [2, 'Double the size']] },
  { id: 'fishing', name: 'Faster fishing', max: 2 },
  { id: 'catches', name: 'Better catches', max: 2 },
] as const;
export type TweakId = (typeof Tweaks)[number]['id'];
export const TweakStep = 0.05;

// The allowed value nearest to x: a step on the slider within 1..max, or the closest fixed choice
export function nearestTweak(id: TweakId, x: number): number {
  const t = Tweaks.find((d) => d.id === id)!;
  if ('choices' in t) return t.choices.map(([v]) => v as number).reduce((a, b) => (Math.abs(b - x) < Math.abs(a - x) ? b : a));
  const clamped = Math.min(t.max, Math.max(1, x));
  return Math.round(Math.round(clamped / TweakStep) * TweakStep * 100) / 100;
}

export interface ModImportResult {
  added: string[];
  replaced: string[];
}

// What the window calls on a server; the same set crosses the network to a paired PC
export interface ServerHost {
  status(): Promise<HostStatus>;
  activity(after: number): Promise<ActivityChunk>;
  config(): Promise<ConfigFile>;
  saveConfig(json: string, stamp: number, force: boolean): Promise<SaveResult>;
  createConfig(): Promise<void>;
  startServer(): Promise<void>;
  // backMinutes: how long it stays down, told in Discord; null = not said
  stopServer(force: boolean, backMinutes?: number | null): Promise<StopOutcome>;
  // A restart or stop in some minutes, with warnings in Discord before it; cancelSchedule drops it
  scheduleServer(kind: 'restart' | 'stop', minutes: number, backMinutes: number | null): Promise<void>;
  cancelSchedule(): Promise<void>;
  updateServer(): Promise<void>;
  cancelUpdate(): Promise<void>;
  backups(): Promise<BackupInfo[]>;
  makeBackup(label: string): Promise<void>;
  restoreBackup(name: string, withConfig: boolean, force: boolean): Promise<RestoreResult>;
  deleteBackup(name: string): Promise<void>;
  backupHasConfig(name: string): Promise<boolean>;
  settings(): Promise<PcSettings>;
  saveSettings(settings: PcSettings): Promise<void>;
  serverLog(known: number): Promise<LogTail>;
  installAppUpdate(): Promise<void>;
  // Mods (EML). Changes need a stopped server; a zip arrives in chunks of base64, since one message is at most 8 MB.
  mods(): Promise<ModsInfo>;
  installModLoader(): Promise<string>;
  turnOffMods(): Promise<void>;
  setModEnabled(file: string, enabled: boolean): Promise<void>;
  removeMod(file: string): Promise<void>;
  setModPlayersToo(file: string, on: boolean): Promise<void>;
  setTweak(id: string, value: number): Promise<void>;
  uploadMod(upload: string, name: string, offset: number, data: string, last: boolean): Promise<ModImportResult | null>;
  // The zip of all switched on mods, in chunks like uploadMod; offset 0 makes it
  modPackChunk(offset: number): Promise<ModPackChunk>;
  // Approve sends that zip to the player by Discord DM; deny tells them no
  answerModRequest(user: string, approve: boolean): Promise<void>;
  // Posts a test message to this webhook without saving it, so the window can check it first
  testDiscord(webhook: string): Promise<void>;
  // Enshrouded cannot message its players: this posts a typed message in the Discord channel, with the pings set
  // under Settings > Discord
  discordMessage(text: string, options?: MessageOptions): Promise<void>;
  // Checks a bot token with Discord and gives the bot's name
  testDiscordBot(token: string): Promise<string>;
  // Checks that the bot may post in that channel (empty: the webhook's channel) and posts a test message there
  testDiscordChannel(token: string, channel: string): Promise<{ bot: string; channel: string; where: string }>;
  // The text channels of the Discord servers this bot token is in; the token may not be saved yet
  discordChannels(token: string): Promise<DiscordChannel[]>;
  // Bot: the roles of the channel's Discord server, to ping
  discordRoles(): Promise<DiscordRole[]>;
  deleteDiscordMessage(id: string): Promise<void>;
  pinDiscordMessage(id: string, pin: boolean): Promise<void>;
}

export const HostMethods = [
  'status', 'activity', 'config', 'saveConfig', 'createConfig', 'startServer', 'stopServer', 'scheduleServer', 'cancelSchedule', 'updateServer', 'cancelUpdate',
  'backups', 'makeBackup', 'restoreBackup', 'deleteBackup', 'backupHasConfig', 'settings', 'saveSettings', 'serverLog', 'installAppUpdate',
  'mods', 'installModLoader', 'turnOffMods', 'setModEnabled', 'removeMod', 'setModPlayersToo', 'setTweak', 'uploadMod', 'modPackChunk', 'answerModRequest', 'testDiscord', 'discordMessage', 'testDiscordBot',
  'testDiscordChannel', 'discordChannels', 'discordRoles', 'deleteDiscordMessage', 'pinDiscordMessage',
] as const satisfies readonly (keyof ServerHost)[];

// Bytes per uploadMod chunk (base64 makes it a third bigger, still well under the 8 MB message limit)
export const ModChunk = 4 * 1024 * 1024;

export type HostMethod = (typeof HostMethods)[number];

// "1d 4h", "3h 12m", "7m", "12s"
export function formatSpan(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  const days = Math.floor(s / 86400), hours = Math.floor(s / 3600), minutes = Math.floor(s / 60);
  if (days >= 1) return `${days}d ${hours % 24}h`;
  if (hours >= 1) return `${hours}h ${minutes % 60}m`;
  if (minutes >= 1) return `${minutes}m`;
  return `${s}s`;
}

const Months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const Days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const two = (n: number) => String(n).padStart(2, '0');

// Date formats as the WPF version showed them: "HH:mm", "d MMM yyyy HH:mm", "ddd d MMM yyyy, HH:mm:ss"
export function formatDate(value: Date | string, format: 'time' | 'seconds' | 'day' | 'dayTime' | 'short' | 'long'): string {
  const d = typeof value === 'string' ? new Date(value) : value;
  const time = `${two(d.getHours())}:${two(d.getMinutes())}`;
  switch (format) {
    case 'time': return time;
    case 'seconds': return `${time}:${two(d.getSeconds())}`;
    case 'day': return `${d.getDate()} ${Months[d.getMonth()]} ${d.getFullYear()}`;
    case 'dayTime': return `${d.getDate()} ${Months[d.getMonth()]} ${d.getFullYear()} ${time}`;
    case 'short': return `${d.getDate()} ${Months[d.getMonth()]} ${time}`;
    case 'long': return `${Days[d.getDay()]} ${d.getDate()} ${Months[d.getMonth()]} ${d.getFullYear()}, ${time}:${two(d.getSeconds())}`;
  }
}

// "AB12 CD34 EF56 7890" to compare by eye
export const prettyHash = (hash: string) => [0, 1, 2, 3].map((i) => hash.substring(i * 4, i * 4 + 4)).join(' ');
