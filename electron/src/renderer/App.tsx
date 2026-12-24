import { type ReactElement, type RefObject, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { BookOpen, Check, ChevronDown, CircleArrowUp, Info, Menu as MenuIcon, Monitor, Network, Settings, Share2 } from 'lucide-react';
import { getString } from '../shared/serverConfig';
import { Controller, type Tab } from './controller';
import { DialogHost } from './Dialog';
import { AccessPage, GamePage, GeneralPage } from './Editors';
import { ModsPage } from './Mods';
import { BackupsPage, RemotePage, ServerPage, SettingsPage, StateText } from './Pages';

const controller = new Controller();

const Tabs: [Tab, string][] = [['server', 'Server'], ['general', 'General'], ['game', 'Gameplay'], ['access', 'Access'], ['mods', 'Mods'], ['backups', 'Backups'], ['remote', 'Remote']];

export function App() {
  useSyncExternalStore(controller.subscribe, controller.snapshot);
  const c = controller;
  const started = useRef(false);
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    void c.start();
  }, [c]);

  // "Running since ... (12m)" keeps counting
  const [, setTick] = useState(0);
  useEffect(() => {
    const timer = setInterval(() => setTick((n) => n + 1), 30_000);
    return () => clearInterval(timer);
  }, []);

  useEffect(() => {
    document.title = c.isRemote ? `Flamekeeper - ${c.hostName}` : 'Flamekeeper';
  }, [c.isRemote, c.hostName]);

  const serverName = c.config != null ? getString(c.config, 'name') ?? 'Enshrouded Server' : 'Enshrouded dedicated server';

  return (
    <div className="window">
      <div className="titlebar">
        <span className="caption">{c.isRemote ? `Flamekeeper - ${c.hostName}` : 'Flamekeeper'}{c.info?.profile ? ` (${c.info.profile})` : ''}</span>
      </div>
      <div className="top">
        <div className="header">
          <Logo />
          <div className="grow min0">
            <div className="h1">Flamekeeper</div>
            <div className="sub ellipsis">{serverName}</div>
          </div>
          <HostButton c={c} />
          <StateText c={c} />
          <MainMenu c={c} />
        </div>
        <UpdateBanner c={c} />
        <div className="tabs">
          {Tabs.map(([id, label]) => (
            <button key={id} className={'tab' + (c.tab === id ? ' selected' : '')} onClick={() => c.setTab(id)}>
              {label}
              {id === 'remote' && (c.remote?.requests.length ?? 0) > 0 ? <span className="count">{c.remote!.requests.length}</span> : null}
              {id === 'mods' && (c.status?.modRequests?.length ?? 0) > 0 ? <span className="count">{c.status!.modRequests!.length}</span> : null}
            </button>
          ))}
        </div>
      </div>
      <div className="content">
        {c.tab === 'server' ? <ServerPage c={c} />
          : c.tab === 'general' ? <GeneralPage c={c} />
          : c.tab === 'game' ? <GamePage c={c} />
          : c.tab === 'access' ? <AccessPage c={c} />
          : c.tab === 'mods' ? <ModsPage c={c} />
          : c.tab === 'backups' ? <BackupsPage c={c} />
          : c.tab === 'settings' ? <SettingsPage c={c} />
          : <RemotePage c={c} />}
      </div>
      <div className="statusbar">
        <span className="meta ellipsis grow">{c.statusText}</span>
        {c.dirty ? (
          <span className="save-bar">
            <span className="meta accent-text">Unsaved changes</span>
            <button className="btn btn-secondary" onClick={() => void c.revert()}>Undo</button>
            <button className="btn btn-primary" onClick={() => void c.saveConfig()}>Save</button>
          </span>
        ) : null}
      </div>
      <DialogHost />
    </div>
  );
}

// A drop-down that closes on a click outside it
function useMenu(): [boolean, (open: boolean) => void, RefObject<HTMLDivElement | null>] {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => { if (!ref.current?.contains(e.target as Node)) setOpen(false); };
    window.addEventListener('mousedown', close);
    return () => window.removeEventListener('mousedown', close);
  }, [open]);
  return [open, setOpen, ref];
}

// Flamekeeper itself: documentation, sharing, updates and about
function MainMenu({ c }: { c: Controller }) {
  const [open, setOpen, ref] = useMenu();
  const pick = (action: () => unknown) => {
    setOpen(false);
    void action();
  };
  return (
    <div className="host" ref={ref}>
      <button className="btn btn-ghost btn-icon" title="Menu" aria-label="Menu" onClick={() => setOpen(!open)}><MenuIcon size={18} /></button>
      {open ? (
        <div className="menu">
          <button onClick={() => pick(() => c.setTab('settings'))}><span className="check-mark"><Settings size={14} /></span>Settings</button>
          <hr />
          <button onClick={() => pick(() => c.openDocs())}><span className="check-mark"><BookOpen size={14} /></span>Documentation</button>
          <button onClick={() => pick(() => c.shareLink())}><span className="check-mark"><Share2 size={14} /></span>Share Flamekeeper (copy download link)</button>
          <button onClick={() => pick(() => c.checkForUpdate())}><span className="check-mark"><CircleArrowUp size={14} /></span>Check for updates</button>
          <hr />
          <button onClick={() => pick(() => c.about())}><span className="check-mark"><Info size={14} /></span>About Flamekeeper</button>
        </div>
      ) : null}
    </div>
  );
}

