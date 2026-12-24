import type { AppInfo, HostKey, RemoteView } from '../shared/api';
import { bannedAccounts, groupProblems, parseConfig, refusals, toJson, type JsonObject } from '../shared/serverConfig';
import type {
  AppUpdateInfo, BackupInfo, DiscordChannel, DiscordMode, DiscordRole, DiscordView, HostMethod, HostStatus, MessageOptions, ModInfo, ModsInfo, PcSettings, PlayerInfo,
  ServerHost, ServerState,
} from '../shared/types';
import { BotOnly, BothModes, DefaultPcSettings, ModChunk, Tweaks, discordModeOf, formatDate, type TweakId } from '../shared/types';
import { api, errorText, isOffline, on } from './bridge';
import { ask, form, wait } from './Dialog';
import { cleanLines, jokesJson, parseJokes, type JokeKind } from '../shared/jokes';

// The public page: installers (also where updates come from) and the user guide as its README
const Links = {
  page: 'https://github.com/fren-huehuehue/Flamekeeper-releases',
  docs: 'https://github.com/fren-huehuehue/Flamekeeper-releases#readme',
};

// The window's state and actions, ported from the WPF MainWindow. The window talks to a server through api.host with
// a key: null for the server on this PC, the paired PC's hash otherwise. The editors work on a copy of
// enshrouded_server.json (this.config, changed in place) that is sent back on Save.

export type Tab = 'server' | 'general' | 'game' | 'access' | 'mods' | 'backups' | 'remote' | 'settings'; // settings: from the menu

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const isFullPath = (p: string) => /^[a-z]:[\\/]/i.test(p) || p.startsWith('\\\\');

// A piece of a file as base64, for uploadMod
const toBase64 = (blob: Blob) => new Promise<string>((resolve, reject) => {
  const reader = new FileReader();
  reader.onload = () => resolve(String(reader.result).split(',')[1] ?? '');
  reader.onerror = () => reject(reader.error ?? new Error('Could not read the file.'));
  reader.readAsDataURL(blob);
});

export class Controller {
  private listeners = new Set<() => void>();
  version = 0;

  info: AppInfo | null = null;
  key: HostKey = null;
  hostName = 'This PC';
  status: HostStatus | null = null;
  offline: string | null = null;           // why the remote server cannot be reached; null when connected
  pc: PcSettings = { ...DefaultPcSettings };
  config: JsonObject | null = null;
  private savedJson = '';
  private configStamp = 0;
  dirty = false;
  editors = 0;                             // bumped when the editors must start over from this.config
  tab: Tab = 'server';
  logTab: 'activity' | 'server' = 'activity';
  activity: string[] = [];
  private activitySeq = 0;
  serverLog = '';
  private serverLogLength = -1;
  uiBusy = false;
  statusText = '';
  private lastState: ServerState | null = null;
  backups: BackupInfo[] = [];
  selectedBackup: string | null = null;
  restoreConfig = false;
  mods: ModsInfo | null = null;
  modsError: string | null = null;
  modsUnsupported = false;                 // the Flamekeeper on the managed PC is older than mod support
  private seenModRequests = new Set<string>();
  remote: RemoteView | null = null;
  firewallOk: boolean | null = null;
  update: AppUpdateInfo | null = null;
  private refreshing = false;
  private closing = false;

