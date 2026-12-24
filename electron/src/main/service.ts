import { BrowserWindow, clipboard, dialog, shell } from 'electron';
import fs from 'node:fs';
import type { Api, Events, KnownServerView, RemoteView } from '../shared/api';
import { prettyHash, type HostMethod } from '../shared/types';
import { LocalHost } from './localHost';
import { AgentServer } from './remote/agent';
import { getIdentity, identityIsNew } from './remote/identity';
import { CommandPipe } from './remote/pipe';
import { OfflineError, RemoteStore, who, type KnownServer } from './remote/protocol';
import { RemoteHost, pair, remoteServerHost, requestAccess } from './remote/remoteHost';
import { AppSettings, defaultInstallDir, machineName, profile } from './settings';
import type { Updater } from './updater';
import { addFirewallRules, addFkToPath, fkAvailable, fkOnPath, firewallRulesPresent, localIp, setStartsWithWindows, startsWithWindows, takeOverAutostart } from './windows';

// What the window calls: the server on this PC, servers on paired PCs (by their pinned hash), remote access for this
// PC, and the Windows bits around it.

export interface Service {
  api: Api;
  local: LocalHost;
  dispose(): void;
}

export async function createService(
  version: string,
  window: () => BrowserWindow | null,
  send: <K extends keyof Events>(event: K, value: Events[K]) => void,
  updater: Updater,
  quit: () => void,
): Promise<Service> {
  const settings = new AppSettings();
  const local = new LocalHost(settings, version, { info: () => updater.info(), install: () => updater.install() });
  updater.testBuilds = () => settings.current.testBuilds;
  const store = RemoteStore.load();
  const identity = await getIdentity();

  // First start after the WPF version: its pairings were made with an identity this version cannot use
  if (store.version < 2 && identityIsNew && (store.clients.length > 0 || store.servers.length > 0)) {
    store.lastPairHost = store.servers[0]?.host ?? '';
    local.log('Remote pairings from the previous Flamekeeper were cleared: this version has a new identity, so pair again (both sides need this version).');
    store.clients = [];
    store.servers = [];
    store.lastServer = null;
  }
  const saveStore = () => {
    try { store.save(); } catch (e) { local.log(`Could not save remote.json: ${(e as Error).message}`); }
  };
  saveStore();

  let agent: AgentServer | null = null;
  let agentError: string | null = null;
  const changed = () => send('remote-changed', null);

  async function startAgent(port: number): Promise<void> {
    if (agent == null) {
      agent = new AgentServer(local, store, identity, saveStore);
      agent.onChange = changed;
      agent.onRequest = (r) => send('access-request', { id: r.id, who: r.who });
    }
    try {
      await agent.start(port);
      agentError = null;
    } catch (e) {
      agentError = (e as NodeJS.ErrnoException).code === 'EADDRINUSE'
        ? `Port ${port} is already in use by another program. Choose another port.`
        : `Could not turn on remote access: ${(e as Error).message}`;
      local.log(agentError);
    }
  }
  if (store.hostingEnabled) await startAgent(store.port);

  const removeClient = (hash: string) => {
    if (agent != null) agent.revoke(hash);
    else {
      store.clients = store.clients.filter((c) => c.hash !== hash);
      saveStore();
    }
    changed();
  };
  const pipe = new CommandPipe(() => agent, store, removeClient);

  void takeOverAutostart().then((done) => { if (done) local.log('Start with Windows now starts this Flamekeeper.'); }).catch(() => {});

  const remotes = new Map<string, RemoteHost>();
  function remoteFor(hash: string): RemoteHost {
    const server = store.servers.find((s) => s.hash === hash);
    if (server == null) throw new Error('That PC is no longer paired.');
    let remote = remotes.get(hash);
    if (remote == null || remote.server !== server) {
      remote?.dispose();
      remote = new RemoteHost(server, saveStore);
      remotes.set(hash, remote);
    }
    return remote;
  }

  const serverView = (s: KnownServer): KnownServerView => ({ ...s });

  async function remoteView(): Promise<RemoteView> {
    const pairing = agent?.pairingState() ?? { code: null, secondsLeft: 0 };
    const [onPath, autostart] = await Promise.all([fkOnPath().catch(() => false), startsWithWindows().catch(() => false)]);
    return {
      machine: machineName(),
      localIp: localIp(),
      hostingEnabled: store.hostingEnabled,
      listening: agent?.listening === true,
      port: store.port,
      error: agentError,
      fingerprint: prettyHash(identity.hash),
      connections: agent?.connectionCount ?? 0,
      pairingCode: pairing.code,
      pairingSecondsLeft: pairing.secondsLeft,
      requests: (agent?.openRequests() ?? []).map((r) => ({ id: r.id, name: r.name, who: r.who, address: r.address, hash: r.hash, match: r.match, at: r.at.toISOString() })),
      clients: store.clients.map((c) => ({
        who: who(c), hash: c.hash, pairedAt: c.pairedAt, lastSeen: c.lastSeen, lastAddress: c.lastAddress, connectedFrom: agent?.connectedFrom(c.hash) ?? [],
      })),
      servers: store.servers.map(serverView),
      lastServer: store.lastServer,
      myName: store.myName,
      lastPairHost: store.lastPairHost,
      fkAvailable: fkAvailable(),
      fkOnPath: onPath,
      autostart,
    };
  }

  function remember(server: KnownServer, name: string, host: string): KnownServerView {
    store.myName = name.trim();
    store.lastPairHost = host;
    store.servers = [...store.servers.filter((s) => s.hash !== server.hash), server];
    saveStore();
    local.log(`Paired with ${server.name} (${server.host}:${server.port}). Fingerprint ${prettyHash(server.hash)}.`);
    changed();
    return serverView(server);
  }

  let accessAbort: AbortController | null = null;

  const api: Api = {
    host: ((key: string | null, method: HostMethod, ...args: unknown[]) => {
      if (key == null) return (local[method] as (...a: unknown[]) => Promise<unknown>).apply(local, args);
      return (remoteServerHost(remoteFor(key))[method] as (...a: unknown[]) => Promise<unknown>)(...args);
    }) as Api['host'],

    appInfo: async () => ({ version, machine: machineName(), profile: profile(), defaultInstallDir: defaultInstallDir(), packaged: updater.info().state !== 'disabled' }),

    remote: remoteView,

    setHosting: async (on) => {
      if (on) {
        await startAgent(store.port);
        store.hostingEnabled = agent?.listening === true;
        if (agentError != null) throw new Error(agentError);
      } else {
        agent?.stop();
        store.hostingEnabled = false;
        agentError = null;
      }
      saveStore();
      return remoteView();
    },

    setPort: async (port) => {
      if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('The port must be a number from 1024 to 65535.');
      if (port !== store.port) {
        store.port = port;
        saveStore();
        if (agent?.listening) {
          await startAgent(port);
          if (agentError != null) throw new Error(agentError);
        }
      }
      return remoteView();
    },

    openPairing: async () => {
      if (!agent?.listening) throw new Error('Turn on remote access first.');
      agent.openPairing();
      return remoteView();
    },

    cancelPairing: async () => {
      agent?.cancelPairing();
      return remoteView();
    },

    decide: async (id, approve) => agent?.decide(id, approve) ?? false,

    revoke: async (hash) => removeClient(hash),

    pair: async (host, port, code, name) => remember(await pair(host, port, code, name), name, host),

    requestAccess: async (host, port, name) => {
      accessAbort?.abort();
      const abort = new AbortController();
      accessAbort = abort;
      store.myName = name.trim();
      saveStore();
      try {
        const server = await requestAccess(host, port, name, (serverName, match) => send('access-pending', { serverName, match }), abort.signal);
        return server != null ? remember(server, name, host) : null;
      } finally {
        if (accessAbort === abort) accessAbort = null;
      }
    },

    cancelRequest: async () => {
      accessAbort?.abort();
    },

    forgetServer: async (hash) => {
      remotes.get(hash)?.dispose();
      remotes.delete(hash);
      store.servers = store.servers.filter((s) => s.hash !== hash);
      if (store.lastServer === hash) store.lastServer = null;
      saveStore();
      changed();
    },

    setLastServer: async (hash) => {
      store.lastServer = hash;
      saveStore();
    },

    // The rules are always for this PC, also while managing another one
    firewallOk: async () => firewallRulesPresent(store.port, (await local.status()).queryPort),
    addFirewallRules: async () => addFirewallRules(store.port, (await local.status()).queryPort),

    setAutostart: async (on) => setStartsWithWindows(on),
    addFkToPath: async () => addFkToPath(),

    pickFolder: async (title, current) => {
      const win = window();
      const options = { title, defaultPath: fs.existsSync(current) ? current : undefined, properties: ['openDirectory', 'createDirectory'] as ('openDirectory' | 'createDirectory')[] };
      const result = win != null ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options);
      return result.canceled ? null : result.filePaths[0] ?? null;
    },

    openPath: async (p) => {
      if (!fs.existsSync(p)) return `Does not exist: ${p}`;
      const error = await shell.openPath(p);
      return error.length > 0 ? error : null;
    },

    copyText: async (text) => clipboard.writeText(text),

    flash: async () => {
      const win = window();
      if (win != null && !win.isFocused()) win.flashFrame(true);
    },

    checkForUpdate: () => updater.check(),
    installUpdate: () => updater.install(),

    minimize: async () => window()?.minimize(),
    quit: async () => quit(),
  };

  return {
    api,
    local,
    dispose() {
      pipe.dispose();
      agent?.stop(true);
      for (const r of remotes.values()) r.dispose();
      local.dispose();
    },
  };
}

export const isOffline = (e: unknown) => e instanceof OfflineError;
