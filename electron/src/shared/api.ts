import type { AppUpdateInfo, HostMethod, ServerHost } from './types';

// What the window (renderer) asks the main process. The main process owns the server, the disk and the network;
// the window only shows what it gets back. Every method is an ipcMain.handle channel of the same name.

// Which server a call is for: null = the one on this PC, otherwise the pinned hash of a paired PC
export type HostKey = string | null;

export interface AppInfo {
  version: string;
  machine: string;
  profile: string | null;
  defaultInstallDir: string;
  packaged: boolean;
}

export interface AccessRequestView {
  id: number;
  name: string;
  who: string;
  address: string;
  hash: string;
  match: string;
  at: string;
}

export interface PairedClientView {
  who: string;
  hash: string;
  pairedAt: string;
  lastSeen: string | null;
  lastAddress: string | null;
  connectedFrom: string[];
}

export interface KnownServerView {
  name: string;
  host: string;
  port: number;
  hash: string;
  pairedAt: string;
  lastConnected: string | null;
}

export interface RemoteView {
  machine: string;
  localIp: string;
  hostingEnabled: boolean;
  listening: boolean;
  port: number;
  error: string | null;
  fingerprint: string;
  connections: number;
  pairingCode: string | null;
  pairingSecondsLeft: number;
  requests: AccessRequestView[];
  clients: PairedClientView[];
  servers: KnownServerView[];
  lastServer: string | null;
  myName: string;
  lastPairHost: string;
  fkAvailable: boolean;
  fkOnPath: boolean;
  autostart: boolean;
}

// A call through the managed host: method name and its arguments, sent to this PC or to the paired one
export type HostCall = <M extends HostMethod>(key: HostKey, method: M, ...args: Parameters<ServerHost[M]>) => ReturnType<ServerHost[M]>;

export interface Api {
  host: HostCall;
  appInfo(): Promise<AppInfo>;

  // Remote access: this PC as server
  remote(): Promise<RemoteView>;
  setHosting(on: boolean): Promise<RemoteView>;
  setPort(port: number): Promise<RemoteView>;
  openPairing(): Promise<RemoteView>;
  cancelPairing(): Promise<RemoteView>;
  decide(id: number, approve: boolean): Promise<boolean>;
  revoke(hash: string): Promise<void>;

  // Remote access: other PCs this one manages
  pair(host: string, port: number, code: string, name: string): Promise<KnownServerView>;
  requestAccess(host: string, port: number, name: string): Promise<KnownServerView | null>;
  cancelRequest(): Promise<void>;
  forgetServer(hash: string): Promise<void>;
  setLastServer(hash: string | null): Promise<void>;

  // Windows
  firewallOk(): Promise<boolean>;
  addFirewallRules(): Promise<boolean>;
  setAutostart(on: boolean): Promise<void>;
  addFkToPath(): Promise<void>;
  pickFolder(title: string, current: string): Promise<string | null>;
  openPath(path: string): Promise<string | null>;
  copyText(text: string): Promise<void>;
  flash(): Promise<void>;

  // Flamekeeper itself
  checkForUpdate(): Promise<AppUpdateInfo>;
  installUpdate(): Promise<void>;
  minimize(): Promise<void>;
  quit(): Promise<void>;
}

export const ApiMethods = [
  'host', 'appInfo', 'remote', 'setHosting', 'setPort', 'openPairing', 'cancelPairing', 'decide', 'revoke',
  'pair', 'requestAccess', 'cancelRequest', 'forgetServer', 'setLastServer',
  'firewallOk', 'addFirewallRules', 'setAutostart', 'addFkToPath', 'pickFolder', 'openPath', 'copyText', 'flash',
  'checkForUpdate', 'installUpdate', 'minimize', 'quit',
] as const satisfies readonly (keyof Api)[];

// Messages from the main process to the window
export interface Events {
  'remote-changed': null;
  'access-request': { id: number; who: string };
  'access-pending': { serverName: string; match: string };
  'app-update': AppUpdateInfo;
  'close-requested': null;
}

// Failed calls carry a code: "offline" = the remote PC cannot be reached (shown as a state, not as an error)
export type Reply<T> = { ok: true; value: T } | { ok: false; error: string; code?: string };

export interface Bridge {
  api: Api;
  on<K extends keyof Events>(event: K, listener: (value: Events[K]) => void): () => void;
}
