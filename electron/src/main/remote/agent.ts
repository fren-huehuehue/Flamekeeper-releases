import crypto from 'node:crypto';
import tls from 'node:tls';
import { DefaultPcSettings, HostMethods, prettyHash, type HostMethod, type PcSettings } from '../../shared/types';
import type { LocalHost } from '../localHost';
import { machineName } from '../settings';
import { PairLifetimeMs, PairMaxAttempts, hashOf, matchCode, newPairCode, pairKey, pairProof, sameBytes, type Identity } from './identity';
import {
  FrameReader, ProtocolVersion, RemoteError, frame, isAllowedPeer, plainAddress, who, type Message, type PairedClient, type RemoteStore,
} from './protocol';

// Lets paired PCs manage the server on this PC: a TCP listener with TLS where both sides present their Flamekeeper
// certificate (mutual TLS). A connection whose certificate is not paired may only do the pairing handshake: with the
// code shown here, or by sending an access request that the owner approves here (Remote tab, or "fk approve").

export interface AccessRequest {
  id: number;
  name: string;
  pc: string | null;
  address: string;
  hash: string;
  match: string;
  at: Date;
  who: string;
  decided: Promise<boolean>;
  decide(approve: boolean): void;
}

interface Connection { hash: string; socket: tls.TLSSocket; address: string }

export const MaxRequests = 5;

export class AgentServer {
  private server: tls.Server | null = null;
  port = 0;
  private readonly connections = new Map<number, Connection>();
  private nextConnection = 0;
  private requests: AccessRequest[] = [];
  private nextRequest = 0;
  private code: string | null = null;
  private codeUntil = 0;
  private attempts = 0;
  private readonly identityHash: Buffer;

  // A device paired, connected or the pairing code expired
  onChange: () => void = () => {};
  // Someone asks for access
  onRequest: (r: AccessRequest) => void = () => {};

  constructor(private readonly host: LocalHost, private readonly store: RemoteStore, private readonly identity: Identity, private readonly saveStore: () => void) {
    this.identityHash = Buffer.from(identity.hash, 'hex');
  }

  get listening() { return this.server != null; }
  get fingerprint() { return prettyHash(this.identity.hash); }
  get connectionCount() { return this.connections.size; }

  // Addresses a device is connected from right now (empty when it is not connected)
  connectedFrom(hash: string): string[] {
    return [...new Set([...this.connections.values()].filter((c) => c.hash === hash).map((c) => c.address))];
  }

