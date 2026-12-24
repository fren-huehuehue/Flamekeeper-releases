import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { dataDir, writeAtomic } from '../settings';

// Messages are UTF-8 JSON, each preceded by its length (4 bytes, big endian), inside TLS.
// Request: {"id":1,"m":"status","a":[...]}  Response: {"id":1,"ok":true,"r":...} or {"id":1,"ok":false,"e":"message","c":"code"}
// Version 2 is the Electron Flamekeeper (other certificates and objects than the WPF version's 1).

export const DefaultPort = 15700;
export const ProtocolVersion = 2;
export const MaxMessage = 8 * 1024 * 1024;

export interface Message {
  id: number;
  m?: string;
  a?: unknown;
  ok?: boolean;
  r?: unknown;
  e?: string;
  c?: string;
}

export function frame(message: Message): Buffer {
  const body = Buffer.from(JSON.stringify(message), 'utf8');
  if (body.length > MaxMessage) throw new Error('Message too large.');
  const header = Buffer.alloc(4);
  header.writeUInt32BE(body.length);
  return Buffer.concat([header, body]);
}

// Collects bytes from a stream and hands out whole messages; throws on a bad length
export class FrameReader {
  private buffer: Buffer = Buffer.alloc(0);

  push(chunk: Buffer): Message[] {
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
    const out: Message[] = [];
    while (this.buffer.length >= 4) {
      const length = this.buffer.readUInt32BE(0);
      if (length <= 0 || length > MaxMessage) throw new Error('Invalid message length.');
      if (this.buffer.length < 4 + length) break;
      const body = this.buffer.subarray(4, 4 + length);
      this.buffer = this.buffer.subarray(4 + length);
      const message = JSON.parse(body.toString('utf8')) as Message;
      if (message == null || typeof message !== 'object') throw new Error('Invalid message.');
      out.push(message);
    }
    return out;
  }
}

// A failure the other side reports, with a code the window acts on ("unpaired", "badcode", "denied", ...)
export class RemoteError extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}

// The other PC cannot be reached; the window shows it as "offline" instead of as an error dialog
export class OfflineError extends Error {
  readonly code = 'offline';
}

// Only addresses from the local network, Tailscale and this PC may connect; port forwarding to the internet is not
// supported on purpose
export function isAllowedPeer(address: string | undefined): boolean {
  if (address == null) return false;
  let a = address;
  if (a.toLowerCase().startsWith('::ffff:') && net.isIPv4(a.slice(7))) a = a.slice(7);
  if (net.isIPv4(a)) {
    const b = a.split('.').map(Number) as [number, number, number, number];
    return b[0] === 127
      || b[0] === 10
      || (b[0] === 172 && b[1] >= 16 && b[1] <= 31)
      || (b[0] === 192 && b[1] === 168)
      || (b[0] === 169 && b[1] === 254)
      || (b[0] === 100 && b[1] >= 64 && b[1] <= 127); // CGNAT range, used by Tailscale
  }
  if (net.isIPv6(a)) {
    const lower = a.toLowerCase();
    return lower === '::1' || /^fe[89ab]/.test(lower) || /^f[cd]/.test(lower); // link-local, fc00::/7 (also Tailscale)
  }
  return false;
}

export const plainAddress = (address: string | undefined) =>
  address != null && address.toLowerCase().startsWith('::ffff:') && net.isIPv4(address.slice(7)) ? address.slice(7) : address ?? '?';

// ---------- remote.json ----------

// A PC that may manage this one
export interface PairedClient {
  name: string;               // the name the user typed when pairing
  pc: string | null;          // their computer name
  hash: string;
  pairedAt: string;
  lastSeen: string | null;
  lastAddress: string | null;
}

// A PC this one can manage
export interface KnownServer {
  name: string;
  host: string;
  port: number;
  hash: string;
  pairedAt: string;
  lastConnected: string | null;
}

export const who = (c: { name: string; pc: string | null }) => (c.pc != null && c.pc !== c.name ? `${c.name} (on ${c.pc})` : c.name);

// Pairings and remote access settings in %APPDATA%\Flamekeeper\remote.json (PascalCase, as the WPF version wrote it)
export class RemoteStore {
  hostingEnabled = false;
  port = DefaultPort;
  clients: PairedClient[] = [];
  servers: KnownServer[] = [];
  lastServer: string | null = null;   // hash of the server used last; null = this PC
  myName = '';                        // the name this user gives when pairing with another PC
  lastPairHost = '';
  version = 0;                        // 2 once this version wrote the file

  private static file = () => path.join(dataDir(), 'remote.json');

  static load(): RemoteStore {
    const store = new RemoteStore();
    try {
      const raw = camel(JSON.parse(fs.readFileSync(RemoteStore.file(), 'utf8').replace(/^﻿/, ''))) as Partial<RemoteStore>;
      Object.assign(store, {
        hostingEnabled: raw.hostingEnabled === true,
        port: typeof raw.port === 'number' ? raw.port : DefaultPort,
        clients: Array.isArray(raw.clients) ? raw.clients : [],
        servers: Array.isArray(raw.servers) ? raw.servers : [],
        lastServer: typeof raw.lastServer === 'string' ? raw.lastServer : null,
        myName: typeof raw.myName === 'string' ? raw.myName : '',
        lastPairHost: typeof raw.lastPairHost === 'string' ? raw.lastPairHost : '',
        version: typeof raw.version === 'number' ? raw.version : 0,
      });
    } catch { /* none yet */ }
    return store;
  }

  save(): void {
    const { hostingEnabled, port, clients, servers, lastServer, myName, lastPairHost } = this;
    writeAtomic(RemoteStore.file(), JSON.stringify(pascal({ version: ProtocolVersion, hostingEnabled, port, clients, servers, lastServer, myName, lastPairHost }), null, 2));
  }
}

function camel(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(camel);
  if (value != null && typeof value === 'object')
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k[0]!.toLowerCase() + k.slice(1), camel(v)]));
  return value;
}

function pascal(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(pascal);
  if (value != null && typeof value === 'object')
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k[0]!.toUpperCase() + k.slice(1), pascal(v)]));
  return value;
}
