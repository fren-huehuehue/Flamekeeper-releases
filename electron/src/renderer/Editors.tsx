import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Copy, RefreshCw, RotateCcw, Trash2 } from 'lucide-react';
import { AllGame, Game, General, NsPerMinute, Permissions, Presets, TagGroups, type Field, type FieldGroup } from '../shared/schema';
import {
  bannedAccounts, gameSettings, generatePassword, getBool, getNumber, getString, groupObjects, newGroup, userGroups, type Json, type JsonObject,
} from '../shared/serverConfig';
import { api } from './bridge';
import type { Controller } from './controller';
import { ask } from './Dialog';

// The General, Gameplay and Access tabs: editors generated from the schema, writing straight into c.config

// A stable React key per group object, so deleting one does not hand its neighbour's state to another
const ids = new WeakMap<object, number>();
let nextId = 0;
const idOf = (o: object) => {
  let id = ids.get(o);
  if (id == null) ids.set(o, id = ++nextId);
  return id;
};

const fmt = (v: number, f: Field) => (f.kind === 'int' || f.kind === 'minutes' ? String(Math.round(v * 100) / 100) : v.toFixed(2));

function isDefault(obj: JsonObject, f: Field): boolean {
  const node = obj[f.key];
  if (node === undefined) return true;
  switch (f.kind) {
    case 'bool': return getBool(obj, f.key) === f.def;
    case 'text': case 'choice': return getString(obj, f.key) === f.def;
    case 'tags': return Array.isArray(node) && node.length === 0;
    default: {
      const d = getNumber(obj, f.key);
      return d != null && Math.abs(d - Number(f.def)) < 1e-6 * Math.max(1, Math.abs(d));
    }
  }
}

function defaultText(f: Field): string {
  switch (f.kind) {
    case 'bool': return f.def ? 'on' : 'off';
    case 'minutes': return `${Number(f.def) / NsPerMinute} min`;
    case 'factor': return Number(f.def).toFixed(2) + '×';
    case 'choice': return f.choices?.find((c) => c[0] === f.def)?.[1] ?? String(f.def);
    case 'tags': return 'empty';
    default: return String(f.def);
  }
}

function Group({ c, group, obj, game }: { c: Controller; group: FieldGroup; obj: JsonObject; game: boolean }) {
  return (
    <>
      <h2 className="h2 section">{group.title}</h2>
      <div className="surface fields">
        {group.fields.map((f) => <FieldRow key={f.key} c={c} f={f} obj={obj} game={game} />)}
      </div>
    </>
  );
}

function FieldRow({ c, f, obj, game }: { c: Controller; f: Field; obj: JsonObject; game: boolean }) {
  const changed = () => {
    if (game) ensureCustom(c);
    c.markDirty();
  };
  const set = (value: Json) => {
    obj[f.key] = value;
    changed();
  };
  return (
    <div className="field-row">
      <div className="field-label">
        <div className="field-name">{f.label}</div>
        {f.help ? <div className="meta">{f.help}</div> : null}
      </div>
      <div className="field-editor"><Editor f={f} obj={obj} set={set} c={c} /></div>
      <div className="field-reset">
        {!isDefault(obj, f) ? (
          <button className="btn btn-ghost btn-icon" title={`Back to default (${defaultText(f)})`} onClick={() => set(f.kind === 'tags' ? [] : f.def)}>
            <RotateCcw size={14} />
          </button>
        ) : null}
      </div>
    </div>
  );
}

