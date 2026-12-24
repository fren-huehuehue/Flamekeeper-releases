import net from 'node:net';
import { formatDate, formatSpan } from '../../shared/types';
import { machineName, profile } from '../settings';
import type { AccessRequest, AgentServer } from './agent';
import { who, type RemoteStore } from './protocol';

// Lets the owner handle remote access from PowerShell (fk.ps1) while Flamekeeper runs: list and approve or deny
// access requests, list and remove paired devices, open a pairing code. A named pipe on this PC; one command line
// in, plain text out.

export const pipeName = () => `\\\\.\\pipe\\flamekeeper-${profile() ?? 'default'}`;

export class CommandPipe {
  private server: net.Server | null = null;
  private closed = false;

  constructor(private readonly agent: () => AgentServer | null, private readonly store: RemoteStore, private readonly removeClient: (hash: string) => void) {
    this.listen();
  }

  private listen(): void {
    if (this.closed) return;
    const server = net.createServer((socket) => this.serve(socket));
    server.on('error', () => {
      // Another Flamekeeper owns the name; try again later
      server.close();
      if (this.server === server) this.server = null;
      setTimeout(() => this.listen(), 5000);
    });
    server.listen(pipeName());
    this.server = server;
  }

  dispose(): void {
    this.closed = true;
    this.server?.close();
  }

  private serve(socket: net.Socket): void {
    let text = '';
    socket.setEncoding('utf8');
    socket.setTimeout(10_000, () => socket.destroy());
    socket.on('error', () => { /* client gone */ });
    socket.on('data', (chunk: string) => {
      text += chunk;
      const end = text.indexOf('\n');
      if (end < 0) return;
      socket.removeAllListeners('data');
      let answer: string;
      try { answer = this.run(text.slice(0, end).trim()); } catch (e) { answer = 'Error: ' + (e as Error).message; }
      socket.end(answer.trimEnd() + '\n');
    });
  }

  private run(line: string): string {
    const space = line.indexOf(' ');
    const command = (space < 0 ? line : line.slice(0, space)).toLowerCase() || 'help';
    const arg = space < 0 ? '' : line.slice(space + 1).trim();
    const agent = this.agent();
    const machine = machineName();

    switch (command) {
      case 'status':
        return agent?.listening
          ? `Remote access on ${machine}, port ${agent.port}, ${agent.connectionCount} connected. Fingerprint ${agent.fingerprint}.\n${agent.openRequests().length} open request(s).`
          : `Remote access is off on ${machine}. Turn it on in Flamekeeper, Remote tab.`;

      case 'requests': {
        const list = agent?.openRequests() ?? [];
        if (list.length === 0) return 'No open access requests.';
        return ['Open access requests:',
          ...list.map((r) => `  #${r.id}  ${r.who}  from ${r.address}  check code ${r.match}  (${formatSpan(Date.now() - r.at.getTime())} ago)`),
          'Approve with: fk approve <number or name>   Deny with: fk deny <number or name>',
          'The check code must be the same as the one shown on their screen.'].join('\n');
      }

      case 'approve':
      case 'deny': {
        if (agent == null) return 'Remote access is off.';
        const { request, problem } = find(agent.openRequests(), arg);
        if (request == null) return problem;
        const approve = command === 'approve';
        if (!agent.decide(request.id, approve)) return 'That request is no longer open.';
        return approve ? `Approved: ${request.who} can now manage this server.` : `Denied: ${request.who}.`;
      }

      case 'devices': {
        if (this.store.clients.length === 0) return 'No paired devices.';
        return ['Paired devices:',
          ...this.store.clients.map((c) => {
            const live = agent?.connectedFrom(c.hash) ?? [];
            const state = live.length > 0 ? `connected now from ${live.join(', ')}` : c.lastSeen != null ? `last seen ${formatDate(c.lastSeen, 'short')}` : 'never connected';
            return `  ${who(c)}  -  ${state}`;
          }),
          'Remove with: fk remove <name>'].join('\n');
      }

      case 'remove': {
        if (arg.length === 0) return 'Which device? fk remove <name>';
        const matches = this.store.clients.filter((c) => c.name.toLowerCase() === arg.toLowerCase() || c.pc?.toLowerCase() === arg.toLowerCase());
        if (matches.length === 0) return `No paired device called '${arg}'. See: fk devices`;
        if (matches.length > 1) return `More than one device matches '${arg}'. Remove it on the Remote tab.`;
        this.removeClient(matches[0]!.hash);
        return `Removed: ${who(matches[0]!)} can no longer connect.`;
      }

      case 'pair': {
        if (!agent?.listening) return 'Remote access is off. Turn it on in Flamekeeper, Remote tab.';
        return `Pairing code: ${agent.openPairing()}  (2 minutes, one device). On the other PC: Remote > Add a PC.`;
      }

      default:
        return [
          'fk status             remote access on/off, port, fingerprint',
          'fk requests           open access requests',
          'fk approve <nr|name>  let them in (check the code with them first)',
          'fk deny <nr|name>     refuse',
          'fk devices            paired devices and who is connected now',
          'fk remove <name>      throw a device out',
          'fk pair               show a pairing code (2 minutes)',
        ].join('\n');
    }
  }
}

function find(list: AccessRequest[], arg: string): { request: AccessRequest | null; problem: string } {
  if (list.length === 0) return { request: null, problem: 'No open access requests.' };
  if (arg.length === 0) {
    return list.length === 1 ? { request: list[0]!, problem: '' } : { request: null, problem: 'There is more than one request; say which: fk requests' };
  }
  const key = arg.replace(/^#/, '');
  const match = list.filter((r) => String(r.id) === key || r.name.toLowerCase() === arg.toLowerCase());
  if (match.length === 1) return { request: match[0]!, problem: '' };
  return { request: null, problem: match.length === 0 ? `No open request '${arg}'. See: fk requests` : `More than one request is called '${arg}'; use the number.` };
}
