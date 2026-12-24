import fs from 'node:fs';
import type { PlayerInfo } from '../shared/types';

// Who is in the game, read from enshrouded_server.log. The server has no query or admin interface, but it logs every
// join and leave:
//   [I 00:01:39,744] [online] Added peer 0(1) (steamid:76561190000000002)
//   [I 00:01:45,472] [server] Machine '1': Player '0(0)' logged in
//   [I 00:01:45,474] [server] Player 'Player1' logged in with Permissions:
//   [I 01:48:21,546] [server] Remove Player 'Player1'
// A dropped connection skips the Remove Player line and only ends the session handle from the Machine line:
//   [I 20:09:33,616] [session] Player removed. Player handle: 0(0)
// Times are counted from the server start. The log is read incrementally and starts over for a new run.

const Time = /^\[\w (\d+):(\d\d):(\d\d)/;
const Peer = /\] Added peer (\d+)\(\d+\) \(steamid:(\d+)\)/;
const Machine = /\] Machine '\d+': Player '((\d+)\(\d+\))' logged in/;
const Login = /\] Player '(.+)' logged in with Permissions/;
const Leave = /\] Remove Player '(.+)'$/;
const Dropped = /\] Player removed\. Player handle: (\d+\(\d+\))/;

interface Online { name: string; handle: string | null; steamId: string | null; since: Date | null }

export class PlayerTracker {
  private file: string | null = null;
  private runStart = 0;
  private position = 0;
  private peers = new Map<number, string>();
  private loggingIn: { slot: number; handle: string } | null = null;
  private online: Online[] = [];

  // The players of the run that started at runStart, or nobody when the server is off
  players(logPath: string | null, runStart: Date | null): PlayerInfo[] {
    if (runStart == null || logPath == null) {
      this.reset(null, 0);
      return [];
    }
    if (logPath !== this.file || runStart.getTime() !== this.runStart) this.reset(logPath, runStart.getTime());
    try { this.readNew(); } catch { /* locked for a moment; next time */ }
    return this.online.map((p) => ({ name: p.name, steamId: p.steamId, since: p.since?.toISOString() ?? null }));
  }

  private reset(file: string | null, runStart: number): void {
    this.file = file;
    this.runStart = runStart;
    this.position = 0;
    this.peers.clear();
    this.loggingIn = null;
    this.online = [];
  }

  private readNew(): void {
    if (this.file == null || !fs.existsSync(this.file)) return;
    const stat = fs.statSync(this.file);
    // A log older than the run is the previous run's; the server writes a fresh one shortly after start
    if (stat.mtimeMs < this.runStart - 5000) return;
    if (stat.size < this.position) this.reset(this.file, this.runStart); // rotated
    if (stat.size === this.position) return;
    const buffer = Buffer.alloc(stat.size - this.position);
    const fd = fs.openSync(this.file, 'r');
    let read: number;
    try { read = fs.readSync(fd, buffer, 0, buffer.length, this.position); } finally { fs.closeSync(fd); }
    const end = buffer.lastIndexOf(0x0a, read - 1);
    if (end < 0) return; // no complete line yet
    this.position += end + 1;
    for (const line of buffer.subarray(0, end).toString('utf8').split('\n')) this.parse(line.replace(/\r$/, ''));
  }

  private parse(line: string): void {
    let m: RegExpExecArray | null;
    if ((m = Peer.exec(line))) this.peers.set(Number(m[1]), m[2]!);
    else if ((m = Machine.exec(line))) this.loggingIn = { slot: Number(m[2]), handle: m[1]! };
    else if ((m = Login.exec(line))) {
      const name = m[1]!;
      const steamId = this.loggingIn != null ? this.peers.get(this.loggingIn.slot) ?? null : null;
      const handle = this.loggingIn?.handle ?? null;
      this.loggingIn = null;
      this.online = this.online.filter((p) => p.name !== name);
      this.online.push({ name, handle, steamId, since: this.at(line) });
    } else if ((m = Leave.exec(line))) {
      const name = m[1]!;
      this.online = this.online.filter((p) => p.name !== name);
    } else if ((m = Dropped.exec(line))) {
      const handle = m[1]!;
      this.online = this.online.filter((p) => p.handle !== handle);
    }
  }

  private at(line: string): Date | null {
    const m = Time.exec(line);
    if (m == null) return null;
    return new Date(this.runStart + ((Number(m[1]) * 60 + Number(m[2])) * 60 + Number(m[3])) * 1000);
  }
}
