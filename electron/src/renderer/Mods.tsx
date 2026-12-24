import { useRef, useState } from 'react';
import { FileArchive, FolderOpen, PackagePlus, RotateCw, Trash2, User } from 'lucide-react';
import { TweakStep, Tweaks, formatDate, nearestTweak, type ModInfo, type TweakId } from '../shared/types';
import type { Controller } from './controller';
import { Switch } from './Editors';
import { LogBox } from './Pages';

// The Mods tab: EML (the mod loader) and the mods in the server folder. Zips can be dropped anywhere on the tab.

export function ModsPage({ c }: { c: Controller }) {
  const s = c.online ? c.status! : null;
  const m = c.mods;
  const picker = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);

  if (c.modsUnsupported) {
    const update = s?.appUpdate;
    return (
      <div className="page">
        <div className="surface notice accent">
          <div className="grow">
            <div className="strong">The Flamekeeper on {c.hostName} has no mod support yet</div>
            <div className="meta">It has version {s?.version}. Update Flamekeeper there to manage mods from here.</div>
          </div>
          {update?.state === 'available' || update?.state === 'ready' ? <button className="btn btn-secondary" onClick={() => void c.installRemoteUpdate()}>Update there</button> : null}
        </div>
      </div>
    );
  }

  const canChange = c.idle && s?.hasServerDir === true;
  const drop = (files: FileList | null) => {
    setDragging(false);
    if (files != null && files.length > 0 && canChange) void c.addModFiles([...files]);
  };

  return (
    <div className={'page' + (dragging ? ' drop-target' : '')}
      onDragOver={(e) => { if (e.dataTransfer.types.includes('Files')) { e.preventDefault(); setDragging(true); } }}
      onDragLeave={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragging(false); }}
      onDrop={(e) => { e.preventDefault(); drop(e.dataTransfer.files); }}>

      {s?.modRequests?.map((r) => (
        <div key={r.user} className="surface notice accent">
          <div className="grow">
            <div className="strong">{r.name} asks for the mods</div>
            <div className="meta">In Discord, {formatDate(r.at, 'short')}. Approve sends a zip of EML and all switched on mods by DM.</div>
          </div>
          <button className="btn btn-primary" disabled={!c.idle} onClick={() => void c.answerModRequest(r.user, true)}>Approve</button>
          <button className="btn btn-secondary" disabled={!c.idle} onClick={() => void c.answerModRequest(r.user, false)}>Deny</button>
        </div>
      ))}

      <div className="surface card">
        <span className="label">Mod loader (EML)</span>
        <div className="big">{loaderTitle(c)}</div>
        <div className="meta">{loaderDetail(c)}</div>
        <div className="button-row">
          {m == null || !m.loaderInstalled ? (
            <button className="btn btn-primary" disabled={!canChange || m == null} onClick={() => void c.installModLoader()}>Install EML</button>
          ) : m.loaderLatest != null && m.loaderLatest !== m.loaderVersion ? (
            <button className="btn btn-primary" disabled={!canChange} onClick={() => void c.installModLoader()}>Update to {m.loaderLatest}</button>
          ) : null}
          {m?.loaderInstalled ? <button className="btn btn-danger" disabled={!canChange} onClick={() => void c.turnOffMods()}>Turn off mods</button> : null}
          {!c.isRemote && m != null ? <button className="btn btn-ghost" onClick={() => void c.openPath(m.modsDir)}><FolderOpen size={14} />Mods folder</button> : null}
        </div>
      </div>

      {m != null ? (
        <div className="surface card">
          <span className="label">Tweaks</span>
          <div className="meta">
            Server-side changes Flamekeeper adds as its own small mods: players do not need to install anything. They need EML and apply when the server starts.
            A backup is made before each change.
          </div>
          {Tweaks.map((t) => <TweakRow key={t.id} c={c} id={t.id} value={m.tweaks[t.id]} canChange={canChange} />)}
          {Object.values(m.tweaks).some((x) => x > 1) && !m.loaderInstalled ? <div className="meta error">EML is not installed, so the server ignores these. Install EML above.</div> : null}
        </div>
      ) : null}

      {m?.changedSinceStart ? (
        <div className="surface notice accent">
          <div className="grow">
            <div className="strong">Mods changed since the server started</div>
            <div className="meta">EML loads mods when the server starts. Restart it to apply the changes; players are disconnected for about a minute.</div>
          </div>
          <button className="btn btn-secondary" disabled={!c.idle} onClick={() => void c.restartServer()}><RotateCw size={15} />Restart</button>
        </div>
      ) : null}

      <div className="section-row">
        <h2 className="h2">Mods</h2>
        <button className="btn btn-secondary tip" disabled={!c.idle || m?.mods.some((x) => x.enabled && x.problem == null) !== true}
          data-tip="EML and all switched on mods in one zip, to save and share. Flamekeeper's own tweaks stay out: they work on the server alone. With the bot, players can ask for it with /mods; you approve that here."
          onClick={() => void c.zipMods()}><FileArchive size={15} />Zip all mods</button>
        <button className="btn btn-secondary" disabled={!canChange} onClick={() => picker.current?.click()}><PackagePlus size={15} />Add mod (zip)</button>
        <input ref={picker} type="file" accept=".zip" multiple hidden onChange={(e) => { drop(e.target.files); e.target.value = ''; }} />
      </div>
      <div className="sub intro">
        Drop mod zips here (as they come from Nexus Mods), or use Add mod. A mod with the same id as one that is here replaces it.
        Switched off mods stay in mods-disabled. Click the person next to a mod that changes what players see (it turns yellow): they need EML and that mod too.
      </div>
      {m != null && !m.loaderInstalled && m.mods.some((x) => x.enabled) ? <div className="meta error intro">EML is not installed, so the server does not load these mods.</div> : null}
      {c.modsError != null ? <div className="meta error intro">{c.modsError}</div> : null}
      <div className="list">
        {m?.mods.map((mod) => <ModRow key={mod.file} c={c} m={mod} canChange={canChange} />)}
        {m != null && m.mods.length === 0 ? <div className="empty">No mods yet.{m.loaderInstalled ? ' Drop a mod zip here.' : ' Install EML first, then add mods.'}</div> : null}
        {m == null && c.online ? <div className="meta">{s?.hasServerDir ? 'Reading the mods...' : 'Choose a server folder first (Server tab).'}</div> : null}
      </div>

      {m != null && (m.loaderInstalled || m.log.length > 0) ? (
        <>
          <h2 className="h2 section">Mod loader log</h2>
          <LogBox text={m.logPath != null ? `== ${m.logPath} ==\n${m.log.join('\n')}` : 'EML writes its log when the server starts with it.'} />
        </>
      ) : null}
    </div>
  );
}

