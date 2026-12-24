import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ArchiveRestore, Clock, Download, FolderOpen, Pin, PinOff, Play, RefreshCw, RotateCw, Square, Trash2 } from 'lucide-react';
import { BotOnly, BothModes, DiscordModes, formatDate, formatSpan, isBotToken, prettyHash, type BackupInfo, type SentMessage } from '../shared/types';
import { MilestoneHours, parseJokes, type JokeKind } from '../shared/jokes';
import type { Controller } from './controller';
import { Switch } from './Editors';

// The Server, Backups and Remote tabs, and Settings

// ================= Server =================

export function ServerPage({ c }: { c: Controller }) {
  const s = c.online ? c.status! : null;
  const idle = c.idle;
  return (
    <div className="page">
      <div className="two-cards">
        <div className="surface card">
          <span className="label">Status</span>
          <StateText c={c} big />
          <div className="meta">{stateDetail(c)}</div>
          {s?.configExists ? <div className="meta">Connect: {s.localIp}:{s.queryPort} (local network) · forward UDP {s.queryPort} for internet players</div> : null}
          <div className="button-row">
            <button className="btn btn-primary" disabled={!idle || s!.running || !s!.isInstalled} onClick={() => void c.startServer()}><Play size={15} />Start</button>
            <button className="btn btn-danger" disabled={!idle || !s!.running} onClick={() => void c.stopAsking()}><Square size={14} />Stop</button>
            <button className="btn btn-secondary" disabled={!idle || !s!.running} onClick={() => void c.restartServer()}><RotateCw size={15} />Restart</button>
            {c.discord.ready && c.status?.discord != null ? (
              <button className="btn btn-ghost" disabled={!idle || !s!.running || c.discord.scheduled != null} title="Restart in some minutes, with warnings in Discord"
                onClick={() => void c.planRestart()}><Clock size={14} />Later</button>
            ) : null}
          </div>
          <Planned c={c} />
        </div>
        <div className="surface card">
          <span className="label">Installation</span>
          <div className="big">{s?.buildText ?? '...'}</div>
          <div className="meta pre">{s?.installText ?? ''}</div>
          <div className="button-row">
            <button className="btn btn-primary" disabled={!idle || (s?.serverDir.length ?? 0) === 0} onClick={() => void c.updateServer()}>
              <Download size={15} />{s?.isInstalled === false ? 'Install via SteamCMD' : 'Update via SteamCMD'}
            </button>
            {s?.state === 'updating' ? <button className="btn btn-secondary" onClick={() => void c.cancelUpdate()}>Cancel</button> : null}
          </div>
        </div>
      </div>

      {s != null && folderHint(c) ? (
        <div className="surface notice accent section">
          <div className="grow">{folderHint(c)}</div>
          {s.serverDir.length === 0 ? <button className="btn btn-primary" disabled={!idle} onClick={() => void c.installServer()}>Install server</button> : null}
          <button className="btn btn-secondary" onClick={() => c.setTab('settings')}>Settings</button>
        </div>
      ) : null}

      <Players c={c} />

      <MessageCard c={c} />

      <div className="section-row log-tabs">
        <div className="subtabs">
          <button className={'subtab' + (c.logTab === 'activity' ? ' selected' : '')} onClick={() => void c.setLogTab('activity')}>Activity</button>
          <button className={'subtab' + (c.logTab === 'server' ? ' selected' : '')} onClick={() => void c.setLogTab('server')}>Server log</button>
        </div>
        <div className="grow" />
        {c.logTab === 'activity' ? <button className="btn btn-ghost" onClick={() => c.clearLog()}>Clear</button> : null}
      </div>
      <LogBox text={c.logTab === 'activity' ? c.activity.join('\n') : c.serverLog} />
    </div>
  );
}

export function StateText({ c, big }: { c: Controller; big?: boolean }) {
  const { text, tone } = stateOf(c);
  return big ? <div className={'big tone-' + tone}>{text}</div> : (
    <span className="pill"><span className={'dot tone-' + tone} />{text}</span>
  );
}

function stateOf(c: Controller): { text: string; tone: string } {
  if (c.offline != null) return { text: 'Offline', tone: 'muted' };
  const s = c.status;
  if (s == null) return { text: '...', tone: 'muted' };
  switch (s.state) {
    case 'updating': return { text: 'Updating...', tone: 'accent' };
    case 'starting': return { text: 'Starting...', tone: 'accent' };
    case 'stopping': return { text: 'Stopping...', tone: 'accent' };
    case 'running': return { text: 'Running', tone: 'ok' };
    case 'notInstalled': return { text: 'Not installed', tone: 'muted' };
    default: return { text: 'Stopped', tone: 'danger' };
  }
}

function stateDetail(c: Controller): string {
  if (c.offline != null) return `${c.hostName}: ${c.offline} Retrying...`;
  const s = c.status;
  if (s == null) return '';
  let text = s.running && s.startedAt != null
    ? `Running since ${formatDate(s.startedAt, 'time')} (${formatSpan(Date.now() - new Date(s.startedAt).getTime())}) · ${s.memoryMb.toLocaleString('en')} MB memory · PID ${s.pid}`
    : s.running ? `PID ${s.pid}`
    : s.isInstalled ? 'The server is off.' : 'Choose a server folder or install the server.';
  if (c.isRemote) text += ` · on ${s.machine}`;
  return text;
}

