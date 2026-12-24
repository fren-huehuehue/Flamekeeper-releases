import 'reflect-metadata';
import crypto, { webcrypto } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import * as x509 from '@peculiar/x509';
import { safeStorage } from 'electron';
import { dataDir, machineName, writeAtomic } from '../settings';

// Each Flamekeeper (per Windows user, per PC) has one self-signed certificate. It identifies this PC when it manages
// another one (client certificate) and when others manage it (server certificate). The private key is kept in
// identity.json, encrypted for this Windows user (DPAPI through Electron's safeStorage).

export interface Identity {
  cert: string;       // PEM
  key: string;        // PEM
  hash: string;       // SHA-256 of the certificate (DER), upper case hex; what both sides pin
}

let cached: Identity | null = null;
export let identityIsNew = false;

const file = () => path.join(dataDir(), 'identity.json');

export async function getIdentity(): Promise<Identity> {
  if (cached != null) return cached;
  try {
    const stored = JSON.parse(fs.readFileSync(file(), 'utf8')) as { cert: string; key: string; protected: boolean };
    const key = stored.protected ? (await safeStorage.decryptStringAsync(Buffer.from(stored.key, 'base64'))).result : stored.key;
    const cert = new crypto.X509Certificate(stored.cert);
    if (new Date(cert.validTo).getTime() > Date.now() + 30 * 86400_000) {
      cached = { cert: stored.cert, key, hash: hashOf(cert.raw) };
      return cached;
    }
  } catch { /* none yet, or unreadable: make a new one */ }

  x509.cryptoProvider.set(webcrypto as unknown as Parameters<typeof x509.cryptoProvider.set>[0]);
  const algorithm = { name: 'ECDSA', namedCurve: 'P-256', hash: 'SHA-256' };
  const keys = await webcrypto.subtle.generateKey(algorithm, true, ['sign', 'verify']) as webcrypto.CryptoKeyPair;
  const serial = crypto.randomBytes(16);
  serial[0] = (serial[0]! & 0x7f) | 0x01;
  const now = Date.now();
  const cert = await x509.X509CertificateGenerator.createSelfSigned({
    serialNumber: serial.toString('hex'),
    name: `CN=Flamekeeper ${machineName()}`,
    notBefore: new Date(now - 86400_000),
    notAfter: new Date(now + 20 * 365 * 86400_000),
    signingAlgorithm: algorithm,
    keys,
    extensions: [
      new x509.KeyUsagesExtension(x509.KeyUsageFlags.digitalSignature, true),
      new x509.ExtendedKeyUsageExtension(['1.3.6.1.5.5.7.3.1', '1.3.6.1.5.5.7.3.2'], false), // server and client authentication
    ],
  });
  const pkcs8 = Buffer.from(await webcrypto.subtle.exportKey('pkcs8', keys.privateKey));
  const keyPem = `-----BEGIN PRIVATE KEY-----\n${pkcs8.toString('base64').replace(/(.{64})/g, '$1\n').trimEnd()}\n-----END PRIVATE KEY-----\n`;
  const certPem = cert.toString('pem');
  const protect = await safeStorage.isAsyncEncryptionAvailable();
  writeAtomic(file(), JSON.stringify({
    cert: certPem,
    key: protect ? (await safeStorage.encryptStringAsync(keyPem)).toString('base64') : keyPem,
    protected: protect,
  }, null, 2));
  identityIsNew = true;
  cached = { cert: certPem, key: keyPem, hash: hashOf(Buffer.from(cert.rawData)) };
  return cached;
}

export const hashOf = (der: Buffer) => crypto.createHash('sha256').update(der).digest('hex').toUpperCase();

// ---------- Pairing ----------

// The PC with the server shows a one-time code, the other PC types it in. Both prove they know the code with an HMAC
// over both certificates, so a machine in the middle (which would present other certificates) cannot take part. The
// code is 8 characters (40 bits) and stretched with PBKDF2, so guessing it from a captured proof within the 2 minutes
// it is valid is not feasible; the server closes pairing after 5 wrong tries.

// Crockford base32: no I, L, O, U
const Alphabet = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
export const PairIterations = 200_000;
export const PairLifetimeMs = 2 * 60_000;
export const PairMaxAttempts = 5;

export function newPairCode(): string {
  const chars = Array.from({ length: 8 }, () => Alphabet[crypto.randomInt(Alphabet.length)]!);
  return chars.slice(0, 4).join('') + '-' + chars.slice(4).join('');
}

// Typing aid: lower case, spaces and dashes, O for 0 and I/L for 1 are all accepted
export function normalizeCode(code: string): string {
  let out = '';
  for (const ch of code.toUpperCase()) {
    const c = ch === 'O' ? '0' : ch === 'I' || ch === 'L' ? '1' : ch;
    if (Alphabet.includes(c)) out += c;
  }
  return out;
}

export const codeLooksValid = (code: string) => normalizeCode(code).length === 8;

export function pairKey(code: string, serverNonce: Buffer, clientNonce: Buffer): Promise<Buffer> {
  const salt = Buffer.concat([Buffer.from('flamekeeper-pair-v1', 'ascii'), serverNonce, clientNonce]);
  return new Promise((resolve, reject) =>
    crypto.pbkdf2(Buffer.from(normalizeCode(code), 'ascii'), salt, PairIterations, 32, 'sha256', (e, key) => (e ? reject(e) : resolve(key))));
}

export function pairProof(key: Buffer, role: 'client' | 'server', serverHash: Buffer, clientHash: Buffer, serverNonce: Buffer, clientNonce: Buffer): Buffer {
  return crypto.createHmac('sha256', key).update(Buffer.concat([Buffer.from(role, 'ascii'), serverHash, clientHash, serverNonce, clientNonce])).digest();
}

// For pairing by request (no code): both sides show this; when they match, nobody sits in between
export function matchCode(serverHash: Buffer, clientHash: Buffer): string {
  const h = crypto.createHash('sha256').update(Buffer.concat([Buffer.from('flamekeeper-match-v1', 'ascii'), serverHash, clientHash])).digest();
  const n = h.readUInt32LE(0) % 1_000_000;
  const three = (x: number) => String(x).padStart(3, '0');
  return `${three(Math.floor(n / 1000))} ${three(n % 1000)}`;
}

export const sameBytes = (a: Buffer, b: Buffer) => a.length === b.length && crypto.timingSafeEqual(a, b);