// Better catches: how much a rarity step (0 common .. 4 legendary) is boosted at x, as the mod does it
const f = (x: number, step: number) => n(1 + (x - 1) * step / 4);
const n = (x: number) => String(Math.round(x * 100) / 100);

const TweakText: Record<TweakId, (x: number) => string> = {
  stacks: (x) => `Every item that stacks holds more per slot (stone 1000 becomes ${Math.floor(1000 * x)}). Gear does not stack and stays at one. What the game does with bigger stacks after going back to Normal is not known yet.`,
  crafting: (x) => `Smelter, kiln, loom and other timed recipes finish ${x === 1 ? 'at normal speed' : `${n(x)}x as fast`}, on top of the factory speed setting.`,
  chestSlots: (x) => x === 1 ? 'Chests have their normal number of slots.' : 'Chests you build from now on get twice the slots. Chests already placed keep their size until you take them down and build them again.',
  fishing: (x) => x === 1 ? 'Fish bite and fight as the game decides, on top of the Fishing setting (World tab).' : `The fish's bar fills ${n(x)}x as fast when you steer against it, fish bite ${n(x)}x as soon and you get ${n(x)}x the time to click.${x >= 1.25 ? ' Fish with several rounds may get fewer.' : ''}`,
  catches: (x) => x === 1 ? 'Fish, shoes and junk come up as the game decides.' : `Legendary fish come up ${n(x)}x as often, epic ${f(x, 3)}x, rare ${f(x, 2)}x, uncommon ${f(x, 1)}x. Shoes and junk come up ${n(x)}x less, and junk you do catch holds better items the same way.`,
};