function Editor({ f, obj, set, c }: { f: Field; obj: JsonObject; set: (v: Json) => void; c: Controller }) {
  switch (f.kind) {
    case 'bool': {
      const on = getBool(obj, f.key) ?? (f.def as boolean);
      return <Switch on={on} onChange={(v) => set(v)} label={on ? 'On' : 'Off'} muted />;
    }
    case 'choice': {
      const current = getString(obj, f.key) ?? (f.def as string);
      const choices = f.choices!.some((x) => x[0] === current) ? f.choices! : [...f.choices!, [current, current] as [string, string]];
      return (
        <select className="input select" value={current} onChange={(e) => set(e.target.value)}>
          {choices.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
        </select>
      );
    }
    case 'tags': {
      const node = obj[f.key];
      const current = Array.isArray(node) ? node.map((t) => (typeof t === 'string' ? t : JSON.stringify(t))) : [];
      return <TagPicker current={current} set={(tags) => set(tags)} />;
    }
    case 'text':
      return <input className="input" value={getString(obj, f.key) ?? (f.def as string)} onChange={(e) => set(e.target.value)} />;
    default:
      return <NumberEditor f={f} obj={obj} set={set} c={c} />;
  }
}

// Int, factor and minutes: slider plus a text box; minutes are stored as nanoseconds
function NumberEditor({ f, obj, set, c }: { f: Field; obj: JsonObject; set: (v: Json) => void; c: Controller }) {
  const minutes = f.kind === 'minutes';
  const whole = f.kind === 'int' || minutes;
  const raw = getNumber(obj, f.key) ?? Number(f.def);
  const value = minutes ? raw / NsPerMinute : raw;
  const [text, setText] = useState(fmt(value, f));
  useEffect(() => setText(fmt(value, f)), [value, f]);
  const min = f.min ?? 0, max = f.max ?? 0;
  const step = whole ? 1 : f.step ?? 0.05;
  const slider = max > min && (max - min) / step <= 400;
  const write = (v: number) => {
    if (f.kind === 'int') set(Math.round(v));
    else if (minutes) set(Math.round(v * NsPerMinute));
    else set(Math.round(v * 1000) / 1000);
  };
  const commit = () => {
    const v = Number(text.replace(',', '.'));
    if (text.trim() === '' || !Number.isFinite(v)) {
      setText(fmt(value, f));
      return;
    }
    const rounded = f.kind === 'int' ? Math.round(v) : v;
    if (max > min && (rounded < min || rounded > max)) c.setStatus(`${f.label}: ${fmt(rounded, f)} is outside the range ${fmt(min, f)} to ${fmt(max, f)}; the server may ignore it.`);
    if (Math.abs(rounded - value) > 1e-9) write(rounded);
    else setText(fmt(value, f));
  };
  return (
    <div className="number">
      {slider ? (
        <input type="range" className="slider" min={min} max={max} step={step} value={Math.min(max, Math.max(min, value))}
          onChange={(e) => write(Math.round(Number(e.target.value) * 100) / 100)} />
      ) : <div className="grow" />}
      <input className="input number-box" value={text} onChange={(e) => setText(e.target.value)} onBlur={commit}
        onKeyDown={(e) => { if (e.key === 'Enter') commit(); }} />
      <span className="unit">{minutes ? 'min' : f.kind === 'factor' ? '×' : ''}</span>
    </div>
  );
}

export function Switch({ on, onChange, label, muted, disabled, title, tip }: { on: boolean; onChange: (on: boolean) => void; label: string; muted?: boolean; disabled?: boolean; title?: string; tip?: string }) {
  return (
    <label className={'switch' + (on ? ' on' : '') + (muted ? ' muted' : '') + (disabled ? ' disabled' : '') + (tip != null ? ' tip' : '')} title={title} data-tip={tip}>
      <input type="checkbox" checked={on} disabled={disabled} onChange={(e) => onChange(e.target.checked)} />
      <span className="slider-track" />
      <span>{label}</span>
    </label>
  );
}

function NoConfig({ c }: { c: Controller }) {
  if (c.config != null) return null;
  return c.hasServerDir ? (
    <div className="surface notice">
      <div className="sub grow">There is no enshrouded_server.json yet. The server creates it on its first start, or create a default file here with new passwords.</div>
      <button className="btn btn-primary" onClick={() => void c.createConfig()}>Create default file</button>
    </div>
  ) : <div className="empty">No enshrouded_server.json loaded. Choose the server folder on the Server tab first.</div>;
}

export function GeneralPage({ c }: { c: Controller }) {
  return (
    <div className="page" key={c.editors}>
      <NoConfig c={c} />
      {c.config != null ? General.map((g) => <Group key={g.title} c={c} group={g} obj={c.config!} game={false} />) : null}
    </div>
  );
}

// ---------- Gameplay ----------

const currentPreset = (root: JsonObject) => getString(root, 'gameSettingsPreset') ?? 'Default';

function ensureCustom(c: Controller): void {
  if (c.config == null || currentPreset(c.config) === 'Custom') return;
  c.config.gameSettingsPreset = 'Custom';
  c.setStatus("Difficulty set to 'Custom', otherwise the server ignores this value.");
}

export function GamePage({ c }: { c: Controller }) {
  const root = c.config;
  if (root == null) return <div className="page"><NoConfig c={c} /></div>;
  const preset = currentPreset(root);
  const help = Presets.find((p) => p[0] === preset)?.[2] ?? `Unknown preset '${preset}'.`;
  const reset = async () => {
    if (!await ask({ title: 'Reset all to default', message: 'Set every gameplay value back to its default and the difficulty to Default?', primary: 'Reset', secondary: 'Cancel' })) return;
    const game = gameSettings(root);
    for (const f of AllGame) game[f.key] = f.def;
    root.gameSettingsPreset = 'Default';
    c.editors++;
    c.markDirty();
  };
  return (
    <div className="page" key={c.editors}>
      <div className="section-row">
        <h2 className="h2">Difficulty</h2>
        <button className="btn btn-ghost" onClick={() => void reset()}>Reset all to default</button>
      </div>
      <div className="chips">
        {Presets.map(([value, label]) => (
          <button key={value} className={'chip' + (value === preset ? ' selected' : '')}
            onClick={() => { root.gameSettingsPreset = value; c.markDirty(); }}>{label}</button>
        ))}
      </div>
      <div className="sub">{help}</div>
      {preset !== 'Custom' ? (
        <div className="surface notice accent">The server only uses the values below with 'Custom'. Change one and Flamekeeper switches to Custom for you.</div>
      ) : null}
      <div className={preset === 'Custom' ? '' : 'dimmed'}>
        {Game.map((g) => <Group key={g.title} c={c} group={g} obj={gameSettings(root)} game />)}
      </div>
    </div>
  );
}

// ---------- Access ----------

export function AccessPage({ c }: { c: Controller }) {
  const root = c.config;
  const [ban, setBan] = useState('');
  if (root == null) return <div className="page"><NoConfig c={c} /></div>;
  const groups = groupObjects(root);
  const bans = bannedAccounts(root);

  const addBan = async () => {
    const id = ban.trim();
    if (id.length === 0) return;
    if (!/^\d{17}$/.test(id) && !await ask({ title: 'Not a Steam ID?', message: `'${id}' does not look like a 17-digit Steam ID. Add it anyway?`, primary: 'Add', secondary: 'Cancel' })) return;
    if (bans.some((b) => String(b) === id)) {
      c.setStatus('Already in the list.');
      return;
    }
    bans.push(id);
    setBan('');
    c.markDirty();
  };

  return (
    <div className="page" key={c.editors}>
      <div className="section-row">
        <h2 className="h2">Groups and passwords</h2>
        <button className="btn btn-secondary" onClick={() => {
          userGroups(root).push(newGroup('New group', generatePassword(), false, false, false, false, false));
          c.markDirty();
        }}>Add group</button>
      </div>
      <div className="sub intro">Players do not pick a group: the password they connect with decides which group they are in. So give every group its own password.</div>
      {groups.map((g) => <GroupCard key={idOf(g)} c={c} g={g} root={root} />)}
      {groups.length === 0 ? <div className="empty">No groups: without a group nobody can log in. Add one.</div> : null}

      <h2 className="h2 section">Banned players</h2>
      <div className="sub intro">Steam IDs (17 digits, for example 7656119...). Anyone listed here can no longer join.</div>
      <div className="with-button">
        <input className="input mono" value={ban} onChange={(e) => setBan(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') void addBan(); }} placeholder="Steam ID" />
        <button className="btn btn-secondary" onClick={() => void addBan()}>Add</button>
      </div>
      <div className="list">
        {bans.map((b, i) => (
          <div key={i} className="item">
            <span className="mono grow">{typeof b === 'string' ? b : JSON.stringify(b)}</span>
            <button className="btn btn-ghost" onClick={() => { bans.splice(i, 1); c.markDirty(); }}>Remove</button>
          </div>
        ))}
        {bans.length === 0 ? <div className="meta">Nobody is banned.</div> : null}
      </div>
    </div>
  );
}

function GroupCard({ c, g, root }: { c: Controller; g: JsonObject; root: JsonObject }) {
  const set = (key: string, value: Json) => {
    g[key] = value;
    c.markDirty();
  };
  const name = getString(g, 'name') ?? '';
  const password = getString(g, 'password') ?? '';
  const [slots, setSlots] = useState(String(Math.round(getNumber(g, 'reservedSlots') ?? 0)));
  return (
    <div className="surface group-card">
      <div className="group-top">
        <label className="grow1"><span className="label">Name</span>
          <input className="input strong" value={name} onChange={(e) => set('name', e.target.value)} />
        </label>
        <label className="grow2"><span className="label">Password</span>
          <span className="with-button">
            <input className="input mono" value={password} onChange={(e) => set('password', e.target.value)} />
            <button className="btn btn-ghost btn-icon" title="New password" onClick={() => set('password', generatePassword())}><RefreshCw size={14} /></button>
            <button className="btn btn-ghost btn-icon" title="Copy" onClick={() => { void api.copyText(password); c.setStatus('Password copied.'); }}><Copy size={14} /></button>
          </span>
        </label>
        <label className="slots tip" data-tip="Player slots kept free for this group, so its players can still get in when the server is nearly full."><span className="label">Reserved slots</span>
          <input className="input number-box" value={slots} onChange={(e) => {
            setSlots(e.target.value);
            const n = Number(e.target.value);
            if (Number.isInteger(n) && n >= 0) set('reservedSlots', n);
          }} />
        </label>
        <button className="btn btn-ghost btn-icon danger-icon" title="Delete group" onClick={async () => {
          if (!await ask({ title: 'Delete group', message: `Delete group '${name}'? Players with this password can no longer get in.`, primary: 'Delete', secondary: 'Cancel', danger: true })) return;
          const list = userGroups(root);
          list.splice(list.indexOf(g), 1);
          c.markDirty();
        }}><Trash2 size={15} /></button>
      </div>
      <div className="perms">
        {Permissions.map(([key, label, help]) => (
          <Switch key={key} on={getBool(g, key) ?? false} label={label} tip={help} onChange={(on) => {
            g[key] = on;
            // The server refuses a group that may edit bases but not the world
            if (key === 'canEditBase' && on) g.canEditWorld = true;
            if (key === 'canEditWorld' && !on) g.canEditBase = false;
            c.markDirty();
          }} />
        ))}
      </div>
    </div>
  );
}

// The tags on one line, like a filter bar: the chosen ones (and any the server refuses) always first and always
// visible, the rest behind "+ n more" or found by typing. A value the server does not know stays, so it can be removed.
function TagPicker({ current, set }: { current: string[]; set: (tags: string[]) => void }) {
  const [query, setQuery] = useState('');
  const [expanded, setExpanded] = useState(false);
  const [hidden, setHidden] = useState(0);
  const box = useRef<HTMLDivElement>(null);
  const all = TagGroups.flatMap(([, tags]) => tags);
  const allowed = all.map(([value]) => value);
  const unknown = current.filter((t) => !allowed.includes(t));
  const label = (value: string) => all.find(([v]) => v === value)?.[1] ?? value;
  const q = query.trim().toLowerCase();
  const shown = [
    ...unknown,
    ...allowed.filter((t) => current.includes(t)),
    ...allowed.filter((t) => !current.includes(t) && (q.length === 0 || label(t).toLowerCase().includes(q))),
  ];
  const order = [...allowed, ...unknown];
  const toggle = (value: string) => set(order.filter((t) => (t === value ? !current.includes(t) : current.includes(t))));
  const open = expanded || q.length > 0;

  // Counts the chips that fall below the first line
  useLayoutEffect(() => {
    const el = box.current;
    if (el == null) return;
    const measure = () => {
      const chips = [...el.querySelectorAll<HTMLElement>('.chip')];
      const top = chips[0]?.offsetTop ?? 0;
      setHidden(chips.filter((c) => c.offsetTop > top + 2).length);
    };
    measure();
    const watch = new ResizeObserver(measure);
    watch.observe(el);
    return () => watch.disconnect();
  }, [shown.join('\n')]);

  return (
    <div className="tag-picker">
      <input className="input tag-search" placeholder="Search" value={query} onChange={(e) => setQuery(e.target.value)}
        onKeyDown={(e) => { if (e.key === 'Escape') setQuery(''); }} />
      <div ref={box} className={'chips' + (open ? '' : ' clamp')}>
        {shown.map((value) => {
          const bad = unknown.includes(value);
          return (
            <button key={value} type="button" className={'chip' + (current.includes(value) ? ' on' : '') + (bad ? ' bad' : '')} aria-pressed={current.includes(value)}
              title={bad ? 'The server does not know this tag and will not start: click to remove' : undefined} onClick={() => toggle(value)}>{label(value)}</button>
          );
        })}
        {shown.length === 0 ? <span className="meta">No tag matches.</span> : null}
      </div>
      {q.length === 0 ? (
        <button type="button" className="btn btn-ghost more" style={hidden > 0 || expanded ? undefined : { visibility: 'hidden' }} onClick={() => setExpanded(!expanded)}>
          {expanded ? 'Less' : `+ ${Math.max(hidden, 1)} more`}
        </button>
      ) : null}
    </div>
  );
}