// A planned restart or stop, or when a stopped server should be back
function Planned({ c }: { c: Controller }) {
  const d = c.discord;
  if (!c.online) return null;
  if (d.scheduled != null) {
    const left = Math.max(0, Date.parse(d.scheduled.at) - Date.now());
    return (
      <div className="planned">
        <Clock size={14} className="tone-accent" />
        <span className="grow">{d.scheduled.kind === 'restart' ? 'Restart' : 'Stop'} planned at {formatDate(d.scheduled.at, 'time')} (in {formatSpan(left + 30_000)})
          {d.scheduled.backMinutes != null ? `, back about ${formatSpan(d.scheduled.backMinutes * 60_000)} later` : ''}</span>
        <button className="btn btn-ghost" onClick={() => void c.cancelSchedule()}>Cancel</button>
      </div>
    );
  }
  if (d.backAt != null && !c.running) return <div className="meta">Told Discord it is back around {formatDate(d.backAt, 'time')}.</div>;
  return null;
}

function folderHint(c: Controller): string {
  const s = c.online ? c.status! : null;
  if (s == null) return '';
  return s.serverDir.length === 0 ? 'Choose the folder with enshrouded_server.exe, or install the server: you only pick where it goes.'
    : !s.hasServerDir ? 'This folder does not exist yet. Install the server via SteamCMD (button above) to create it.'
    : !s.isInstalled ? 'No enshrouded_server.exe in this folder. Install the server via SteamCMD (button above).'
    : '';
}

function Players({ c }: { c: Controller }) {
  const players = c.running ? [...c.status!.players].sort((a, b) => (a.since ?? '').localeCompare(b.since ?? '')) : [];
  return (
    <>
      <h2 className="h2 section">{players.length > 0 ? `Players online (${players.length})` : 'Players online'}</h2>
      <div className="list">
        {players.map((p) => (
          <div key={p.name} className="item">
            <span className="dot tone-ok" />
            <div className="grow min0">
              <div className="strong">{p.name}</div>
              <div className="meta">
                {p.since != null ? `Online since ${formatDate(p.since, 'time')} (${formatSpan(Date.now() - new Date(p.since).getTime())})` : 'Online'}
                {' · '}{p.steamId != null ? `Steam ID ${p.steamId}` : 'Steam ID not seen in the log'}
              </div>
            </div>
            <button className="btn btn-ghost" onClick={() => void c.banPlayer(p)}>Ban</button>
          </div>
        ))}
        {players.length === 0 ? <div className="meta">{!c.online ? 'Not connected.' : c.status!.running ? 'Nobody is playing right now.' : 'The server is off.'}</div> : null}
      </div>
    </>
  );
}

