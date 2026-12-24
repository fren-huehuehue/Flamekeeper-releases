import crypto from 'node:crypto';
import tls from 'node:tls';
import type { HostMethod, ServerHost } from '../../shared/types';
import { machineName, profile } from '../settings';
import { getIdentity, hashOf, matchCode, pairKey, pairProof, sameBytes } from './identity';
import { FrameReader, OfflineError, ProtocolVersion, RemoteError, frame, type KnownServer, type Message } from './protocol';

// The server on another PC, through the Flamekeeper running there. One TLS connection, reopened when it drops; the
// other PC's certificate must match the one pinned at pairing.

const Short = 15_000;
const Long = 10 * 60_000;
const Timeouts: Partial<Record<HostMethod, number>> = {
  startServer: 60_000, stopServer: Long, makeBackup: Long, restoreBackup: Long, updateServer: 0, installAppUpdate: 60_000,
  // A mod change may make a backup first
  installModLoader: Long, turnOffMods: 0, setModEnabled: Long, removeMod: Long, uploadMod: Long,
  // Zipping the mods, and sending the zip to Discord
  modPackChunk: Long, answerModRequest: Long,
};

export class PinMismatchError extends Error {
  constructor() {
    super('That PC presented a different identity than when it was paired. If Flamekeeper was reinstalled there, forget it here and pair again; otherwise something is intercepting the connection.');
  }
}

const versionMismatch = () => new OfflineError('The Flamekeeper on that PC is another version. Update both to the same version.');
const pcLabel = () => machineName() + (profile() != null ? ` (${profile()})` : '');

export class RemoteHost {
  private conn: Connection | null = null;
  private connecting: Promise<Connection> | null = null;
  private retryAfter = 0;
  private lastError: string | null = null;
  private disposed = false;

  constructor(readonly server: KnownServer, private readonly onConnected: () => void) {}

  get connected() { return this.conn?.alive === true; }

  dispose(): void {
    this.disposed = true;
    this.conn?.close();
  }

  call(method: HostMethod, args: unknown[]): Promise<unknown> {
    return this.callRaw(method, args, Timeouts[method] ?? Short);
  }

  private async callRaw(method: string, args: unknown, timeout: number): Promise<unknown> {
    const conn = await this.ensureConnected();
    return conn.call(method, args, timeout);
  }

  private ensureConnected(): Promise<Connection> {
    if (this.conn?.alive) return Promise.resolve(this.conn);
    this.connecting ??= this.connect().finally(() => { this.connecting = null; });
    return this.connecting;
  }

  private async connect(): Promise<Connection> {
    if (this.disposed) throw new OfflineError('Closed.');
    // Do not hammer a PC that is off: one attempt every few seconds, the error in between
    if (Date.now() < this.retryAfter) throw new OfflineError(this.lastError ?? 'Not connected.');
    this.conn?.close();
    this.conn = null;
    try {
      const conn = await Connection.open(this.server.host, this.server.port, this.server.hash);
      const hello = await conn.call('hello', { name: machineName() }, Short) as { version?: number } | null;
      if (hello?.version !== ProtocolVersion) {
        conn.close();
        throw versionMismatch();
      }
      this.conn = conn;
      this.lastError = null;
      this.server.lastConnected = new Date().toISOString();
      this.onConnected();
      return conn;
    } catch (e) {
      this.lastError = describe(e);
      this.retryAfter = Date.now() + 5000;
      throw new OfflineError(this.lastError);
    }
  }
}

// A ServerHost whose every method goes over the connection
export function remoteServerHost(remote: RemoteHost): ServerHost {
  return new Proxy({}, { get: (_, method: string) => (...args: unknown[]) => remote.call(method as HostMethod, args) }) as ServerHost;
}

function describe(e: unknown): string {
  if (e instanceof OfflineError || e instanceof PinMismatchError) return e.message;
  if (e instanceof RemoteError) {
    return e.code === 'unpaired' || e.code === 'protocol' ? e.message : e.message;
  }
  const code = (e as NodeJS.ErrnoException)?.code;
  switch (code) {
    case 'ECONNREFUSED': return 'The PC answers, but Flamekeeper is not listening there (remote access off, or Flamekeeper closed).';
    case 'ETIMEDOUT': case 'EHOSTUNREACH': case 'ENETUNREACH': case 'TIMEOUT':
      return 'The PC does not answer (off, asleep, other network, or the firewall blocks the port).';
    case 'ENOTFOUND': case 'EAI_AGAIN': return 'The PC name is not found on the network. Try its IP address.';
    case 'ECONNRESET': case 'EPIPE': return 'The connection was closed by the other PC.';
  }
  if (/handshake|SSL|TLS|certificate/i.test((e as Error)?.message ?? '')) return 'The secure connection failed. Is that PC\'s Flamekeeper the same version?';
  return (e as Error)?.message ?? String(e);
}

// ================= Pairing =================

const serverFrom = (name: string, host: string, port: number, hash: string): KnownServer =>
  ({ name, host, port, hash, pairedAt: new Date().toISOString(), lastConnected: new Date().toISOString() });

