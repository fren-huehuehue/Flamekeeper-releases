import { app } from 'electron';
import { autoUpdater } from 'electron-updater';
import type { AppUpdateInfo } from '../shared/types';

// New Flamekeeper versions come from the public repo fren-huehuehue/Flamekeeper-releases (source and installers;
// see electron-builder.yml). Flamekeeper looks on start and every 4 hours and tells the user; it only downloads and
// installs when someone clicks Update (here, or on a PC that manages this one). Every build lands there as a
// prerelease (test build) first; only a PC with Settings > Updates > Test builds on gets those (build.cmd).

const CheckEveryMs = 4 * 3600_000;

export class Updater {
  private state: AppUpdateInfo;
  private timer: NodeJS.Timeout | null = null;
  private downloading: Promise<unknown> | null = null;
  testBuilds: () => boolean = () => false;

  constructor(private readonly onChange: (info: AppUpdateInfo) => void, private readonly beforeInstall: () => void) {
    this.state = { state: app.isPackaged ? 'idle' : 'disabled', current: app.getVersion(), version: null, progress: null, error: null };
    if (!app.isPackaged) return;
    autoUpdater.autoDownload = false;
    autoUpdater.autoInstallOnAppQuit = false;
    autoUpdater.logger = null;
    autoUpdater.on('checking-for-update', () => this.set({ state: 'checking', error: null }));
    autoUpdater.on('update-not-available', () => this.set({ state: 'none', version: null }));
    autoUpdater.on('update-available', (info) => this.set({ state: 'available', version: info.version }));
    autoUpdater.on('download-progress', (p) => this.set({ state: 'downloading', progress: Math.round(p.percent) }));
    autoUpdater.on('update-downloaded', (info) => this.set({ state: 'ready', version: info.version, progress: 100 }));
    autoUpdater.on('error', (e) => this.set({ state: 'error', error: friendly(e) }));
  }

  info(): AppUpdateInfo {
    return { ...this.state };
  }

  start(): void {
    if (this.state.state === 'disabled') return;
    setTimeout(() => void this.check(), 15_000);
    this.timer = setInterval(() => void this.check(), CheckEveryMs);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
  }

  async check(): Promise<AppUpdateInfo> {
    // A found or downloaded update stays found
    if (this.state.state === 'disabled' || this.state.state === 'downloading' || this.state.state === 'ready') return this.info();
    autoUpdater.allowPrerelease = this.testBuilds();
    try { await autoUpdater.checkForUpdates(); } catch (e) { this.set({ state: 'error', error: friendly(e) }); }
    return this.info();
  }

  // Downloads when needed, then closes Flamekeeper, installs silently and starts the new version
  async install(): Promise<void> {
    if (this.state.state === 'disabled') throw new Error('Updates only work in the installed Flamekeeper.');
    if (this.state.state !== 'ready') {
      if (this.state.state !== 'available' && this.state.state !== 'downloading') {
        await this.check();
        if ((this.state.state as AppUpdateInfo['state']) !== 'available') throw new Error(this.state.error ?? 'There is no newer Flamekeeper.');
      }
      this.downloading ??= autoUpdater.downloadUpdate().finally(() => { this.downloading = null; });
      await this.downloading;
    }
    this.beforeInstall();
    setImmediate(() => autoUpdater.quitAndInstall(true, true));
  }

  private set(change: Partial<AppUpdateInfo>): void {
    this.state = { ...this.state, ...change };
    this.onChange(this.info());
  }
}

function friendly(e: unknown): string {
  const text = e instanceof Error ? e.message : String(e);
  if (/ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ETIMEDOUT|net::/i.test(text)) return 'No connection to GitHub; trying again later.';
  if (/404|latest\.yml/i.test(text)) return 'No release found on GitHub yet.';
  return text.split('\n')[0]!.slice(0, 200);
}