// A message to the players through the Discord channel, since the game itself cannot show one. With the bot it can
// be a poll (✅ / ❌) or pinned. Only @here is on the card; other pings (@everyone, roles, IDs) are in Settings > Discord.
function MessageCard({ c }: { c: Controller }) {
  const [text, setText] = useState('');
  const [poll, setPoll] = useState(false);
  const [pin, setPin] = useState(false);
  const d = c.discord;
  const bot = d.mode === 'bot' && d.ready;
  if (!c.online || !d.ready) return null;
  const send = async () => {
    if (await c.sendDiscordMessage(text, { poll: bot && poll, pin: bot && pin })) {
      setText('');
      setPoll(false);
      setPin(false);
    }
  };
  const tokens = pingTokens(c.pc.discordPing);
  const here = tokens.includes('@here');
  const others = tokens.filter((t) => t !== '@here').length;
  const toggleHere = (on: boolean) => void c.setDiscordPing((on ? [...tokens, '@here'] : tokens.filter((t) => t !== '@here')).join(' '));
  return (
    <>
      <h2 className="h2 section">Server Message</h2>
      <div className="surface card">
        <textarea className="input" rows={2} placeholder="For example: the server restarts in 5 minutes. Or type !settings, !players, !mods or !power to post that in Discord." value={text} maxLength={4000}
          onChange={(e) => setText(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter' && e.ctrlKey && text.trim()) void send(); }} />
        <div className="inline-row send-row">
          <Switch on={here} label="@here" title={'Ping everyone online in the channel' + (others > 0 ? `. Also pings ${others} more, set in Settings > Discord` : '. More pings: Settings > Discord')} onChange={toggleHere} />
          {bot ? (
            <>
              <Switch on={poll} label="Poll" title="Players click ✅ or ❌ under it; who did shows below" onChange={setPoll} />
              <Switch on={pin} label="Pin it" onChange={setPin} />
            </>
          ) : null}
          <div className="grow" />
          <button className="btn btn-primary" disabled={text.trim().length === 0} onClick={() => void send()}>Send to Discord</button>
        </div>
        {d.recent.length > 0 ? (
          <div className="list recent">
            <span className="label">Recent</span>
            {d.recent.map((m) => <RecentMessage key={m.id} c={c} m={m} bot={bot} />)}
          </div>
        ) : null}
      </div>
    </>
  );
}

function RecentMessage({ c, m, bot }: { c: Controller; m: SentMessage; bot: boolean }) {
  return (
    <div className="item">
      <div className="grow min0">
        <div className="ellipsis">{m.pinned ? '📌 ' : ''}{m.text}</div>
        <div className="meta">
          {formatDate(m.at, 'time')}
          {m.poll != null ? ` · ✅ ${m.poll.yes.length}${m.poll.yes.length > 0 ? ` (${m.poll.yes.join(', ')})` : ''} · ❌ ${m.poll.no.length}${m.poll.no.length > 0 ? ` (${m.poll.no.join(', ')})` : ''}` : ''}
          {!m.manageable ? ' · sent the other way (webhook or bot)' : ''}
        </div>
      </div>
      {bot && m.manageable ? (
        <button className="btn btn-ghost btn-icon" title={m.pinned ? 'Unpin' : 'Pin'} onClick={() => void c.pinDiscordMessage(m.id, !m.pinned)}>{m.pinned ? <PinOff size={15} /> : <Pin size={15} />}</button>
      ) : null}
      {m.manageable ? <button className="btn btn-ghost btn-icon danger-icon" title="Delete from Discord" onClick={() => void c.deleteDiscordMessage(m.id)}><Trash2 size={15} /></button> : null}
    </div>
  );
}

// ================= Settings (from the menu) =================

// The settings of the PC that runs the server: folders, how the server runs, backups and the Discord channel
export function SettingsPage({ c }: { c: Controller }) {
  const s = c.online ? c.status! : null;
  const [keep, setKeep] = useState(String(c.pc.keepBackups));
  const [hours, setHours] = useState(String(c.pc.autoBackupHours));
  useEffect(() => setKeep(String(c.pc.keepBackups)), [c.pc.keepBackups]);
  useEffect(() => setHours(String(c.pc.autoBackupHours)), [c.pc.autoBackupHours]);
  const number = (text: string, key: 'keepBackups' | 'autoBackupHours') => {
    const n = Number(text);
    if (Number.isInteger(n) && n >= 0 && n !== c.pc[key]) void c.setToolSetting(key, n);
  };
  return (
    <div className="page">
      <h2 className="h2">Settings{c.isRemote ? ` for ${c.hostName}` : ''}</h2>
      <h2 className="h2 section">Server</h2>
      <div className="surface card">
        <ServerFolder c={c} />
        <div className="switches">
          <Switch on={c.pc.hideConsole} disabled={!c.online} label="Hide server console" onChange={(v) => void c.setToolSetting('hideConsole', v)} />
          <Switch on={c.pc.keepAwake} disabled={!c.online} label="Keep this PC awake while the server runs"
            title="Windows will not sleep or hibernate on idle while the server runs. The display may still turn off."
            onChange={(v) => void c.setToolSetting('keepAwake', v)} />
        </div>
      </div>

      <h2 className="h2 section">Updates</h2>
      <div className="surface card">
        <div className="folder plain">
          <div className="grow min0">
            <span className="label">SteamCMD folder</span>
            <div className="mono ellipsis">{s?.steamCmdDir ?? ''}</div>
            <div className="meta">When steamcmd.exe is not there yet, Flamekeeper downloads it into this folder.</div>
          </div>
          <button className="btn btn-secondary" disabled={!c.online} onClick={() => void c.pickSteamCmd()}>Choose</button>
        </div>
        <div className="switches">
          <Switch on={c.pc.validateOnUpdate} disabled={!c.online} label="Verify files on update (validate, takes longer)" onChange={(v) => void c.setToolSetting('validateOnUpdate', v)} />
          <Switch on={c.pc.testBuilds} disabled={!c.online} label="Flamekeeper test builds: update to new versions before they are released"
            title="For trying a new Flamekeeper before everyone gets it. Check for updates (menu) then also finds test builds." onChange={(v) => void c.setToolSetting('testBuilds', v)} />
        </div>
      </div>

      <h2 className="h2 section">Backups</h2>
      <div className="surface card">
        <div className="folder plain">
          <div className="grow min0">
            <span className="label">Backup folder</span>
            <div className="mono ellipsis">{s?.backupDir ?? ''}</div>
          </div>
          <button className="btn btn-secondary" disabled={!c.online} onClick={() => void c.pickBackupDir()}>Choose</button>
          {!c.isRemote ? <button className="btn btn-ghost" onClick={() => void c.openPath(s?.backupDir ?? '')}><FolderOpen size={14} />Open</button> : null}
        </div>
        <div className="backup-settings">
          <label><span className="label">Keep (automatic backups)</span>
            <input className="input number-box" value={keep} disabled={!c.online} onChange={(e) => setKeep(e.target.value)} onBlur={() => number(keep, 'keepBackups')} /></label>
          <label><span className="label">Automatic every ... hours (0 = off)</span>
            <input className="input number-box" value={hours} disabled={!c.online} onChange={(e) => setHours(e.target.value)} onBlur={() => number(hours, 'autoBackupHours')} /></label>
          <Switch on={c.pc.backupOnStop} disabled={!c.online} label="Back up after stopping via Flamekeeper" onChange={(v) => void c.setToolSetting('backupOnStop', v)} />
        </div>
        <div className="meta">Automatic backups run while Flamekeeper is open on the server's PC and the server is running. Manual backups are never cleaned up.</div>
      </div>

      <DiscordSettings c={c} />
    </div>
  );
}

function ServerFolder({ c }: { c: Controller }) {
  const s = c.online ? c.status! : null;
  return (
    <div className="folder plain">
      <div className="grow min0">
        <span className="label">Server folder</span>
        <div className="mono ellipsis">{s == null ? '' : s.hasServerDir ? s.serverDir : s.serverDir.length > 0 ? s.serverDir + '  (does not exist yet)' : '(no folder chosen)'}</div>
        {folderHint(c) ? <div className="meta">{folderHint(c)}</div> : null}
      </div>
      {s != null && s.serverDir.length === 0 ? (
        <button className="btn btn-primary" disabled={!c.idle} title="Download the Enshrouded Dedicated Server with SteamCMD into a folder of your choice" onClick={() => void c.installServer()}>Install server</button>
      ) : null}
      <button className="btn btn-secondary" disabled={!c.online} onClick={() => void c.pickServerDir()}>Choose</button>
      {!c.isRemote ? (
        <>
          <button className="btn btn-ghost" onClick={() => void c.openPath(s?.serverDir ?? '')}>Open</button>
          <button className="btn btn-ghost" onClick={() => void c.openPath(s?.saveDir ?? '')}>Savegame</button>
          <button className="btn btn-ghost" title="Open enshrouded_server.json in the default editor" onClick={() => void c.openPath(s ? s.serverDir + '\\enshrouded_server.json' : '')}>Json</button>
        </>
      ) : null}
    </div>
  );
}

// The bot: its token and the channel it posts in, checked together with a test message
function DiscordBotSetup({ c }: { c: Controller }) {
  const [token, setToken] = useState(c.pc.discordBot);
  const [channel, setChannel] = useState(c.pc.discordChannel);
  useEffect(() => setToken(c.pc.discordBot), [c.pc.discordBot]);
  useEffect(() => setChannel(c.pc.discordChannel), [c.pc.discordChannel]);
  const changed = token.trim() !== c.pc.discordBot || channel.trim() !== c.pc.discordChannel;
  const save = () => void c.setDiscordBotChannel(token, channel);
  const d = c.discord;
  const canList = c.online && isBotToken(token);
  useEffect(() => { if (canList) void c.loadDiscordChannels(token); }, [canList, token, c.key]);
  const channels = canList ? c.discordChannels : null;
  const guilds = new Set(channels?.map((x) => x.guild));
  return (
    <>
      <label><span className="label">Bot token</span>
        <input className="input mono" type="password" placeholder="Paste the bot's token" value={token} disabled={!c.online}
          onChange={(e) => setToken(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter' && changed) save(); }}
          title={'discord.com/developers/applications > New Application > Bot: Reset Token > Copy, and turn on Message Content Intent (for ! commands; / commands work without it). Then OAuth2 > URL Generator: scopes bot + applications.commands, permissions View Channels, Send Messages, Embed Links, Add Reactions, Read Message History and Pin Messages; open the URL to add the bot to your Discord server.'} /></label>
      <label><span className="label">{channels != null && channels.length > 0 ? 'Channel' : 'Channel ID'}</span>
        <div className="with-button">
          {channels != null && channels.length > 0 ? (
            <>
              <select className="input select" value={channel} disabled={!c.online} onChange={(e) => setChannel(e.target.value)} title="The channels of the Discord servers the bot is in.">
                {channel.length === 0 ? <option value="">{c.pc.discordWebhook.length > 0 ? 'The channel of the webhook' : 'Choose a channel...'}</option> : null}
                {channel.length > 0 && !channels.some((x) => x.id === channel) ? <option value={channel}>Channel not found, choose another</option> : null}
                {channels.map((x) => <option key={x.id} value={x.id}>#{x.name}{guilds.size > 1 ? ` (${x.guild})` : ''}</option>)}
              </select>
              <button type="button" className="btn btn-ghost btn-icon" title="Reload the channels" onClick={(e) => { e.preventDefault(); void c.loadDiscordChannels(token); }}><RefreshCw size={14} /></button>
            </>
          ) : (
            <input className="input mono" placeholder={c.pc.discordWebhook.length > 0 ? 'Empty: the channel of the webhook' : 'Right-click the channel > Copy Channel ID'} value={channel} disabled={!c.online}
              onChange={(e) => setChannel(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter' && changed) save(); }}
              title="In Discord: Settings > Advanced > Developer Mode on, then right-click the channel > Copy Channel ID." />
          )}
          <button className="btn btn-primary" disabled={!c.online || !changed} onClick={save}>{token.trim().length === 0 && changed ? 'Remove' : 'Test and save'}</button>
        </div></label>
      <div className={'meta' + (d.problem != null ? ' error' : '')}>
        {d.problem ?? (d.botName != null ? `Bot ${d.botName} is online.` : 'Bot connecting...')} Hover the token field for how to make a bot.
      </div>
    </>
  );
}

// Enshrouded cannot message its players, so server events go to a Discord channel instead
function DiscordSettings({ c }: { c: Controller }) {
  const [url, setUrl] = useState(c.pc.discordWebhook);
  useEffect(() => setUrl(c.pc.discordWebhook), [c.pc.discordWebhook]);
  const changed = url.trim() !== c.pc.discordWebhook;
  const d = c.discord;
  const oldServer = c.online && c.status?.discord == null; // a server PC before 0.9.0 only knows the webhook
  return (
    <>
      <h2 className="h2 section">Discord</h2>
      <div className="surface card">
        <div className="sub intro">Enshrouded cannot send messages to players, so Flamekeeper posts server events in a Discord channel: start, stop and restart, crashes, changed settings, updates, restored backups and mods, and your Server Messages.</div>
        {!oldServer ? (
          <div className="mode-pick">
            <span className="label">Send through</span>
            <div className="chips">
              {DiscordModes.map((m) => (
                <button key={m.mode} type="button" className={'chip' + (d.mode === m.mode ? ' on' : '')} aria-pressed={d.mode === m.mode} disabled={!c.online}
                  onClick={() => void c.setDiscordMode(m.mode)}>{m.name}</button>
              ))}
            </div>
            <div className="meta">{DiscordModes.find((m) => m.mode === d.mode)!.summary}</div>
          </div>
        ) : null}
        {d.mode === 'webhook' ? (
          <div className="surface notice limits">
            <div className="grow">
              <div className="strong">A webhook can only post. Not available:</div>
              <ul>{BotOnly.map((f) => <li key={f}>{f}</li>)}</ul>
              {!oldServer ? <div className="meta">Choose Bot above for these. {BothModes[0]} and the rest keep working either way.</div> : <div className="meta">Update Flamekeeper on {c.hostName} to use a bot.</div>}
            </div>
          </div>
        ) : null}
        {d.mode === 'bot' ? <DiscordBotSetup c={c} /> : null}
        {d.mode === 'webhook' ? <div className="sub">In Discord: channel settings &gt; Integrations &gt; Webhooks &gt; New Webhook &gt; Copy Webhook URL, and paste it here.</div> : null}
        {d.mode === 'webhook' ? <label><span className="label">Webhook</span>
          <div className="with-button">
            <input className="input mono" placeholder="https://discord.com/api/webhooks/..." value={url} disabled={!c.online}
              onChange={(e) => setUrl(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter' && changed) void c.setDiscordWebhook(url); }} />
            <button className="btn btn-primary" disabled={!c.online || !changed} onClick={() => void c.setDiscordWebhook(url)}>{url.trim().length === 0 && changed ? 'Turn off' : 'Test and save'}</button>
          </div></label> : null}
        <div className="switches switches-inline">
          {d.mode === 'bot' ? <Switch on={c.pc.discordStatus} disabled={!c.online || !d.ready} label="Status message" tip="One pinned message that always shows online or offline, who plays and when it is back."
            onChange={(v) => void c.setToolSetting('discordStatus', v)} /> : null}
          <Switch on={c.pc.discordPlayers} disabled={!c.online || !d.ready} label="Join and leave" tip="Post when players join or leave."
            onChange={(v) => void c.setToolSetting('discordPlayers', v)} />
          <Switch on={c.pc.discordMilestones} disabled={!c.online || !d.ready} label="Playtime jokes" tip="Tease players who are online 2, 4, 6, 8 or 12 hours in one go."
            onChange={(v) => void c.setToolSetting('discordMilestones', v)} />
          <Switch on={c.pc.discordLeaveJokes} disabled={!c.online || !d.ready} label="Leave jokes" tip={'Send off players who leave with an insult instead of a plain "left".'}
            onChange={(v) => void c.setToolSetting('discordLeaveJokes', v)} />
        </div>
        {c.pc.discordMilestones || c.pc.discordLeaveJokes ? <OwnJokes c={c} /> : null}
        {d.ready ? <PingSettings c={c} /> : null}
        <div className="meta">{d.ready ? 'On. Passwords are never posted, only that they changed. Server Messages: Server tab.' : 'Off.'} Messages are sent by Flamekeeper on {c.status?.machine ?? 'the server PC'}, so it must be running there.</div>
      </div>
    </>
  );
}

const pingTokens = (ping: string) => ping.split(/[\s,;]+/).filter((t) => t.length > 0);

// Who a Server Message pings. With the bot, roles of the Discord server are picked; a webhook needs typed IDs.
// @here can also be switched on the Server Message card itself.
function PingSettings({ c }: { c: Controller }) {
  const [ping, setPing] = useState(c.pc.discordPing);
  useEffect(() => setPing(c.pc.discordPing), [c.pc.discordPing]);
  const bot = c.discord.mode === 'bot' && c.discord.ready;
  useEffect(() => { if (bot && c.discordRoles == null) void c.loadDiscordRoles(); }, [bot, c.key]);
  const tokens = pingTokens(ping);
  const save = (next: string[]) => { setPing(next.join(' ')); void c.setDiscordPing(next.join(' ')); };
  const hasRole = (id: string) => tokens.some((t) => t === `&${id}` || t === `<@&${id}>`);
  const toggleRole = (id: string) => save(hasRole(id) ? tokens.filter((t) => t !== `&${id}` && t !== `<@&${id}>`) : [...tokens, `&${id}`]);
  const toggleWord = (word: string) => save(tokens.includes(word) ? tokens.filter((t) => t !== word) : [...tokens, word]);
  return bot ? (
    <div className="message-ping">
      <span className="label">Server Messages ping</span>
      <div className="chips">
        {['@here', '@everyone'].map((w) => (
          <button key={w} type="button" className={'chip' + (tokens.includes(w) ? ' on' : '')} aria-pressed={tokens.includes(w)} onClick={() => toggleWord(w)}>{w}</button>
        ))}
        {(c.discordRoles ?? []).map((role) => (
          <button key={role.id} type="button" className={'chip' + (hasRole(role.id) ? ' on' : '')} aria-pressed={hasRole(role.id)} onClick={() => toggleRole(role.id)}>@{role.name}</button>
        ))}
        {c.discordRoles == null ? <span className="meta">Loading roles...</span> : null}
      </div>
    </div>
  ) : (
    <label><span className="label">Server Messages ping</span>
      <input className="input mono" placeholder="Empty: nobody. @here, or IDs: 123456789012345678 (person), &123456789012345678 (role)" value={ping}
        onChange={(e) => setPing(e.target.value)} onBlur={() => void c.setDiscordPing(ping)} onKeyDown={(e) => { if (e.key === 'Enter') void c.setDiscordPing(ping); }}
        title={'Discord cannot ping by name. Use @here (everyone online in the channel), @everyone, or IDs: in Discord, Settings > Advanced > Developer Mode on, then right-click a member > Copy User ID, or a role > Copy Role ID (put & in front). With the bot you pick roles instead.'} /></label>
  );
}

// The player's own jokes per milestone and for leaving, next to the ten built-in ones; they rotate together. Only the
// kinds whose switch is on are shown.
function OwnJokes({ c }: { c: Controller }) {
  const kinds: JokeKind[] = [...(c.pc.discordMilestones ? MilestoneHours : []), ...(c.pc.discordLeaveJokes ? ['leave' as const] : [])];
  const [picked, setPicked] = useState<JokeKind>(kinds[0] ?? 2);
  const kind = kinds.includes(picked) ? picked : kinds[0] ?? 2;
  const saved = parseJokes(c.pc.discordJokes)[kind].join('\n');
  const [text, setText] = useState(saved);
  useEffect(() => setText(saved), [saved, kind]);
  const counts = parseJokes(c.pc.discordJokes);
  const what = kind === 'leave' ? 'leaving' : `${kind} hours`;
  return (
    <div className="own-jokes">
      <span className="label">Your own jokes</span>
      <div className="chips">
        {kinds.map((k) => (
          <button key={k} type="button" className={'chip' + (k === kind ? ' on' : '')} aria-pressed={k === kind}
            onClick={() => setPicked(k)}>
            {k === 'leave' ? 'Leave' : `${k} hours`}{counts[k].length > 0 ? ` (${counts[k].length})` : ''}
          </button>
        ))}
      </div>
      <textarea className="input" rows={5} value={text} onChange={(e) => setText(e.target.value)} onBlur={() => void c.setOwnJokes(kind, text)}
        placeholder={kind === 'leave'
          ? 'One joke per line for leaving. {name} is the player, {time} how long they played, for example:\n{name} left after {time}. Took them long enough.'
          : `One joke per line for ${kind} hours. {name} is the player, for example:\n{name} has been here for ${kind} hours. Somebody unplug the router.`} />
      <div className="meta">They rotate together with the ten built-in jokes for {what}. Saved when you click outside the box.</div>
    </div>
  );
}

// Follows the end while it is scrolled to the end
export function LogBox({ text }: { text: string }) {
  const box = useRef<HTMLPreElement>(null);
  const atEnd = useRef(true);
  useLayoutEffect(() => {
    if (atEnd.current && box.current) box.current.scrollTop = box.current.scrollHeight;
  }, [text]);
  return (
    <pre ref={box} className="surface log" onScroll={(e) => {
      const el = e.currentTarget;
      atEnd.current = el.scrollTop + el.clientHeight >= el.scrollHeight - 4;
    }}>{text}</pre>
  );
}

// ================= Backups =================

const labelText = (label: string) => ({ auto: 'automatic', stop: 'after stop', manual: 'manual', handmatig: 'manual', 'before-restore': 'before restore', 'voor-terugzetten': 'before restore', 'before-mods': 'before mod change' } as Record<string, string>)[label] ?? label;

export function BackupsPage({ c }: { c: Controller }) {
  const s = c.online ? c.status! : null;
  const selected = c.backups.find((b) => b.name === c.selectedBackup) ?? null;

  return (
    <div className="page">
      <div className="section-row">
        <h2 className="h2">Backups</h2>
        {!c.isRemote ? <button className="btn btn-ghost" onClick={() => void c.openPath(s?.backupDir ?? '')}><FolderOpen size={14} />Open folder</button> : null}
        <button className="btn btn-primary" disabled={!c.idle || !s?.hasServerDir} onClick={() => void c.backupNow()}>Back up now</button>
      </div>
      <div className="meta">{c.pc.autoBackupHours > 0 ? `Automatic every ${c.pc.autoBackupHours} h` : 'No automatic backups'}{c.pc.backupOnStop ? ', and after every stop' : ''}; the newest {c.pc.keepBackups} automatic ones are kept. Change this under menu &gt; Settings &gt; Backups.</div>

      <h2 className="h2 section">Restore</h2>
      <div className="sub intro">Pick a backup and click Restore. Flamekeeper stops the server, backs up the current state first, puts the backup back and starts the server again.</div>
      <div className={'surface restore-bar' + (selected != null ? ' active' : '')}>
        <ArchiveRestore size={18} className="restore-icon" />
        <div className="grow min0">
          {selected != null ? (
            <>
              <div className="strong">{formatDate(selected.created, 'long')}</div>
              <div className="meta">{c.running ? 'The server stops and starts again by itself.' : 'The server is off; start it afterwards.'}</div>
            </>
          ) : <div className="meta">No backup selected.</div>}
        </div>
        <Switch on={c.restoreConfig} label="Also enshrouded_server.json" title="Also put back the server settings from the backup" onChange={(v) => { c.restoreConfig = v; c.changed(); }} />
        <button className="btn btn-accent" disabled={selected == null || !c.idle} onClick={() => void c.restoreSelected()}>Restore</button>
      </div>

      <div className="list backups" role="radiogroup">
        {c.backups.map((b) => <BackupRow key={b.name} c={c} b={b} />)}
        {c.backups.length === 0 ? <div className="empty">No backups yet.</div> : null}
      </div>
    </div>
  );
}

function BackupRow({ c, b }: { c: Controller; b: BackupInfo }) {
  const selected = c.selectedBackup === b.name;
  const label = labelText(b.label);
  return (
    <div className={'item selectable' + (selected ? ' selected' : '')} role="radio" aria-checked={selected} tabIndex={0}
      onClick={() => c.selectBackup(selected ? null : b.name)}
      onDoubleClick={() => { c.selectBackup(b.name); void c.restoreSelected(); }}
      onKeyDown={(e) => { if (e.key === ' ' || e.key === 'Enter') { e.preventDefault(); c.selectBackup(b.name); } }}>
      <span className={'radio' + (selected ? ' on' : '')} />
      <div className="grow min0">
        <div className="strong">{formatDate(b.created, 'long')}</div>
        <div className="meta">{(b.size / 1024 / 1024).toFixed(1)} MB{label ? ` · ${label}` : ''}</div>
      </div>
      <button className="btn btn-ghost btn-icon danger-icon" title="Delete" onClick={(e) => { e.stopPropagation(); void c.deleteBackup(b); }}><Trash2 size={15} /></button>
    </div>
  );
}

// ================= Remote =================

export function RemotePage({ c }: { c: Controller }) {
  const r = c.remote;
  const [port, setPort] = useState(String(r?.port ?? 15700));
  useEffect(() => setPort(String(r?.port ?? 15700)), [r?.port]);
  if (r == null) return <div className="page" />;
  return (
    <div className="page">
      <h2 className="h2 section">Let other PCs manage this server ({r.machine})</h2>
      <div className="sub intro">Turn this on on the PC that runs the Enshrouded server. Another PC with Flamekeeper can then start, stop, update and configure it, after you let it in once: with a code shown here, or by approving its access request. Only PCs on your own network or on Tailscale (for people elsewhere) can connect, and only approved ones get in.</div>
      <div className="surface card">
        <div className="inline-row">
          <Switch on={r.listening} label="Remote access" onChange={(v) => void c.setHosting(v)} />
          <label className="inline"><span className="label">Port (TCP)</span>
            <input className="input number-box" value={port} onChange={(e) => setPort(e.target.value)} onBlur={() => void c.setPort(port)}
              onKeyDown={(e) => { if (e.key === 'Enter') void c.setPort(port); }} /></label>
        </div>
        <div className={'meta pre' + (r.error ? ' error' : '')}>
          {r.error ?? (r.listening
            ? `On. Other PCs connect to ${r.machine} or ${r.localIp}, port ${r.port}. · ${r.connections} connected now\nFingerprint of this PC: ${r.fingerprint}`
            : 'Off. Nobody can manage this server from another PC.')}
        </div>
        <div className="button-row">
          <button className="btn btn-primary" disabled={!r.listening} onClick={() => void c.pairDevice()}>Pair a device</button>
          <button className="btn btn-secondary" title="Allows the remote access port on private networks and Tailscale, and the game's UDP ports, so other PCs and players can reach this PC"
            onClick={() => void c.addFirewall()}>Firewall rules (admin)</button>
        </div>
        <div className="meta">{c.firewallOk == null ? 'Firewall: checking...' : c.firewallOk
          ? `Firewall: allowed (TCP ${r.port} for remote access, UDP for the game).`
          : `Firewall: no rules for port ${r.port} yet, so other PCs may be blocked. Click Firewall rules (admin).`}</div>
        {r.fkAvailable ? (
          <div className="inline-row">
            <div className="meta grow">{r.fkOnPath
              ? 'PowerShell: fk requests, fk approve <nr>, fk devices, fk remove <name> (fk alone lists all).'
              : 'Approve requests from PowerShell with the fk command (fk requests, fk approve <nr>): click Add fk to PATH first.'}</div>
            {!r.fkOnPath ? <button className="btn btn-ghost" title="Adds Flamekeeper's command folder to your PATH, so 'fk' works in every new PowerShell or command prompt" onClick={() => void c.addFkToPath()}>Add fk to PATH</button> : null}
          </div>
        ) : null}
        <Switch on={r.autostart} label="Start Flamekeeper with Windows (minimised)" onChange={(v) => void c.setAutostart(v)} />
      </div>

      {r.pairingCode != null ? (
        <div className="surface notice accent pair-box">
          <div className="grow">
            <span className="label">Pairing code</span>
            <div className="big-code">{r.pairingCode}</div>
            <div className="meta">On the other PC: Remote &gt; Add a PC, enter {r.localIp} (port {r.port}) and this code. Valid for {r.pairingSecondsLeft} more seconds, for one device.</div>
          </div>
          <button className="btn btn-secondary" onClick={() => void c.cancelPairing()}>Cancel</button>
        </div>
      ) : null}

      {r.requests.length > 0 ? (
        <>
          <h2 className="h2 section">Access requests</h2>
          <div className="list">
            {r.requests.map((q) => (
              <div key={q.id} className="item">
                <span className="dot tone-accent" />
                <div className="grow min0">
                  <div className="strong">{q.who}</div>
                  <div className="meta">#{q.id} · from {q.address} · asked at {formatDate(q.at, 'time')} · check code {q.match} · {prettyHash(q.hash)}</div>
                </div>
                <button className="btn btn-secondary" onClick={() => void c.approve(q.id)}>Approve</button>
                <button className="btn btn-ghost" onClick={() => void c.deny(q.id)}>Deny</button>
              </div>
            ))}
          </div>
        </>
      ) : null}

      <h2 className="h2 section">Paired devices</h2>
      <div className="list">
        {r.clients.map((d) => {
          const seen = d.connectedFrom.length > 0 ? `Connected now from ${d.connectedFrom.join(', ')}`
            : d.lastSeen != null ? `Not connected, last seen ${formatDate(d.lastSeen, 'short')}` + (d.lastAddress != null ? ` from ${d.lastAddress}` : '')
            : 'Never connected';
          return (
            <div key={d.hash} className="item">
              <span className={'dot ' + (d.connectedFrom.length > 0 ? 'tone-ok' : 'tone-muted')} />
              <div className="grow min0">
                <div className="strong">{d.who}</div>
                <div className="meta">{seen} · paired {formatDate(d.pairedAt, 'day')} · {prettyHash(d.hash)}</div>
              </div>
              <button className="btn btn-ghost" onClick={() => void c.revoke(d.hash)}>Remove</button>
            </div>
          );
        })}
        {r.clients.length === 0 ? <div className="meta">No devices paired.</div> : null}
      </div>

      <div className="section-row">
        <h2 className="h2">Manage another PC</h2>
        <button className="btn btn-secondary" onClick={() => void c.addServer()}>Add a PC</button>
      </div>
      <div className="sub intro">Servers on other PCs this Flamekeeper can manage. Switch between them with the button at the top right.</div>
      <div className="list">
        {r.servers.map((sv) => {
          const current = c.key === sv.hash;
          return (
            <div key={sv.hash} className="item">
              <div className="grow min0">
                <div className="strong">{sv.name}</div>
                <div className="meta">{sv.host}:{sv.port} · {sv.lastConnected != null ? `last connected ${formatDate(sv.lastConnected, 'short')}` : 'never connected'} · {prettyHash(sv.hash)}</div>
              </div>
              <button className="btn btn-secondary" disabled={current} onClick={() => void c.switchHost(sv.hash)}>{current ? 'Managing' : 'Manage'}</button>
              <button className="btn btn-ghost" onClick={() => void c.forgetServer(sv.hash)}>Forget</button>
            </div>
          );
        })}
        {r.servers.length === 0 ? <div className="meta">No other PCs yet. Use Add a PC.</div> : null}
      </div>
    </div>
  );
}