  // ---------- React ----------

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };
  snapshot = () => this.version;
  changed(): void {
    this.version++;
    for (const l of this.listeners) l();
  }

  // ---------- Basics ----------

  get isRemote() { return this.key != null; }
  get online() { return this.offline == null && this.status != null; }
  // A server PC before 0.9.0 has no Discord view: only its webhook
  get discord(): DiscordView {
    return this.status?.discord ?? { mode: 'webhook', ready: this.pc.discordWebhook.length > 0, botName: null, problem: null, scheduled: null, backAt: null, recent: [] };
  }
  discordRoles: DiscordRole[] | null = null;
  discordChannels: DiscordChannel[] | null = null;
  get running() { return this.online && this.status!.running; }
  get installed() { return this.online && this.status!.isInstalled; }
  get hasServerDir() { return this.online && this.status!.hasServerDir; }
  get idle() { return this.online && !this.uiBusy && !this.status!.busy; }

  private call<M extends HostMethod>(method: M, ...args: Parameters<ServerHost[M]>): ReturnType<ServerHost[M]> {
    return api.host(this.key, method, ...args);
  }

  setStatus(text: string): void {
    this.statusText = text;
    this.changed();
  }

  // A note from this window (not from the server's PC)
  log(line: string): void {
    this.activity.push(formatDate(new Date(), 'seconds') + '  ' + line);
    this.trimActivity();
    this.changed();
  }

  private trimActivity(): void {
    if (this.activity.length > 4000) this.activity.splice(0, this.activity.length - 3000);
  }

  // Runs an action against the host; a lost connection becomes the offline state, other errors a dialog.
  // False when it failed.
  async run(failTitle: string, action: () => Promise<unknown>): Promise<boolean> {
    try {
      await action();
      return true;
    } catch (e) {
      if (isOffline(e)) {
        this.offline = errorText(e);
        this.changed();
        await ask({ title: failTitle, message: `${this.hostName} cannot be reached: ${errorText(e)}` });
      } else await ask({ title: failTitle, message: errorText(e) });
      return false;
    }
  }

  // Disables the action buttons while it runs, then refreshes
  private async busy(action: () => Promise<void>): Promise<void> {
    this.uiBusy = true;
    this.changed();
    try { await action(); } finally {
      this.uiBusy = false;
      await this.refresh(false);
    }
  }

  // Someone new asks for the mods: the taskbar flashes, also when the window is on another tab
  private noticeModRequests(status: HostStatus): void {
    const now = status.modRequests ?? [];
    const fresh = now.find((r) => !this.seenModRequests.has(r.user));
    this.seenModRequests = new Set(now.map((r) => r.user));
    if (fresh == null) return;
    this.statusText = `${fresh.name} asks for the mods. See the Mods tab.`;
    void api.flash();
  }

  // ---------- Start ----------

  async start(): Promise<void> {
    this.info = await api.appInfo();
    this.remote = await api.remote();
    on('remote-changed', () => void this.refreshRemote());
    on('access-request', (r) => {
      this.setStatus(`${r.who} asks for access. See the Remote tab, or: fk approve ${r.id}`);
      void api.flash();
    });
    on('app-update', (u) => { this.update = u; this.changed(); });
    on('close-requested', () => void this.close());
    const last = this.remote.servers.find((s) => s.hash === this.remote!.lastServer);
    await this.switchHost(last?.hash ?? null, false);
    setInterval(() => void this.refresh(true), 2000);
    // The pairing countdown and connected devices on the Remote tab
    setInterval(() => { if (this.tab === 'remote' || this.remote?.pairingCode != null) void this.refreshRemote(); }, 1000);
    void this.checkFirewall();
  }

  async refreshRemote(): Promise<void> {
    try {
      this.remote = await api.remote();
      this.changed();
    } catch { /* next time */ }
  }

  // ---------- Switching between this PC and a paired one ----------

  async switchHost(key: HostKey, askToSave = true): Promise<void> {
    if (askToSave && this.dirty && await ask({ title: 'Unsaved changes', message: 'Some server settings have not been saved yet.', primary: 'Save', secondary: "Don't save" })) {
      if (!await this.saveConfig()) return;
    }
    this.key = key;
    void api.setLastServer(key);
    const server = this.remote?.servers.find((s) => s.hash === key);
    this.hostName = server?.name ?? 'This PC';
    this.status = null;
    this.offline = null;
    this.lastState = null;
    this.config = null;
    this.configStamp = 0;
    this.dirty = false;
    this.activity = [];
    this.activitySeq = 0;
    this.serverLog = '';
    this.serverLogLength = -1;
    this.backups = [];
    this.selectedBackup = null;
    this.mods = null;
    this.modsError = null;
    this.modsUnsupported = false;
    this.editors++;
    if (key != null) this.log(`Managing the server on ${this.hostName}. Its Activity follows below.`);
    await this.refresh(false, true);
  }

  // ---------- Status ----------

  // Every 2 seconds, and right after an action. full: also settings, config and backups (after switching host).
  async refresh(skipIfBusy: boolean, full = false): Promise<void> {
    if (this.refreshing) {
      if (skipIfBusy) return;
      while (this.refreshing) await sleep(50);
    }
    this.refreshing = true;
    const key = this.key;
    try {
      const wasOffline = this.offline != null || this.status == null;
      const status = await this.call('status');
      if (key !== this.key) return;
      this.status = status;
      this.offline = null;
      this.noticeModRequests(status);
      if (wasOffline && this.isRemote) this.log(`Connected to ${this.hostName}.`);
      if (full || wasOffline) {
        this.pc = { ...DefaultPcSettings, ...await this.call('settings') }; // an older Flamekeeper there lacks newer keys
        if (!this.dirty) await this.loadConfig();
        await this.refreshBackups();
      } else if (!this.dirty && status.configStamp !== this.configStamp) {
        const had = this.config != null;
        await this.loadConfig();
        if (had) this.log('enshrouded_server.json was changed outside this window (the server rewrites it on start) and has been reloaded.');
      }
      await this.pullActivity();
      if (this.logTab === 'server') await this.refreshServerLog();
      if (this.tab === 'mods') await this.refreshMods();
      if (this.lastState === 'running' && status.state === 'stopped' && !this.uiBusy) this.statusText = 'The server stopped. See Activity.';
      // The start message is done once the server runs, also when the start call ended after this state came in
      if (status.state === 'running' && !this.uiBusy && this.statusText.startsWith('Server starting')) this.statusText = 'Server running. It can take a moment before it shows up in the server list.';
      this.lastState = status.state;
    } catch (e) {
      if (key !== this.key) return;
      if (isOffline(e)) {
        if (this.offline == null) this.log(`Lost the connection to ${this.hostName}: ${errorText(e)}`);
        this.offline = errorText(e);
      } else this.statusText = errorText(e);
    } finally {
      this.refreshing = false;
      this.changed();
    }
  }

  private async pullActivity(): Promise<void> {
    let chunk = await this.call('activity', this.activitySeq);
    if (chunk.last < this.activitySeq) {
      // The other Flamekeeper restarted: its numbering began again
      this.activitySeq = 0;
      chunk = await this.call('activity', 0);
    }
    this.activitySeq = chunk.last;
    if (chunk.lines.length === 0) return;
    this.activity.push(...chunk.lines);
    this.trimActivity();
  }

  async refreshServerLog(): Promise<void> {
    if (!this.online) return;
    const tail = await this.call('serverLog', this.serverLogLength);
    this.serverLogLength = tail.length;
    if (tail.text == null) return;
    this.serverLog = tail.path != null ? `== ${tail.path}${this.isRemote ? ` on ${this.status!.machine}` : ''} ==\n${tail.text}` : tail.text;
  }

  async setLogTab(tab: 'activity' | 'server'): Promise<void> {
    this.logTab = tab;
    this.serverLogLength = -1;
    this.changed();
    if (tab === 'server') {
      try { await this.refreshServerLog(); } catch (e) { this.serverLog = errorText(e); }
      this.changed();
    }
  }

  clearLog(): void {
    if (this.logTab === 'activity') {
      this.activity = [];
      this.changed();
    }
  }

  setTab(tab: Tab): void {
    this.tab = tab;
    this.changed();
    if (tab === 'backups') void this.run('Could not list the backups', () => this.refreshBackups());
    if (tab === 'mods') void this.run('Could not list the mods', () => this.refreshMods());
    if (tab === 'remote') { void this.refreshRemote(); void this.checkFirewall(); }
  }

  // ---------- Config loading and saving ----------

  async loadConfig(): Promise<void> {
    const file = await this.call('config');
    this.config = null;
    this.configStamp = file.stamp;
    if (file.error != null) this.statusText = file.error;
    if (file.json != null) {
      try { this.config = parseConfig(file.json); } catch (e) { this.statusText = `Could not read enshrouded_server.json: ${errorText(e)}`; }
    }
    this.savedJson = this.config != null ? JSON.stringify(this.config) : '';
    this.dirty = false;
    this.editors++;
    this.changed();
  }

  markDirty(): void {
    this.dirty = this.config != null && JSON.stringify(this.config) !== this.savedJson;
    this.changed();
  }

  async saveConfig(): Promise<boolean> {
    const config = this.config;
    if (config == null) return false;
    const problems = groupProblems(config);
    if (problems.length > 0 && !await ask({ title: 'Check the groups', message: 'Are you sure you want to save like this?', details: problems, primary: 'Save anyway', secondary: 'Back' }))
      return false;
    let saved = false;
    await this.run('Save failed', async () => {
      const json = toJson(config);
      let result = await this.call('saveConfig', json, this.configStamp, false);
      if (result.conflict) {
        if (!await ask({
          title: 'Changed elsewhere',
          message: 'enshrouded_server.json was changed after it was loaded here (by the server on its start, or from another PC).',
          details: ['Overwrite: your version replaces it.', 'Back: keep editing; Undo loads the current file.'],
          primary: 'Overwrite', secondary: 'Back',
        })) return;
        result = await this.call('saveConfig', json, this.configStamp, true);
      }
      this.configStamp = result.stamp;
      this.savedJson = JSON.stringify(config);
      this.dirty = false;
      this.statusText = this.running ? 'Saved. Restart the server to apply the changes.' : 'Saved.';
      saved = true;
    });
    this.changed();
    return saved;
  }

  async revert(): Promise<void> {
    if (this.config == null) return;
    // Loads the current file, which may be newer than the one the edits started from
    if (await this.run('Undo failed', () => this.loadConfig())) this.setStatus('Changes undone.');
  }

  async createConfig(): Promise<void> {
    if (!this.hasServerDir) return;
    if (!await this.run('Could not create the file', () => this.call('createConfig'))) return;
    await this.run('Could not load the file', () => this.loadConfig());
    this.tab = 'access';
    this.setStatus('Default file created. Check the passwords under Access.');
  }

  // ---------- Start / stop ----------

  async startServer(): Promise<void> {
    if (!this.installed || this.running) return;
    if (this.dirty && await ask({ title: 'Save first?', message: 'There are unsaved changes. Save them before the server starts?', primary: 'Save and start', secondary: 'Start without' })) {
      if (!await this.saveConfig()) return;
    }
    const problems = this.config != null ? refusals(this.config) : [];
    if (problems.length > 0 && !await ask({ title: 'The server will not start', message: 'enshrouded_server.json has values the server refuses; it would stop right away.', details: problems, primary: 'Start anyway', secondary: 'Back' }))
      return;
    await this.busy(async () => {
      this.setStatus('Server starting...');
      if (await this.run('Start failed', () => this.call('startServer'))) this.statusText = 'Server starting. It takes a moment before it shows up in the server list.';
    });
  }

  // The Stop button: with Discord on, first how long the server stays down (and whether to stop later, with warnings)
  async stopAsking(): Promise<void> {
    if (!this.running) return;
    if (!this.discord.ready) {
      await this.stopServer();
      return;
    }
    const minutes = (v: string) => (v.trim().length === 0 ? null : Number(v.trim()));
    const values = await form({
      title: 'Stop the server',
      message: 'Players see this in Discord. Leave a field empty to skip it.',
      fields: [
        { label: 'Back in (minutes)', value: '', hint: 'Empty: no estimate. For example 15, or 120 for two hours.' },
        { label: 'Stop in (minutes)', value: '', hint: 'Empty: now. Otherwise Discord gets warnings before it stops.' },
      ],
      primary: 'Stop',
      check: (v) => {
        const back = minutes(v[0]!), later = minutes(v[1]!);
        if (back != null && (!Number.isInteger(back) || back < 1 || back > 10080)) return 'Back in: a whole number of minutes, 1 to 10080 (7 days).';
        if (later != null && (!Number.isInteger(later) || later < 1 || later > 1440)) return 'Stop in: a whole number of minutes, 1 to 1440.';
        return null;
      },
    });
    if (values == null) return;
    const back = minutes(values[0]!), later = minutes(values[1]!);
    if (later != null) {
      if (await this.run('Could not plan the stop', () => this.call('scheduleServer', 'stop', later, back))) this.setStatus(`Stop planned in ${later} min; Discord gets warnings.`);
      await this.refresh(false);
      return;
    }
    await this.stopServer(back);
  }

  async planRestart(): Promise<void> {
    if (!this.running) return;
    const values = await form({
      title: 'Plan a restart',
      message: 'Discord gets a message now and warnings at 30, 15, 5 and 1 minute before it.',
      fields: [{ label: 'Restart in (minutes)', value: '10' }],
      primary: 'Plan',
      check: (v) => (/^\d+$/.test(v[0]!.trim()) && Number(v[0]) >= 1 && Number(v[0]) <= 1440 ? null : 'A whole number of minutes, 1 to 1440.'),
    });
    if (values == null) return;
    if (await this.run('Could not plan the restart', () => this.call('scheduleServer', 'restart', Number(values[0]), null))) this.setStatus(`Restart planned in ${values[0]} min.`);
    await this.refresh(false);
  }

  async cancelSchedule(): Promise<void> {
    if (await this.run('Could not cancel', () => this.call('cancelSchedule'))) this.setStatus('Planned action cancelled.');
    await this.refresh(false);
  }

  async stopServer(backMinutes: number | null = null): Promise<boolean> {
    if (!this.running) return true;
    let stopped = false;
    await this.busy(async () => {
      this.setStatus('Server stopping...');
      await this.run('Stop failed', async () => {
        let outcome = await this.call('stopServer', false, backMinutes);
        if (outcome === 'notResponding') {
          if (!await ask({ title: 'Server not responding', message: 'The server has not stopped after 30 seconds. Force it to stop? Progress since the last autosave is lost.', primary: 'Force stop', secondary: 'Keep running', danger: true })) {
            this.log('Stop cancelled; the server is still running.');
            this.statusText = 'The server is still running.';
            return;
          }
          outcome = await this.call('stopServer', true, backMinutes);
        }
        stopped = outcome !== 'notResponding';
        if (stopped) this.statusText = 'Server stopped.';
      });
    });
    return stopped;
  }

  async restartServer(): Promise<void> {
    if (await this.stopServer()) await this.startServer();
  }

  // ---------- Players ----------

  // Enshrouded has no kick or admin command: a ban in enshrouded_server.json, applied on the next start, is the
  // only way to get someone out
  async banPlayer(p: PlayerInfo): Promise<void> {
    if (p.steamId == null) {
      await ask({ title: `Ban ${p.name}`, message: `Flamekeeper did not see ${p.name}'s Steam ID in the server log, so it cannot ban them from here. Add the Steam ID under Access > Banned players.` });
      return;
    }
    if (this.dirty) {
      await ask({ title: 'Unsaved changes', message: 'Save or undo the open changes to the server settings first.' });
      return;
    }
    if (!await ask({
      title: `Ban ${p.name}?`,
      message: `Enshrouded has no kick command, so Flamekeeper puts ${p.name} on the ban list in enshrouded_server.json (Steam ID ${p.steamId}).`,
      details: ['The server applies the ban when it starts. A restart disconnects everyone for about a minute.', 'To undo: Access tab > Banned players > Remove, then restart.'],
      primary: 'Ban', secondary: 'Cancel', danger: true,
    })) return;
    if (!await this.run('Could not load the file', () => this.loadConfig()) || this.config == null) return;
    const bans = bannedAccounts(this.config);
    if (!bans.some((b) => String(b) === p.steamId)) bans.push(p.steamId);
    this.markDirty();
    if (!await this.saveConfig()) return;
    this.log(`Banned ${p.name} (Steam ID ${p.steamId}).`);
    this.setStatus(`${p.name} is banned. The ban applies after a restart.`);
    if (this.running && await ask({ title: 'Restart now?', message: `${p.name} stays in the game until the server restarts. Restart now? Everyone is disconnected for about a minute.`, primary: 'Restart now', secondary: 'Later' }))
      await this.restartServer();
  }

  // ---------- SteamCMD ----------

  async updateServer(): Promise<void> {
    if (!this.online || this.status!.serverDir.length === 0) return;
    if (this.running) {
      if (!await ask({ title: 'Server running', message: 'The server has to be off to update. Stop it now and update?', primary: 'Stop and update', secondary: 'Cancel' })) return;
      if (!await this.stopServer()) return;
    }
    await this.runSteamCmd();
  }

  // No server folder yet: the only question is where the server goes, then SteamCMD installs it there
  async installServer(): Promise<void> {
    if (!this.online || this.status!.serverDir.length > 0) return;
    const where = this.isRemote ? ` on ${this.hostName}` : '';
    const values = await form({
      title: 'Install the server',
      message: `Flamekeeper downloads the Enshrouded Dedicated Server (Steam app 2278520) with SteamCMD${where}. Where should the server folder go?`,
      fields: [{ label: 'Server folder', value: this.isRemote ? 'C:\\Program Files (x86)\\Steam\\steamapps\\common\\EnshroudedServer' : this.info?.defaultInstallDir ?? 'C:\\EnshroudedServer', hint: 'A folder that does not exist yet is created.' }],
      primary: 'Install',
      check: (v) => (isFullPath(v[0]!) ? null : 'Type a full path, such as D:\\Games\\EnshroudedServer.'),
    });
    if (values == null) return;
    this.pc.serverDir = values[0]!;
    if (!await this.saveToolSettings()) return;
    this.serverLogLength = -1;
    await this.refresh(false, true);
    await this.runSteamCmd();
  }

  private async runSteamCmd(): Promise<void> {
    this.tab = 'server';
    this.logTab = 'activity';
    await this.busy(async () => {
      try {
        await this.call('updateServer');
        this.statusText = 'Server is up to date.';
      } catch (e) {
        if (isOffline(e)) {
          this.offline = errorText(e);
          this.statusText = `Connection lost during the update; it goes on there. ${errorText(e)}`;
        } else this.statusText = errorText(e);
      }
      if (this.config == null) await this.loadConfig().catch(() => {});
    });
  }

  cancelUpdate = () => this.run('Cancel failed', () => this.call('cancelUpdate'));

  // ---------- Folders ----------

  // A folder dialog on this PC; on another PC a path to type, since this PC cannot browse there
  private async pickFolder(title: string, current: string): Promise<string | null> {
    if (!this.isRemote) return api.pickFolder(title, current);
    const values = await form({
      title: 'Folder on ' + this.hostName,
      message: title + '. Type the path as it is on that PC.',
      fields: [{ label: 'Folder', value: current, hint: 'For example C:\\EnshroudedServer. A folder that does not exist yet is created on install.' }],
      primary: 'Use this folder',
      check: (v) => (isFullPath(v[0]!) ? null : 'Type a full path, such as D:\\Games\\EnshroudedServer.'),
    });
    return values?.[0] ?? null;
  }

  async pickServerDir(): Promise<void> {
    if (!this.online) return;
    if (this.dirty && !await ask({ title: 'Unsaved changes', message: 'There are unsaved changes; they are lost when you choose another folder.', primary: 'Continue', secondary: 'Cancel' })) return;
    const dir = await this.pickFolder('Choose the Enshrouded server folder (with enshrouded_server.exe)', this.status!.serverDir);
    if (dir == null) return;
    this.pc.serverDir = dir;
    if (!await this.saveToolSettings()) return;
    this.serverLogLength = -1;
    this.dirty = false;
    await this.refresh(false, true);
  }

  async pickSteamCmd(): Promise<void> {
    const dir = await this.pickFolder('Choose the SteamCMD folder (with steamcmd.exe, or an empty folder to download it into)', this.status?.steamCmdDir ?? '');
    if (dir == null) return;
    this.pc.steamCmdDir = dir;
    if (await this.saveToolSettings()) this.log(`SteamCMD folder: ${dir}`);
  }

  async pickBackupDir(): Promise<void> {
    const dir = await this.pickFolder('Choose the backup folder', this.status?.backupDir ?? '');
    if (dir == null) return;
    this.pc.backupDir = dir;
    if (await this.saveToolSettings()) await this.refresh(false, true);
  }

  async openPath(p: string): Promise<void> {
    if (this.isRemote || p.length === 0) return;
    const error = await api.openPath(p);
    if (error != null) this.setStatus(error);
  }

  // ---------- Backups ----------

  async refreshBackups(): Promise<void> {
    this.backups = this.online ? await this.call('backups') : [];
    if (this.selectedBackup != null && !this.backups.some((b) => b.name === this.selectedBackup)) this.selectedBackup = null;
    this.changed();
  }

  selectBackup(name: string | null): void {
    this.selectedBackup = name;
    this.changed();
  }

  async backupNow(): Promise<void> {
    await this.busy(async () => {
      this.setStatus('Making backup...');
      if (await this.run('Backup failed', () => this.call('makeBackup', 'manual'))) this.statusText = 'Backup made.';
      await this.refreshBackups().catch(() => {});
    });
  }

  async deleteBackup(b: BackupInfo): Promise<void> {
    if (!await ask({ title: 'Delete backup', message: `${formatDate(b.created, 'long')}\n${b.name}`, primary: 'Delete', secondary: 'Cancel', danger: true })) return;
    await this.run('Delete failed', () => this.call('deleteBackup', b.name));
    await this.run('Could not list the backups', () => this.refreshBackups());
  }

  // One click: stop the server (it saves), back up the current state, put the chosen backup back, start again
  async restoreSelected(): Promise<void> {
    const b = this.backups.find((x) => x.name === this.selectedBackup);
    if (b == null || !this.online) return;
    let withConfig = false;
    if (this.restoreConfig && !await this.run('Restore failed', async () => { withConfig = await this.call('backupHasConfig', b.name); })) return;
    const running = this.running;
    const steps = [
      ...(running ? ['1. The server stops (it saves first; players are disconnected).'] : []),
      `${running ? '2' : '1'}. A backup of the current state is made ("before restore"), so you can always go back.`,
      `${running ? '3' : '2'}. The chosen backup replaces the savegame${withConfig ? ' and enshrouded_server.json' : ''}${this.isRemote ? ` on ${this.status!.machine}` : ''}.`,
      ...(running ? ['4. The server starts again.'] : []),
    ];
    if (withConfig && this.dirty) steps.push('Your unsaved changes to the settings are discarded.');
    if (!await ask({ title: 'Restore backup', message: `Put the world back to ${formatDate(b.created, 'long')}?`, details: steps, primary: 'Restore', secondary: 'Cancel', danger: true }))
      return;

    await this.busy(async () => {
      this.tab = 'backups';
      this.setStatus(running ? 'Stopping the server and restoring...' : 'Restoring...');
      try {
        let result = await this.call('restoreBackup', b.name, withConfig, false);
        if (result.outcome === 'notResponding') {
          if (!await ask({ title: 'Server not responding', message: 'The server has not stopped after 30 seconds, so nothing was restored yet. Force it to stop and restore? Progress since the last autosave is lost.', primary: 'Force stop and restore', secondary: 'Cancel', danger: true })) {
            this.statusText = 'Nothing was restored; the server is still running.';
            return;
          }
          result = await this.call('restoreBackup', b.name, withConfig, true);
        }
        if (result.outcome === 'restored') {
          if (withConfig) await this.loadConfig();
          this.statusText = `Backup from ${formatDate(b.created, 'dayTime')} restored.` + (result.restarted ? ' The server is starting again.' : running ? ' The server did not start again, see Activity.' : ' Start the server to keep playing.');
        }
      } catch (e) {
        if (isOffline(e)) this.offline = errorText(e);
        await ask({ title: 'Restore failed', message: errorText(e), details: ['When a "before restore" backup is in the list, use it to go back.'] });
      }
      this.selectedBackup = null;
      await this.refreshBackups().catch(() => {});
    });
  }

  // ---------- Mods ----------

  // An older Flamekeeper on the managed PC does not know these calls: shown as "update it there", not as an error
  async refreshMods(): Promise<void> {
    if (!this.online) return;
    try {
      this.mods = await this.call('mods');
      this.modsError = null;
      this.modsUnsupported = false;
    } catch (e) {
      if (isOffline(e)) throw e;
      if (/Unknown request/.test(errorText(e))) this.modsUnsupported = true;
      else this.modsError = errorText(e);
    }
    this.changed();
  }

  // Runs one mod change with the buttons off; true when it worked
  private async modAction(failTitle: string, statusText: string, action: () => Promise<unknown>): Promise<boolean> {
    let ok = false;
    await this.busy(async () => {
      if (statusText) this.setStatus(statusText);
      ok = await this.run(failTitle, action);
      await this.refreshMods().catch(() => {});
    });
    return ok;
  }

  // EML's dll is in use while the server runs: stop it for the change and start it again afterwards
  private async whileStopped(title: string, what: string, action: () => Promise<boolean>): Promise<void> {
    const wasRunning = this.running;
    if (wasRunning && !await ask({ title, message: `The server has to be off to ${what}. Stop it now and start it again afterwards? Players are disconnected for about a minute.`, primary: 'Stop and go on', secondary: 'Cancel' }))
      return;
    if (wasRunning && !await this.stopServer()) return;
    if (await action() && wasRunning) await this.startServer();
  }

  async installModLoader(): Promise<void> {
    const m = this.mods;
    if (m == null || !this.hasServerDir) return;
    const update = m.loaderInstalled;
    if (!update && !await ask({
      title: 'Install the mod loader',
      message: `Flamekeeper downloads EML${m.loaderLatest != null ? ' ' + m.loaderLatest : ''} (Enshrouded Mod Loader) into the server folder${this.isRemote ? ` on ${this.hostName}` : ''}. With it the server loads the mods you add here.`,
      details: [
        'EML is made by the community (github.com/Brabb3l/kfc-parser), not by Keen Games. A game update can break mods until they are updated.',
        'A backup of the world is made before every mod change. Turn off mods takes EML out again and repairs the game files.',
        "Most mods only change the server. A mod that changes what players see also needs EML and the mod on each player's PC.",
      ],
      primary: 'Install', secondary: 'Cancel',
    })) return;
    await this.whileStopped(update ? 'Update EML' : 'Install EML', update ? 'update EML' : 'install EML', () =>
      this.modAction(update ? 'EML update failed' : 'EML install failed', 'Downloading EML...', async () => {
        const version = await this.call('installModLoader');
        this.statusText = `EML ${version} is installed.` + (m.mods.some((x) => x.enabled) ? '' : ' Add mods below.');
      }));
  }

  async turnOffMods(): Promise<void> {
    if (this.mods == null) return;
    if (!await ask({
      title: 'Turn off mods',
      message: 'Back to a server without mods:',
      details: [
        '1. A backup of the world is made.',
        '2. EML (dbghelp.dll) is removed; every mod is switched off but kept, so you can switch it on again later.',
        '3. SteamCMD checks the game files and repairs what EML changed. This takes a few minutes.',
        'A world played with mods may still have things from them in it.',
      ],
      primary: 'Turn off mods', secondary: 'Cancel', danger: true,
    })) return;
    await this.whileStopped('Turn off mods', 'turn off mods', () =>
      this.modAction('Turning off mods failed', 'Turning off mods; SteamCMD checks the game files (see Activity on the Server tab)...', async () => {
        await this.call('turnOffMods');
        this.statusText = 'Mods are off. The server runs without EML.';
      }));
  }

  async setModEnabled(m: ModInfo, on: boolean): Promise<void> {
    if (await this.modAction('Could not switch the mod', '', () => this.call('setModEnabled', m.file, on)))
      this.statusText = `${m.name} is ${on ? 'on' : 'off'}.` + (this.running ? ' It applies when the server restarts.' : '');
    this.changed();
  }

  async removeMod(m: ModInfo): Promise<void> {
    if (!await ask({ title: 'Remove mod', message: `Remove ${m.name}${m.version != null ? ' ' + m.version : ''} from the server folder?`, details: [`${m.file} is deleted. To only stop using it, switch it off instead.`], primary: 'Remove', secondary: 'Cancel', danger: true }))
      return;
    if (await this.modAction('Could not remove the mod', '', () => this.call('removeMod', m.file)))
      this.statusText = `${m.name} removed.` + (this.running && m.enabled ? ' It is gone from the server after a restart.' : '');
    this.changed();
  }

  async setTweak(id: TweakId, value: number): Promise<void> {
    const name = Tweaks.find((t) => t.id === id)!.name;
    if (await this.modAction(`Could not change ${name}`, '', () => this.call('setTweak', id, value)))
      this.statusText = (value === 1 ? `${name} is off.` : `${name}: ${value}x.`) + (this.running ? ' It applies when the server restarts.' : '');
    this.changed();
  }


  async setModPlayersToo(m: ModInfo, on: boolean): Promise<void> {
    await this.run('Could not save it', () => this.call('setModPlayersToo', m.file, on));
    await this.refreshMods().catch(() => {});
  }

  // The zip of all switched on mods, from the server's PC in chunks; the browser's download asks where to save it
  async zipMods(): Promise<void> {
    await this.busy(async () => {
      await this.run('Could not zip the mods', async () => {
        const parts: Uint8Array<ArrayBuffer>[] = [];
        let offset = 0, size = 0, name = '';
        do {
          this.setStatus(size > ModChunk ? `Zipping the mods (${Math.round((offset / size) * 100)}%)...` : 'Zipping the mods...');
          const chunk = await this.call('modPackChunk', offset);
          const bytes = Uint8Array.from(atob(chunk.data), (ch) => ch.charCodeAt(0));
          parts.push(bytes);
          offset += bytes.length;
          ({ size, name } = chunk);
        } while (offset < size);
        const url = URL.createObjectURL(new Blob(parts, { type: 'application/zip' }));
        const link = document.createElement('a');
        link.href = url;
        link.download = name;
        link.click();
        setTimeout(() => URL.revokeObjectURL(url), 60_000);
        this.statusText = 'Mods zipped.';
      });
    });
  }

  async answerModRequest(user: string, approve: boolean): Promise<void> {
    await this.busy(async () => {
      this.setStatus(approve ? 'Sending the mods...' : '');
      if (await this.run(approve ? 'Could not send the mods' : 'Could not deny the request', () => this.call('answerModRequest', user, approve)))
        this.statusText = approve ? 'Mods sent by Discord DM.' : 'Request denied.';
      else this.statusText = '';
    });
  }

  // Zips (from the file picker or dropped on the tab) go to the server's PC in chunks, also to a PC on the network
  async addModFiles(files: File[]): Promise<void> {
    if (!this.hasServerDir) return;
    const zips = files.filter((f) => f.name.toLowerCase().endsWith('.zip'));
    if (zips.length < files.length) {
      await ask({ title: 'Only zip files', message: 'Add mods as .zip files, the way they come from Nexus Mods. To add a mod folder, zip it first (the folder with mod.json in it, or the files with mod.json at the top).' });
      if (zips.length === 0) return;
    }
    const added: string[] = [], replaced: string[] = [];
    await this.busy(async () => {
      for (const file of zips) {
        const ok = await this.run(`Could not add ${file.name}`, async () => {
          const upload = crypto.randomUUID().replace(/-/g, '');
          for (let offset = 0; ; offset += ModChunk) {
            const last = offset + ModChunk >= file.size;
            this.setStatus(`Adding ${file.name}` + (file.size > ModChunk ? ` (${Math.round((offset / file.size) * 100)}%)` : '') + '...');
            const result = await this.call('uploadMod', upload, file.name, offset, await toBase64(file.slice(offset, offset + ModChunk)), last);
            if (last) {
              added.push(...(result?.added ?? []));
              replaced.push(...(result?.replaced ?? []));
              break;
            }
          }
        });
        if (!ok) break;
      }
      this.statusText = added.length === 0 ? '' : `Added: ${added.join(', ')}.` + (replaced.length > 0 ? ` Replaces ${replaced.join(', ')}.` : '') + (this.running ? ' It loads when the server restarts.' : '');
      await this.refreshMods().catch(() => {});
    });
  }

  // ---------- Tool settings ----------

  // The settings live on the PC with the server, so they go through the host
  async saveToolSettings(): Promise<boolean> {
    if (!this.online) {
      this.setStatus('Not connected; the setting was not saved.');
      return false;
    }
    const ok = await this.run('Could not save the setting', () => this.call('saveSettings', this.pc));
    this.changed();
    return ok;
  }

  // A new webhook gets a test message first; only one that works is saved. Empty turns Discord off.
  async setDiscordWebhook(url: string): Promise<boolean> {
    url = url.trim();
    if (url === this.pc.discordWebhook) return true;
    if (url.length > 0) {
      this.setStatus('Sending a test message to Discord...');
      if (!await this.run('Discord test failed', () => this.call('testDiscord', url))) return false;
    }
    await this.setToolSetting('discordWebhook', url);
    this.setStatus(url.length > 0 ? 'Test message sent. Server events now go to that Discord channel.' : 'Discord messages are off.');
    return true;
  }

  // A new bot token is checked with Discord first; only one that works is saved. Empty turns the bot off.
  async setDiscordBot(token: string): Promise<boolean> {
    token = token.trim();
    if (token === this.pc.discordBot) return true;
    let name = '';
    if (token.length > 0) {
      this.setStatus('Checking the bot token with Discord...');
      if (!await this.run('Bot token not accepted', async () => { name = await this.call('testDiscordBot', token); })) return false;
    }
    await this.setToolSetting('discordBot', token);
    this.setStatus(token.length > 0 ? `Bot ${name} saved. It answers !settings, !players, !mods and !power in Discord.` : 'Discord bot is off.');
    return true;
  }

  // Switching between webhook and bot says what stops working (and what comes) before it switches
  async setDiscordMode(mode: DiscordMode): Promise<void> {
    const from = discordModeOf(this.pc);
    if (mode === from) return;
    const botReady = this.pc.discordBot.length > 0 && this.pc.discordChannel.length > 0;
    const details = mode === 'webhook'
      ? [
        ...BotOnly.map((f) => `Stops: ${f}`),
        'The status message stays in the channel with a note that it is no longer updated, and is unpinned.',
        ...(this.discord.recent.length > 0 ? ['The recent Server Messages the bot sent can no longer be deleted from here.'] : []),
        ...(this.pc.discordWebhook.length === 0 ? ['There is no webhook yet: nothing is posted until you paste one below.'] : []),
        `Keeps working: ${BothModes.join('; ')}.`,
      ]
      : [
        ...BotOnly.map((f) => `Comes: ${f}`),
        ...(this.discord.recent.length > 0 ? ['The recent Server Messages the webhook sent can no longer be deleted from here.'] : []),
        ...(!botReady ? ['There is no bot yet: nothing is posted until you set up the bot below (token and channel).'] : []),
      ];
    if (!await ask({
      title: mode === 'webhook' ? 'Switch to the webhook?' : 'Switch to the bot?',
      message: mode === 'webhook' ? 'A webhook can only post. This is what changes:' : 'The bot posts everything and can also read the channel. This is what changes:',
      details, primary: 'Switch', secondary: 'Cancel', danger: mode === 'webhook',
    })) return;
    await this.setToolSetting('discordMode', mode);
    this.discordRoles = null;
    this.setStatus(mode === 'bot' ? 'Discord now goes through the bot.' : 'Discord now goes through the webhook.');
    await this.refresh(false);
  }

  // Token and channel are checked together (a test message in the channel) and saved together
  async setDiscordBotChannel(token: string, channel: string): Promise<boolean> {
    token = token.trim();
    channel = channel.trim();
    if (token.length === 0) {
      this.pc = { ...this.pc, discordBot: '', discordChannel: channel };
      this.changed();
      await this.saveToolSettings();
      this.setStatus('Bot token removed: nothing goes to Discord until there is one again.');
      return true;
    }
    let found: { bot: string; channel: string; where: string } | null = null;
    this.setStatus('Checking the bot with Discord...');
    if (!await this.run('Bot not working', async () => { found = await this.call('testDiscordChannel', token, channel); })) return false;
    const f = found!;
    this.pc = { ...this.pc, discordBot: token, discordChannel: f.channel };
    this.changed();
    await this.saveToolSettings();
    this.discordRoles = null;
    this.setStatus(`Bot ${f.bot} posts in ${f.where}. A test message is there now.`);
    return true;
  }

  // Silent when it fails: the window then offers the channel ID field, and Test and save tells what is wrong
  async loadDiscordChannels(token: string): Promise<void> {
    try { this.discordChannels = await this.call('discordChannels', token); } catch { this.discordChannels = null; }
    this.changed();
  }

  async loadDiscordRoles(): Promise<void> {
    if (this.discord.mode !== 'bot' || !this.discord.ready) return;
    await this.run('Could not get the Discord roles', async () => { this.discordRoles = await this.call('discordRoles'); });
    this.changed();
  }

  async deleteDiscordMessage(id: string): Promise<void> {
    if (!await ask({ title: 'Delete from Discord?', message: 'The message disappears from the Discord channel.', primary: 'Delete', secondary: 'Cancel', danger: true })) return;
    if (await this.run('Could not delete', () => this.call('deleteDiscordMessage', id))) this.setStatus('Message deleted from Discord.');
    await this.refresh(false);
  }

  async pinDiscordMessage(id: string, pin: boolean): Promise<void> {
    if (await this.run(pin ? 'Could not pin' : 'Could not unpin', () => this.call('pinDiscordMessage', id, pin))) this.setStatus(pin ? 'Message pinned in Discord.' : 'Message unpinned.');
    await this.refresh(false);
  }

  // The server PC refuses names (Discord cannot ping by name) and writes IDs in Discord's own form
  async setDiscordPing(text: string): Promise<void> {
    const before = this.pc.discordPing;
    if (text.trim() === before) return;
    this.pc = { ...this.pc, discordPing: text.trim() };
    if (await this.saveToolSettings()) this.pc = { ...DefaultPcSettings, ...await this.call('settings') };
    else this.pc = { ...this.pc, discordPing: before };
    this.changed();
  }

  // Own jokes for one milestone or for leaving, one per line; the server PC refuses ones that are too long
  async setOwnJokes(hours: JokeKind, text: string): Promise<void> {
    const jokes = parseJokes(this.pc.discordJokes);
    let lines: string[];
    try { lines = cleanLines(text.split('\n')); } catch (e) {
      await ask({ title: 'Own jokes', message: errorText(e) });
      return;
    }
    if (lines.join('\n') === jokes[hours].join('\n')) return;
    jokes[hours] = lines;
    await this.setToolSetting('discordJokes', jokesJson(jokes));
    this.setStatus(`${lines.length} own joke${lines.length === 1 ? '' : 's'} for ${hours === 'leave' ? 'leaving' : `${hours} hours`} saved.`);
  }

  async sendDiscordMessage(text: string, options: MessageOptions): Promise<boolean> {
    const ok = await this.run('Message not sent', () => this.call('discordMessage', text, options));
    if (ok) this.setStatus('Server message posted in Discord.');
    await this.refresh(false);
    return ok;
  }

  async setToolSetting<K extends keyof PcSettings>(key: K, value: PcSettings[K]): Promise<void> {
    this.pc = { ...this.pc, [key]: value };
    this.changed();
    await this.saveToolSettings();
  }

  // ---------- Remote: this PC as server ----------

  async setHosting(on: boolean): Promise<void> {
    try { this.remote = await api.setHosting(on); } catch (e) {
      await ask({ title: 'Remote access', message: errorText(e) });
      await this.refreshRemote();
    }
    this.changed();
  }

  async setPort(text: string): Promise<void> {
    const port = Number(text);
    if (!Number.isInteger(port) || port < 1024 || port > 65535) {
      this.setStatus('The port must be a number from 1024 to 65535.');
      return;
    }
    if (port === this.remote?.port) return;
    try { this.remote = await api.setPort(port); } catch (e) { await ask({ title: 'Remote access', message: errorText(e) }); }
    this.changed();
    void this.checkFirewall();
  }

  async pairDevice(): Promise<void> {
    try { this.remote = await api.openPairing(); } catch (e) { this.setStatus(errorText(e)); }
    this.changed();
  }

  async cancelPairing(): Promise<void> {
    this.remote = await api.cancelPairing();
    this.changed();
  }

  async checkFirewall(): Promise<void> {
    try { this.firewallOk = await api.firewallOk(); } catch { this.firewallOk = false; }
    this.changed();
  }

  async addFirewall(): Promise<void> {
    this.setStatus('Adding firewall rules...');
    const ok = await api.addFirewallRules().catch(() => false);
    this.firewallOk = ok;
    const port = this.remote?.port ?? 15700;
    const query = (this.isRemote ? null : this.status?.queryPort) ?? 15637;
    if (ok) {
      this.setStatus('Firewall rules are in place.');
      await ask({ title: 'Firewall rules added', message: `Windows Firewall on ${this.info?.machine} now allows:`, details: [
        `TCP ${port}: remote access from other PCs (private networks and Tailscale)`,
        `UDP ${query - 1}-${query}: players joining the Enshrouded server`,
      ] });
    } else {
      this.setStatus('The firewall rules were not added.');
      await ask({ title: 'Firewall rules not added', message: 'The admin prompt was declined, or netsh could not add the rules. Try again and click Yes in the Windows prompt.' });
    }
  }

  async setAutostart(on: boolean): Promise<void> {
    try {
      await api.setAutostart(on);
      this.setStatus(on ? 'Flamekeeper starts minimised when you log on to Windows.' : 'Flamekeeper no longer starts with Windows.');
    } catch (e) { this.setStatus(errorText(e)); }
    await this.refreshRemote();
  }

  async addFkToPath(): Promise<void> {
    try {
      await api.addFkToPath();
      this.setStatus('Added. Open a new PowerShell window and type: fk');
    } catch (e) { this.setStatus(`Could not change PATH: ${errorText(e)}`); }
    await this.refreshRemote();
  }

  async approve(id: number): Promise<void> {
    const r = this.remote?.requests.find((x) => x.id === id);
    if (r == null) return;
    if (!await ask({
      title: `Let ${r.name} in?`,
      message: `${r.who} can then start, stop, update and configure this server from ${r.address}.`,
      details: [`Check code: ${r.match}`, 'Their screen shows a check code too. Only approve when it is the same (ask them, e.g. by chat).'],
      primary: 'Approve', secondary: 'Cancel',
    })) return;
    if (!await api.decide(id, true)) this.setStatus('That request is no longer open.');
    await this.refreshRemote();
  }

  async deny(id: number): Promise<void> {
    await api.decide(id, false);
    await this.refreshRemote();
  }

  async revoke(hash: string): Promise<void> {
    const c = this.remote?.clients.find((x) => x.hash === hash);
    if (c == null) return;
    if (!await ask({ title: 'Remove device', message: `${c.who} can then no longer manage this server${c.connectedFrom.length > 0 ? ' and is disconnected right away' : ''}. Pair it again to undo.`, primary: 'Remove', secondary: 'Cancel', danger: true }))
      return;
    await api.revoke(hash);
    await this.refreshRemote();
  }

  // ---------- Remote: managing another PC ----------

  async addServer(): Promise<void> {
    const values = await form({
      title: 'Add a PC',
      message: "On the PC with the server: open Flamekeeper, Remote tab, turn on Remote access and click 'Pair a device'. Then fill in what it shows.",
      fields: [
        { label: 'Your name', value: this.remote?.myName ?? '', hint: 'Shown on the server PC, so its owner sees who manages it.' },
        { label: 'PC name or IP address', value: this.remote?.lastPairHost ?? '', hint: 'For example 192.168.1.20 or GAME-PC.' },
        { label: 'Port', value: '15700' },
        { label: 'Pairing code (optional)', value: '', hint: "Shown on that PC after 'Pair a device'. Leave empty to send an access request; the owner approves it there." },
      ],
      primary: 'Pair',
      check: (v) => v[0]!.length < 2 ? 'Fill in your name or nickname.'
        : v[0]!.length > 40 ? 'Keep the name under 40 characters.'
        : v[1]!.length === 0 ? 'Fill in the PC name or IP address.'
        : !/^\d+$/.test(v[2]!) || Number(v[2]) < 1 || Number(v[2]) > 65535 ? 'The port must be a number.'
        : v[3]!.length > 0 && v[3]!.toUpperCase().replace(/[^0-9A-Z]/g, '').length !== 8 ? 'The code has 8 characters (letters and digits). Leave it empty to send a request.'
        : null,
    });
    if (values == null) return;
    const [name, host, port, code] = values as [string, string, string, string];
    this.setStatus(`Pairing with ${host}...`);
    try {
      const server = code.length > 0 ? await api.pair(host, Number(port), code, name) : await this.requestAccess(host, Number(port), name);
      if (server == null) {
        this.setStatus('Request cancelled.');
        return;
      }
      this.remote = await api.remote();
      this.setStatus(`Paired with ${server.name}.`);
      await this.switchHost(server.hash, true);
      this.setTab('server');
    } catch (e) {
      const code = (e as { code?: string }).code;
      const message = errorText(e);
      this.setStatus('Pairing failed.');
      if (/denied the request/.test(message)) await ask({ title: 'Request denied', message });
      else if (/Wrong code/.test(message)) await ask({ title: 'Pairing failed', message: "The code is not right. Check it on the other PC. After 5 wrong tries pairing closes there; click 'Pair a device' again for a new code." });
      else await ask({ title: code === 'offline' ? 'Cannot reach that PC' : 'Pairing failed', message });
    }
  }

  // Sends an access request and waits in a dialog until the owner decides; null when cancelled here
  private async requestAccess(host: string, port: number, name: string) {
    const waiting = wait('Waiting for approval', `Asking ${host} for access...`);
    const off = on('access-pending', ({ serverName, match }) => waiting.update(
      `Asked ${serverName} for access as ${name}. Its owner approves it in Flamekeeper (Remote tab) or with: fk approve. Tell them this check code, they see the same one:`,
      match));
    void waiting.cancelled.then(() => api.cancelRequest());
    try {
      return await api.requestAccess(host, port, name);
    } finally {
      off();
      waiting.finish();
    }
  }

  async forgetServer(hash: string): Promise<void> {
    const s = this.remote?.servers.find((x) => x.hash === hash);
    if (s == null) return;
    if (!await ask({ title: 'Forget PC', message: `Forget ${s.name}? To manage it again, pair it again.`, primary: 'Forget', secondary: 'Cancel', danger: true })) return;
    if (this.key === hash) await this.switchHost(null);
    await api.forgetServer(hash);
    await this.refreshRemote();
  }

  // ---------- Documentation, sharing, about ----------

  openDocs(): void {
    window.open(Links.docs); // the main process opens http(s) links in the browser
  }

  async shareLink(): Promise<void> {
    await api.copyText(Links.page);
    this.setStatus(`Download link copied: ${Links.page}`);
  }

  async about(): Promise<void> {
    const copy = await ask({
      title: 'About Flamekeeper',
      message: `Flamekeeper ${this.info?.version ?? ''}: manage an Enshrouded dedicated server on Windows. Settings, start and stop, backups, SteamCMD updates, mods, Discord messages and managing it from another PC.`,
      details: [
        'Free and open source (MIT license). Comes without any warranty: use it at your own risk.',
        `Download and documentation: ${Links.page}`,
        'Not made by or affiliated with Keen Games. Enshrouded is a trademark of Keen Games GmbH.',
      ],
      primary: 'Copy download link', secondary: 'Close',
    });
    if (copy) await this.shareLink();
  }

  // ---------- Flamekeeper updates ----------

  async installUpdate(): Promise<void> {
    if (!await this.confirmLeave('Update Flamekeeper')) return;
    this.setStatus('Downloading the Flamekeeper update...');
    try { await api.installUpdate(); } catch (e) { await ask({ title: 'Update failed', message: errorText(e) }); }
  }

  // The Flamekeeper on the managed PC updates itself; the server there keeps running
  async installRemoteUpdate(): Promise<void> {
    const version = this.status?.appUpdate.version;
    if (!await ask({ title: `Update Flamekeeper on ${this.hostName}`, message: `Flamekeeper ${version} is installed on ${this.hostName} and restarts there. The Enshrouded server keeps running; this window reconnects by itself.`, primary: 'Update', secondary: 'Cancel' }))
      return;
    if (await this.run('Update failed', () => this.call('installAppUpdate'))) this.setStatus(`Flamekeeper on ${this.hostName} is updating...`);
  }

  async checkForUpdate(): Promise<void> {
    this.update = await api.checkForUpdate();
    this.setStatus(this.update.state === 'available' ? `Flamekeeper ${this.update.version} is available.`
      : this.update.state === 'none' ? `Flamekeeper ${this.update.current} is the newest version.`
      : this.update.state === 'error' ? this.update.error ?? 'Could not check for updates.'
      : this.update.state === 'disabled' ? 'Updates only work in the installed Flamekeeper.' : '');
  }

  // ---------- Closing ----------

  // Unsaved changes and a running update get a question; true when it is fine to go
  private async confirmLeave(title: string): Promise<boolean> {
    if (!this.isRemote && this.status?.state === 'updating') {
      if (!await ask({ title: 'Update running', message: 'SteamCMD is still busy. Cancel it and go on?', primary: 'Cancel update and go on', secondary: 'Back', danger: true })) return false;
      await this.call('cancelUpdate').catch(() => {});
    }
    if (this.dirty && await ask({ title, message: 'Some server settings have not been saved yet.', primary: 'Save', secondary: "Don't save" })) {
      if (!await this.saveConfig()) return false;
    }
    return true;
  }

  private async close(): Promise<void> {
    if (this.closing) return;
    this.closing = true;
    try {
      if (!await this.confirmLeave('Unsaved changes')) return;
      if (this.remote?.listening) {
        const minimise = await ask({
          title: 'Remote access is on',
          message: 'Other PCs can only manage this server while Flamekeeper runs here. Automatic backups also stop when it closes.',
          primary: 'Minimise instead', secondary: 'Close anyway',
        });
        if (minimise) {
          await api.minimize();
          return;
        }
      }
      await api.quit();
    } finally {
      this.closing = false;
    }
  }
}
