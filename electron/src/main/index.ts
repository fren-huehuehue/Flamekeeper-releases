import fs from 'node:fs';
import path from 'node:path';
import { app, BrowserWindow, ipcMain, Menu, screen, shell } from 'electron';
import { ApiMethods, type Api, type Events, type Reply } from '../shared/api';
import { createService, type Service } from './service';
import { dataDir, profile, setProfile } from './settings';
import { Updater } from './updater';

// Flamekeeper: manage an Enshrouded dedicated server on this PC or on a paired one.
// Arguments: --minimized (start with Windows), --profile <name> (separate settings and identity, for testing).

const Bg = '#141A20', Muted = '#98A4AF';

const args = process.argv.slice(1);
const profileAt = args.indexOf('--profile');
if (profileAt >= 0) setProfile(args[profileAt + 1] ?? null);
const minimized = args.includes('--minimized');

// FLAMEKEEPER_SMOKE=1: the window stays hidden, the page is checked after it has loaded and the app quits. Use with
// --profile smoke, so the check has its own settings.
const smoke = process.env.FLAMEKEEPER_SMOKE === '1';

// One Flamekeeper per user and profile: a second start brings the first one to the front, so two copies never manage
// the same server or fight over the remote access port
app.setPath('userData', path.join(dataDir(), 'electron'));
const primary = smoke || app.requestSingleInstanceLock();
if (!primary) app.exit(0);

let main: BrowserWindow | null = null;
let service: Service | null = null;
let quitting = false;

function send<K extends keyof Events>(event: K, value: Events[K]): void {
  if (main != null && !main.isDestroyed()) main.webContents.send(event, value);
}

function quit(): void {
  quitting = true;
  app.quit();
}

function createWindow(): BrowserWindow {
  const area = screen.getPrimaryDisplay().workAreaSize;
  const win = new BrowserWindow({
    width: Math.min(1040, area.width),
    height: Math.min(860, area.height),
    minWidth: Math.min(720, area.width),
    minHeight: Math.min(520, area.height),
    center: true,
    show: false,
    title: 'Flamekeeper' + (profile() != null ? ` (${profile()})` : ''),
    backgroundColor: Bg,
    // No Windows title bar: the page draws the top strip, the system keeps its own minimise/maximise/close
    titleBarStyle: 'hidden',
    titleBarOverlay: { color: Bg, symbolColor: Muted, height: 36 },
    icon: app.isPackaged ? undefined : path.join(__dirname, '..', 'build', 'icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      spellcheck: false,
    },
  });

  if (smoke) smokeTest(win);
  else win.once('ready-to-show', () => {
    if (!minimized) win.show();
    else {
      win.showInactive();
      win.minimize();
    }
  });

  // The window asks its own questions (unsaved changes, remote access on) before it closes
  win.on('close', (e) => {
    if (quitting || smoke) return;
    e.preventDefault();
    send('close-requested', null);
  });

  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/i.test(url)) void shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (event) => event.preventDefault());
  if (!app.isPackaged) {
    win.webContents.on('before-input-event', (_, input) => {
      if (input.type === 'keyDown' && input.key === 'F12') win.webContents.toggleDevTools();
    });
  }

  const dev = process.env.VITE_DEV_SERVER_URL;
  if (dev) void win.loadURL(dev);
  else void win.loadFile(path.join(__dirname, '..', 'dist', 'renderer', 'index.html'));
  return win;
}

function registerIpc(api: Api): void {
  for (const name of ApiMethods) {
    ipcMain.handle(name, async (_event, ...callArgs: unknown[]): Promise<Reply<unknown>> => {
      try {
        const method = api[name] as (...a: unknown[]) => Promise<unknown>;
        return { ok: true, value: await method(...callArgs) };
      } catch (e) {
        const code = (e as { code?: unknown }).code;
        return { ok: false, error: e instanceof Error ? e.message : String(e), code: typeof code === 'string' ? code : undefined };
      }
    });
  }
}

app.on('second-instance', () => {
  if (main == null) return;
  if (main.isMinimized()) main.restore();
  main.show();
  main.focus();
});

app.whenReady().then(async () => {
  if (!primary) return;
  Menu.setApplicationMenu(null);
  const updater = new Updater((info) => send('app-update', info), () => { quitting = true; });
  service = await createService(app.getVersion(), () => main, send, updater, quit);
  registerIpc(service.api);
  if (process.env.FLAMEKEEPER_SELFTEST === '1' && profile() != null) {
    await selfTest(service.api);
    return;
  }
  main = createWindow();
  main.on('closed', () => { main = null; });
  updater.start();
}).catch((e: Error) => {
  fs.mkdirSync(dataDir(), { recursive: true });
  fs.writeFileSync(path.join(dataDir(), 'start-error.txt'), String(e.stack ?? e));
  app.exit(1);
});