// A slider is only sent when let go (each change is a backup and a Discord message); the text follows while dragging
function TweakRow({ c, id, value, canChange }: { c: Controller; id: TweakId; value: number; canChange: boolean }) {
  const t = Tweaks.find((x) => x.id === id)!;
  const [drag, setDrag] = useState<number | null>(null);
  const shown = drag ?? value;
  const commit = () => {
    if (drag != null && Math.abs(drag - value) > 1e-9) void c.setTweak(id, drag);
    setDrag(null);
  };
  const label = 'choices' in t ? t.choices.find(([v]) => v === shown)?.[1] ?? `${shown}x` : shown === 1 ? 'normal' : `${shown.toFixed(2)}x`;
  return (
    <div className="tweak">
      <div className="strong">{t.name}: {label}</div>
      <div className="meta">{TweakText[id](shown)}</div>
      {'choices' in t ? (
        <div className="button-row">
          {t.choices.map(([x, name]) => (
            <button key={x} className={'btn ' + (x === value ? 'btn-primary' : 'btn-secondary')} disabled={!canChange || x === value}
              onClick={() => void c.setTweak(id, x)}>{name}</button>
          ))}
        </div>
      ) : (
        <div className="number">
          <input type="range" className="slider" min={1} max={t.max} step={TweakStep} value={shown} disabled={!canChange}
            onChange={(e) => setDrag(nearestTweak(id, Number(e.target.value)))}
            onPointerUp={commit} onKeyUp={commit} onBlur={commit} />
          <span className="unit">{shown.toFixed(2)}×</span>
        </div>
      )}
    </div>
  );
}

function ModRow({ c, m, canChange }: { c: Controller; m: ModInfo; canChange: boolean }) {
  const meta = [m.description, m.authors.length > 0 ? 'by ' + m.authors.join(', ') : null, m.file !== m.name ? m.file : null].filter((x) => x != null && x.length > 0).join(' · ');
  return (
    <div className={'item mod' + (m.enabled ? '' : ' dimmed')}>
      <Switch on={m.enabled} disabled={!canChange} label="" title={m.enabled ? 'On: in mods, loaded on start' : 'Off: kept in mods-disabled'} onChange={(on) => void c.setModEnabled(m, on)} />
      <div className="grow min0">
        <div className="strong">{m.name}{m.version != null ? <span className="meta"> {m.version}</span> : null}</div>
        {meta ? <div className="meta">{meta}</div> : null}
        {m.problem != null ? <div className="meta error">{m.problem}</div> : null}
      </div>
      <button className={'btn btn-ghost btn-icon players-too tip' + (m.playersToo ? ' on' : '')} aria-pressed={m.playersToo} disabled={!c.online}
        data-tip={m.playersToo ? 'Players need this mod: each player installs EML and this mod on their own PC. Click to undo.' : 'Click when players need this mod too (it changes what they see).'}
        onClick={() => void c.setModPlayersToo(m, !m.playersToo)}><User size={16} /></button>
      <button className="btn btn-ghost btn-icon danger-icon" title="Remove" disabled={!canChange} onClick={() => void c.removeMod(m)}><Trash2 size={15} /></button>
    </div>
  );
}

function loaderTitle(c: Controller): string {
  const m = c.mods;
  if (!c.online || m == null) return '...';
  if (!m.loaderInstalled) return 'Not installed';
  return m.loaderVersion != null ? `EML ${m.loaderVersion}` : 'EML (version unknown)';
}

function loaderDetail(c: Controller): string {
  const m = c.mods;
  if (!c.online || m == null) return '';
  const on = m.mods.filter((x) => x.enabled && x.problem == null).length;
  const latest = m.loaderError ?? (m.loaderLatest != null ? `Newest EML: ${m.loaderLatest}.` : '');
  if (!m.loaderInstalled) return `Without EML the server runs no mods. ${latest}`.trim();
  const state = m.loaderVersion == null ? 'dbghelp.dll is in the server folder, not installed by Flamekeeper. Update to put the newest in its place.'
    : m.loaderLatest != null && m.loaderLatest !== m.loaderVersion ? `A newer EML is out (${m.loaderLatest}).`
    : m.loaderLatest != null ? 'Up to date.' : latest;
  return `${on} mod${on === 1 ? '' : 's'} on. ${state}`;
}