  async start(port: number): Promise<void> {
    this.stop(true);
    const server = tls.createServer({
      key: this.identity.key,
      cert: this.identity.cert,
      requestCert: true,
      // Self-signed on both sides: trust is the pinned hash, checked per message
      rejectUnauthorized: false,
      minVersion: 'TLSv1.2',
      handshakeTimeout: 10_000,
    }, (socket) => this.handle(socket));
    server.on('connection', (raw) => {
      if (!isAllowedPeer(raw.remoteAddress) || this.connections.size >= 16) raw.destroy();
    });
    server.on('tlsClientError', () => { /* not speaking TLS, or gave up */ });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      // FLAMEKEEPER_LISTEN=127.0.0.1 for tests: no Windows Firewall question for a loopback-only port
      server.listen(port, process.env.FLAMEKEEPER_LISTEN ?? '::', () => {
        server.off('error', reject);
        resolve();
      });
    });
    server.on('error', (e) => this.host.log(`Remote access error: ${e.message}`));
    this.server = server;
    this.port = port;
    this.host.log(`Remote access on: listening on port ${port} (TCP). Fingerprint ${this.fingerprint}.`);
  }

  stop(quiet = false): void {
    if (this.server == null) return;
    this.server.close();
    this.server = null;
    for (const c of this.connections.values()) c.socket.destroy();
    this.connections.clear();
    this.cancelPairing();
    if (!quiet) this.host.log('Remote access off.');
  }

  // ================= Pairing =================

  openPairing(): string {
    this.code = newPairCode();
    this.codeUntil = Date.now() + PairLifetimeMs;
    this.attempts = 0;
    this.host.log('Pairing open for 2 minutes.');
    return this.code;
  }

  cancelPairing(): void {
    this.code = null;
  }

  pairingState(): { code: string | null; secondsLeft: number } {
    if (this.code != null && Date.now() > this.codeUntil) {
      this.code = null;
      this.host.log('Pairing code expired.');
    }
    return { code: this.code, secondsLeft: this.code == null ? 0 : Math.max(0, Math.round((this.codeUntil - Date.now()) / 1000)) };
  }

  // ================= Access requests (pairing without a code) =================

  openRequests(): AccessRequest[] {
    return [...this.requests];
  }

  // Approves or denies an open request; false when it no longer exists
  decide(id: number, approve: boolean): boolean {
    const request = this.requests.find((r) => r.id === id);
    if (request == null) return false;
    this.requests = this.requests.filter((r) => r !== request);
    if (approve) {
      this.addClient({ name: request.name, pc: request.pc, hash: request.hash, pairedAt: new Date().toISOString(), lastSeen: new Date().toISOString(), lastAddress: request.address });
      this.host.log(`Access approved for ${request.who} (${request.address}). Fingerprint ${prettyHash(request.hash)}.`);
    } else this.host.log(`Access denied for ${request.who} (${request.address}).`);
    request.decide(approve);
    this.onChange();
    return true;
  }

  private addClient(client: PairedClient): void {
    this.store.clients = [...this.store.clients.filter((c) => c.hash !== client.hash), client];
    this.saveStore();
  }

  private requestAccess(args: Record<string, unknown>, clientHash: string, address: string, current: AccessRequest | null): { request: AccessRequest; reply: unknown } {
    let name = String(args.name ?? '').trim();
    let pc = typeof args.pc === 'string' ? args.pc.trim() : null;
    if (name.length < 2) throw new RemoteError('protocol', 'A name is needed to ask for access.');
    if (name.length > 40) name = name.slice(0, 40);
    if (pc != null && pc.length > 60) pc = pc.slice(0, 60);
    if (current != null) throw new RemoteError('protocol', 'Already asked.');
    // One open request per device; a new one replaces the old
    for (const old of this.requests.filter((r) => r.hash === clientHash)) old.decide(false);
    this.requests = this.requests.filter((r) => r.hash !== clientHash);
    if (this.requests.length >= MaxRequests) throw new RemoteError('busy', 'That PC has too many open access requests. Try again later.');
    let decide!: (approve: boolean) => void;
    const decided = new Promise<boolean>((resolve) => { decide = resolve; });
    const request: AccessRequest = {
      id: ++this.nextRequest, name, pc, address, hash: clientHash,
      match: matchCode(this.identityHash, Buffer.from(clientHash, 'hex')),
      at: new Date(), who: who({ name, pc }), decided, decide,
    };
    this.requests.push(request);
    this.host.log(`Access request #${request.id} from ${request.who} (${address}), check code ${request.match}. Approve on the Remote tab or with: fk approve ${request.id}`);
    this.onChange();
    this.onRequest(request);
    return { request, reply: { id: request.id, name: machineName(), version: ProtocolVersion } };
  }

  // Waits up to 5 s for the owner's decision; the client keeps asking on the same connection. Short rounds, because a
  // client that gave up is only noticed when its next question does not come.
  private async waitForDecision(request: AccessRequest | null): Promise<{ state: string; name: string }> {
    if (request == null) throw new RemoteError('protocol', 'pair.request first.');
    const result = await Promise.race([request.decided, new Promise<null>((r) => setTimeout(() => r(null), 5000))]);
    return { state: result == null ? 'pending' : result ? 'approved' : 'denied', name: machineName() };
  }

  private withdraw(request: AccessRequest): void {
    if (!this.requests.includes(request)) return;
    this.requests = this.requests.filter((r) => r !== request);
    request.decide(false);
    this.host.log(`Access request #${request.id} from ${request.who} withdrawn.`);
    this.onChange();
  }

  revoke(hash: string): void {
    const client = this.store.clients.find((c) => c.hash === hash);
    this.store.clients = this.store.clients.filter((c) => c.hash !== hash);
    this.saveStore();
    for (const [id, c] of this.connections) {
      if (c.hash !== hash) continue;
      c.socket.destroy();
      this.connections.delete(id);
    }
    this.host.log(`${client != null ? who(client) : 'Paired device'} removed; they can no longer connect.`);
    this.onChange();
  }

  private paired(hash: string): PairedClient | undefined {
    return this.store.clients.find((c) => c.hash === hash);
  }

  // ================= Connections =================

  private handle(socket: tls.TLSSocket): void {
    const peer = socket.getPeerCertificate(false);
    if (peer?.raw == null) {
      socket.destroy();
      return;
    }
    const clientHash = hashOf(peer.raw);
    const address = plainAddress(socket.remoteAddress);
    const id = ++this.nextConnection;
    this.connections.set(id, { hash: clientHash, socket, address });
    this.onChange();

    const reader = new FrameReader();
    let serverNonce: Buffer | null = null;
    let request: AccessRequest | null = null;
    let pairingQueue = Promise.resolve();
    const send = (message: Message) => { if (!socket.destroyed) socket.write(frame(message)); };

    socket.setTimeout(120_000, () => socket.destroy());
    socket.on('error', () => { /* dropped */ });
    socket.on('close', () => {
      this.connections.delete(id);
      if (request != null) this.withdraw(request);
      this.onChange();
    });
    socket.on('data', (chunk: Buffer) => {
      let messages: Message[];
      try { messages = reader.push(chunk); } catch { socket.destroy(); return; }
      for (const message of messages) {
        const reqId = typeof message.id === 'number' ? message.id : 0;
        const method = typeof message.m === 'string' ? message.m : '';
        const client = this.paired(clientHash);
        if (client == null || method.startsWith('pair.')) {
          // Not paired: pairing only, one message at a time (a paired PC may pair again too)
          const args = (message.a != null && typeof message.a === 'object' && !Array.isArray(message.a) ? message.a : {}) as Record<string, unknown>;
          pairingQueue = pairingQueue.then(async () => {
            let reply: Message;
            try {
              let result: unknown;
              switch (method) {
                case 'pair.hello': {
                  const { code } = this.pairingState();
                  if (code == null) throw new RemoteError('closed', "Pairing is not open on that PC. Click 'Pair a device' there first.");
                  serverNonce = crypto.randomBytes(16);
                  result = { nonce: serverNonce.toString('base64'), name: machineName(), version: ProtocolVersion };
                  break;
                }
                case 'pair.proof': result = await this.pairProof(args, serverNonce, clientHash, address); break;
                case 'pair.request': {
                  const r = this.requestAccess(args, clientHash, address, request);
                  request = r.request;
                  result = r.reply;
                  break;
                }
                case 'pair.wait': result = await this.waitForDecision(request); break;
                case 'hello': throw new RemoteError('unpaired', 'This PC is not paired with that server (any more). Pair it again.');
                default: throw new RemoteError('unpaired', 'Not paired.');
              }
              reply = { id: reqId, ok: true, r: result };
            } catch (e) {
              reply = fail(reqId, e);
            }
            send(reply);
            const state = (reply.r as { state?: string } | undefined)?.state;
            if ((client == null && reply.ok !== true && method !== 'pair.hello' && method !== 'pair.request') || state === 'denied') socket.end();
          });
          continue;
        }

        if (method === 'hello') {
          this.host.log(`${who(client)} connected from ${address}.`);
          client.lastSeen = new Date().toISOString();
          client.lastAddress = address;
          this.saveStore();
          this.onChange();
        }
        // Paired: requests run side by side (a status poll must not wait for an update to finish)
        void this.dispatch(method, Array.isArray(message.a) ? message.a : [])
          .then((r) => send({ id: reqId, ok: true, r: r ?? null }), (e) => send(fail(reqId, e)));
      }
    });
  }

  private async pairProof(args: Record<string, unknown>, serverNonce: Buffer | null, clientHash: string, address: string): Promise<unknown> {
    if (serverNonce == null) throw new RemoteError('protocol', 'pair.hello first.');
    const { code } = this.pairingState();
    if (code == null) throw new RemoteError('closed', 'The pairing code has expired. Make a new one on that PC.');
    const clientNonce = Buffer.from(String(args.nonce ?? ''), 'base64');
    const proof = Buffer.from(String(args.proof ?? ''), 'base64');
    let name = String(args.name ?? '?').trim();
    if (name.length > 40) name = name.slice(0, 40);
    let pc = typeof args.pc === 'string' ? args.pc.trim() : null;
    if (pc != null && pc.length > 60) pc = pc.slice(0, 60);
    if (clientNonce.length !== 16) throw new RemoteError('protocol', 'Invalid nonce.');

    const clientHashBytes = Buffer.from(clientHash, 'hex');
    const key = await pairKey(code, serverNonce, clientNonce);
    const expected = pairProof(key, 'client', this.identityHash, clientHashBytes, serverNonce, clientNonce);
    if (!sameBytes(expected, proof)) {
      if (++this.attempts >= PairMaxAttempts) {
        this.code = null;
        this.host.log(`Pairing closed after ${PairMaxAttempts} wrong codes (last from ${address}).`);
      } else this.host.log(`Wrong pairing code from ${address}.`);
      this.onChange();
      throw new RemoteError('badcode', 'Wrong code.');
    }

    this.code = null; // one device per code
    this.addClient({ name, pc, hash: clientHash, pairedAt: new Date().toISOString(), lastSeen: new Date().toISOString(), lastAddress: address });
    this.host.log(`Paired with ${name}${pc != null ? ` on ${pc}` : ''} (${address}). Fingerprint ${prettyHash(clientHash)}.`);
    this.onChange();
    const serverProof = pairProof(key, 'server', this.identityHash, clientHashBytes, serverNonce, clientNonce);
    return { proof: serverProof.toString('base64'), name: machineName() };
  }

  private async dispatch(method: string, args: unknown[]): Promise<unknown> {
    if (method === 'hello') return { name: machineName(), version: ProtocolVersion };
    if (!(HostMethods as readonly string[]).includes(method))
      throw new RemoteError('protocol', `Unknown request '${method}'. Is the other Flamekeeper a different version?`);
    if (method === 'saveSettings') args = [cleanSettings(args[0], await this.host.settings())];
    const fn = this.host[method as HostMethod] as (...a: unknown[]) => Promise<unknown>;
    return fn.apply(this.host, args);
  }
}

function fail(id: number, e: unknown): Message {
  return { id, ok: false, e: e instanceof Error ? e.message : String(e), c: e instanceof RemoteError ? e.code : 'error' };
}

// Settings from another PC: only known keys with the right types. A key the other (older) Flamekeeper does not know
// keeps its current value here.
function cleanSettings(value: unknown, current: PcSettings): PcSettings {
  if (value == null || typeof value !== 'object') throw new RemoteError('protocol', 'No settings.');
  const v = value as Record<string, unknown>;
  const out = { ...current };
  for (const key of Object.keys(DefaultPcSettings) as (keyof PcSettings)[]) {
    if (typeof v[key] === typeof DefaultPcSettings[key]) (out as Record<string, unknown>)[key] = v[key];
  }
  return out;
}