// Connects without a pin, checks the code both ways and returns the server to remember
export async function pair(host: string, port: number, code: string, user: string): Promise<KnownServer> {
  let conn: Connection;
  try { conn = await Connection.open(host, port, null); } catch (e) { throw new OfflineError(describe(e)); }
  try {
    const hello = await conn.call('pair.hello', null, Short) as { version?: number; nonce?: string } | null;
    if (hello?.version !== ProtocolVersion) throw versionMismatch();
    const serverNonce = Buffer.from(hello.nonce ?? '', 'base64');
    const clientNonce = crypto.randomBytes(16);
    const serverHash = Buffer.from(conn.serverHash, 'hex');
    const clientHash = Buffer.from((await getIdentity()).hash, 'hex');
    const key = await pairKey(code, serverNonce, clientNonce);
    const proof = pairProof(key, 'client', serverHash, clientHash, serverNonce, clientNonce);
    const reply = await conn.call('pair.proof', {
      nonce: clientNonce.toString('base64'),
      proof: proof.toString('base64'),
      name: user.trim() || machineName(),
      pc: pcLabel(),
    }, 30_000) as { proof?: string; name?: string } | null;
    const expected = pairProof(key, 'server', serverHash, clientHash, serverNonce, clientNonce);
    if (!sameBytes(expected, Buffer.from(reply?.proof ?? '', 'base64')))
      throw new OfflineError('The other side could not prove it knows the code. Something may be intercepting the connection; nothing was saved.');
    return serverFrom(reply?.name ?? host, host, port, conn.serverHash);
  } finally {
    conn.close();
  }
}

// Without a code: asks the owner of that PC for access and waits until they approve or deny it. pending(serverName,
// checkCode) is called once the request is in; the owner sees the same check code. Null when cancelled here.
export async function requestAccess(host: string, port: number, user: string, pending: (serverName: string, match: string) => void, signal: AbortSignal): Promise<KnownServer | null> {
  let conn: Connection;
  try { conn = await Connection.open(host, port, null); } catch (e) { throw new OfflineError(describe(e)); }
  const abort = () => conn.close();
  signal.addEventListener('abort', abort, { once: true });
  try {
    const reply = await conn.call('pair.request', { name: user.trim(), pc: pcLabel() }, Short) as { version?: number; name?: string } | null;
    if (reply?.version !== ProtocolVersion) throw versionMismatch();
    const serverName = reply.name ?? host;
    pending(serverName, matchCode(Buffer.from(conn.serverHash, 'hex'), Buffer.from((await getIdentity()).hash, 'hex')));
    for (;;) {
      const wait = await conn.call('pair.wait', null, 60_000) as { state?: string } | null;
      if (wait?.state === 'approved') return serverFrom(serverName, host, port, conn.serverHash);
      if (wait?.state === 'denied') throw new RemoteError('denied', `The owner of ${serverName} denied the request.`);
    }
  } catch (e) {
    if (signal.aborted) return null;
    throw e;
  } finally {
    signal.removeEventListener('abort', abort);
    conn.close();
  }
}

// ================= One TLS connection with numbered requests =================

class Connection {
  private readonly pending = new Map<number, { resolve: (m: Message) => void; reject: (e: Error) => void }>();
  private nextId = 0;
  alive = true;

  private constructor(private readonly socket: tls.TLSSocket, readonly serverHash: string) {
    const reader = new FrameReader();
    socket.on('data', (chunk: Buffer) => {
      let messages: Message[];
      try { messages = reader.push(chunk); } catch { this.close(); return; }
      for (const m of messages) this.pending.get(m.id)?.resolve(m);
    });
    socket.on('close', () => this.close());
    socket.on('error', () => this.close());
  }

  static async open(host: string, port: number, pin: string | null): Promise<Connection> {
    const identity = await getIdentity();
    return new Promise((resolve, reject) => {
      let settled = false;
      const socket = tls.connect({
        host, port,
        key: identity.key,
        cert: identity.cert,
        servername: 'flamekeeper',
        minVersion: 'TLSv1.2',
        // Self-signed: the pinned hash is the trust, not a certificate authority
        rejectUnauthorized: false,
        checkServerIdentity: () => undefined,
      });
      const done = (e: Error | null, c?: Connection) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (e != null) {
          socket.destroy();
          reject(e);
        } else resolve(c!);
      };
      const timer = setTimeout(() => done(Object.assign(new Error('timeout'), { code: 'TIMEOUT' })), 10_000);
      socket.once('error', (e) => done(e));
      socket.once('secureConnect', () => {
        const raw = socket.getPeerCertificate(false)?.raw;
        if (raw == null) return done(new Error('The other PC presented no certificate.'));
        const seen = hashOf(raw);
        if (pin != null && seen.toLowerCase() !== pin.toLowerCase()) return done(new PinMismatchError());
        done(null, new Connection(socket, seen));
      });
    });
  }

  async call(method: string, args: unknown, timeout: number): Promise<unknown> {
    if (!this.alive) throw new OfflineError('The connection was lost.');
    const id = ++this.nextId;
    const reply = await new Promise<Message>((resolve, reject) => {
      const timer = timeout > 0 ? setTimeout(() => {
        this.pending.delete(id);
        reject(new OfflineError('The other PC did not answer in time.'));
      }, timeout) : null;
      this.pending.set(id, {
        resolve: (m) => { if (timer) clearTimeout(timer); this.pending.delete(id); resolve(m); },
        reject: (e) => { if (timer) clearTimeout(timer); this.pending.delete(id); reject(e); },
      });
      this.socket.write(frame({ id, m: method, a: args }));
    });
    if (reply.ok === true) return reply.r ?? null;
    throw new RemoteError(reply.c ?? 'error', reply.e ?? 'The other PC reported an error.');
  }

  close(): void {
    if (!this.alive) return;
    this.alive = false;
    for (const p of [...this.pending.values()]) p.reject(new OfflineError('The connection was lost.'));
    this.socket.destroy();
  }
}