// Which server this window manages: this PC or a paired one
function HostButton({ c }: { c: Controller }) {
  const [open, setOpen, ref] = useMenu();
  const pick = (action: () => unknown) => {
    setOpen(false);
    void action();
  };
  return (
    <div className="host" ref={ref}>
      <button className="btn btn-ghost host-button" title="Manage the server on this PC or on another PC" onClick={() => setOpen(!open)}>
        {c.isRemote ? <Network size={15} /> : <Monitor size={15} />}
        <span className="strong">{c.isRemote ? c.hostName : 'This PC'}</span>
        <ChevronDown size={13} />
      </button>
      {open ? (
        <div className="menu">
          <button onClick={() => pick(() => (c.isRemote ? c.switchHost(null) : null))}>
            <span className="check-mark">{!c.isRemote ? <Check size={14} /> : null}</span>This PC ({c.info?.machine})
          </button>
          {c.remote?.servers.map((s) => (
            <button key={s.hash} onClick={() => pick(() => (c.key !== s.hash ? c.switchHost(s.hash) : null))}>
              <span className="check-mark">{c.key === s.hash ? <Check size={14} /> : null}</span>{s.name} <span className="meta">({s.host})</span>
            </button>
          ))}
          <hr />
          <button onClick={() => pick(() => c.addServer())}><span className="check-mark" />Add a PC...</button>
          <button onClick={() => pick(() => c.setTab('remote'))}><span className="check-mark" />Remote access settings</button>
          <hr />
          <button onClick={() => pick(() => c.checkForUpdate())}><span className="check-mark" />Check for updates (Flamekeeper {c.info?.version})</button>
        </div>
      ) : null}
    </div>
  );
}

// A newer Flamekeeper: here, and on the managed PC when that is another one
function UpdateBanner({ c }: { c: Controller }) {
  const local = c.update;
  const remote = c.isRemote && c.online ? c.status!.appUpdate : null;
  const banners: ReactElement[] = [];
  if (local != null && (local.state === 'available' || local.state === 'downloading' || local.state === 'ready')) {
    banners.push(
      <div key="local" className="banner">
        <CircleArrowUp size={18} />
        <span className="grow">
          Flamekeeper {local.version} is available (you have {local.current}).
          {local.state === 'downloading' ? ` Downloading... ${local.progress ?? 0}%` : ' The server keeps running while Flamekeeper updates.'}
        </span>
        <button className="btn btn-accent" disabled={local.state === 'downloading'} onClick={() => void c.installUpdate()}>Update now</button>
      </div>,
    );
  }
  if (remote != null && (remote.state === 'available' || remote.state === 'downloading' || remote.state === 'ready')) {
    banners.push(
      <div key="remote" className="banner">
        <CircleArrowUp size={18} />
        <span className="grow">
          Flamekeeper on {c.hostName} can be updated to {remote.version} (it has {remote.current}).
          {remote.state === 'downloading' ? ` Downloading there... ${remote.progress ?? 0}%` : ''}
        </span>
        <button className="btn btn-secondary" disabled={remote.state === 'downloading'} onClick={() => void c.installRemoteUpdate()}>Update there</button>
      </div>,
    );
  }
  return banners.length > 0 ? <>{banners}</> : null;
}

// The Flame (Enshrouded's flame altar) on a dark tile: src\Flamekeeper\Resources\Logo.xaml as SVG
function Logo() {
  return (
    <svg className="logo" viewBox="0 0 256 256" aria-hidden>
      <defs>
        <radialGradient id="lg-bg" cx="0.5" cy="0.72" r="0.7">
          <stop offset="0" stopColor="#3A2E3F" />
          <stop offset="1" stopColor="#1B2129" />
        </radialGradient>
        <linearGradient id="lg-outer" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#F2C14E" />
          <stop offset="0.55" stopColor="#E8954E" />
          <stop offset="1" stopColor="#D9643A" />
        </linearGradient>
        <linearGradient id="lg-core" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#FFF6D8" />
          <stop offset="1" stopColor="#FBD98A" />
        </linearGradient>
      </defs>
      <rect width="256" height="256" rx="56" fill="url(#lg-bg)" />
      <path fill="url(#lg-outer)" d="M128,30 C152,78 198,104 198,160 C198,203 167,228 128,228 C89,228 58,203 58,160 C58,128 76,108 92,88 C96,114 106,128 119,133 C111,98 114,62 128,30 Z" />
      <path fill="url(#lg-core)" d="M128,118 C141,146 164,160 164,186 C164,208 148,220 128,220 C108,220 92,208 92,186 C92,168 104,155 113,144 C115,160 121,168 130,170 C125,152 123,136 128,118 Z" />
    </svg>
  );
}