app.on('before-quit', () => {
  quitting = true;
  service?.dispose();
  service = null;
});

app.on('window-all-closed', () => app.quit());

// FLAMEKEEPER_SELFTEST=1 with --profile <name>: remote access against itself on port 15799 (TLS with both
// certificates, pairing with a code, a wrong code, an access request) without a window, then quits
async function selfTest(api: Api): Promise<void> {
  const out: string[] = [];
  const step = async (name: string, fn: () => Promise<unknown>) => {
    try { out.push(`ok   ${name}: ${JSON.stringify(await fn())}`); } catch (e) { out.push(`FAIL ${name}: ${(e as Error).message}`); }
  };
  await step('port', async () => (await api.setPort(15799)).port);
  await step('hosting', async () => (await api.setHosting(true)).listening);
  let hash = '';
  await step('pair with code', async () => {
    const code = (await api.openPairing()).pairingCode!;
    const server = await api.pair('127.0.0.1', 15799, code.toLowerCase().replace('-', ' '), 'Selftest');
    hash = server.hash;
    return server.name;
  });
  await step('remote status', async () => {
    const s = await api.host(hash, 'status');
    return { machine: s.machine, state: s.state, version: s.version, update: s.appUpdate.state };
  });
  await step('remote backups', async () => (await api.host(hash, 'backups')).length);
  await step('remote unknown backup refused', async () => {
    try { await api.host(hash, 'deleteBackup', '..\\x.zip'); return 'not refused!'; } catch (e) { return (e as Error).message; }
  });
  await step('wrong code refused', async () => {
    await api.openPairing();
    try { await api.pair('127.0.0.1', 15799, 'AAAA-AAAA', 'Selftest'); return 'not refused!'; } catch (e) { return (e as Error).message; }
  });
  await step('access request approved', async () => {
    const asked = api.requestAccess('127.0.0.1', 15799, 'Asker');
    for (let i = 0; i < 50; i++) {
      const requests = (await api.remote()).requests;
      if (requests.length > 0) {
        await api.decide(requests[0]!.id, true);
        break;
      }
      await new Promise((r) => setTimeout(r, 200));
    }
    return (await asked)?.name;
  });
  await step('paired devices', async () => (await api.remote()).clients.map((c) => c.who));
  await step('update check', async () => {
    const u = await api.checkForUpdate();
    return { state: u.state, version: u.version, error: u.error };
  });
  await step('hosting off', async () => (await api.setHosting(false)).listening);
  const text = out.join('\n');
  console.log(text);
  if (process.env.FLAMEKEEPER_SMOKE_OUT) fs.appendFileSync(process.env.FLAMEKEEPER_SMOKE_OUT, text + '\n');
  quitting = true;
  app.exit(out.some((l) => l.startsWith('FAIL')) ? 1 : 0);
}

function smokeTest(win: BrowserWindow): void {
  const problems: string[] = [];
  const log = (line: string) => {
    console.log(line);
    if (process.env.FLAMEKEEPER_SMOKE_OUT) fs.appendFileSync(process.env.FLAMEKEEPER_SMOKE_OUT, line + '\n');
  };
  win.webContents.on('console-message', (event) => {
    const e = event as unknown as { level?: string; message?: string };
    if (e.level === 'warning' || e.level === 'error') problems.push(`${e.level}: ${e.message}`);
  });
  win.webContents.on('preload-error', (_, file, error) => problems.push(`preload ${file}: ${error.message}`));
  win.webContents.on('render-process-gone', (_, details) => problems.push(`renderer gone: ${details.reason}`));
  win.webContents.once('did-finish-load', () => setTimeout(async () => {
    const shots = process.env.FLAMEKEEPER_SMOKE_SHOT;
    const tabs = await win.webContents.executeJavaScript(`[...document.querySelectorAll('.tab')].map((t) => t.textContent)`).catch(() => []) as string[];
    log('SMOKE tabs ' + JSON.stringify(tabs));
    for (const tab of tabs) {
      await win.webContents.executeJavaScript(`[...document.querySelectorAll('.tab')].find((t) => t.textContent === ${JSON.stringify(tab)})?.click()`);
      await new Promise((r) => setTimeout(r, 1500));
      const page = await win.webContents.executeJavaScript(`JSON.stringify({ state: document.querySelector('.pill')?.textContent, sections: [...document.querySelectorAll('.page .h2, .page .section')].map((h) => h.textContent).slice(0, 12), status: document.querySelector('.statusbar')?.textContent })`).catch((e: Error) => e.message) as string;
      log(`SMOKE ${tab} ${page}`);
      if (shots) fs.writeFileSync(path.join(shots, `${tab}.png`), (await win.webContents.capturePage()).toPNG());
    }
    log('SMOKE problems ' + JSON.stringify(problems));
    quitting = true;
    app.exit(problems.length === 0 ? 0 : 1);
  }, 4000));
}
