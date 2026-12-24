import { useEffect, useRef, useState } from 'react';

// Dark replacements for message boxes, all in one host at the bottom of the window:
// ask()  a heading, a message, optional detail lines and one or two buttons; true when the primary was clicked
// form() a few text fields with a check; the values, or null when cancelled
// wait() a message that the caller updates and closes; cancelled resolves when the user gives up

export interface AskOptions {
  title: string;
  message?: string;
  details?: string[];
  primary?: string;
  secondary?: string;
  danger?: boolean;
}

export interface FormField {
  label: string;
  value: string;
  hint?: string;
}

export interface FormOptions {
  title: string;
  message: string;
  fields: FormField[];
  primary: string;
  check: (values: string[]) => string | null;
}

export interface Waiting {
  update(message: string, code?: string): void;
  finish(): void;
  cancelled: Promise<void>;
}

type Open =
  | { kind: 'ask'; options: AskOptions; resolve: (ok: boolean) => void }
  | { kind: 'form'; options: FormOptions; resolve: (values: string[] | null) => void }
  | { kind: 'wait'; title: string; message: string; code?: string; cancel: () => void; id: number };

let push: ((d: Open) => void) | null = null;
let uids = 0;
let patch: ((id: number, change: Partial<{ message: string; code?: string }> | null) => void) | null = null;
let waitIds = 0;

export function ask(options: AskOptions): Promise<boolean> {
  return new Promise((resolve) => {
    if (push == null) resolve(false);
    else push({ kind: 'ask', options, resolve });
  });
}

export function form(options: FormOptions): Promise<string[] | null> {
  return new Promise((resolve) => {
    if (push == null) resolve(null);
    else push({ kind: 'form', options, resolve });
  });
}

export function wait(title: string, message: string): Waiting {
  const id = ++waitIds;
  let cancel!: () => void;
  const cancelled = new Promise<void>((resolve) => { cancel = resolve; });
  push?.({ kind: 'wait', title, message, cancel, id });
  return {
    update: (m, code) => patch?.(id, { message: m, code }),
    finish: () => patch?.(id, null),
    cancelled,
  };
}

export function DialogHost() {
  const [queue, setQueue] = useState<(Open & { uid: number })[]>([]);
  const current = queue[0];

  useEffect(() => {
    push = (d) => setQueue((q) => [...q, { ...d, uid: ++uids }]);
    patch = (id, change) => setQueue((q) => change == null
      ? q.filter((d) => !(d.kind === 'wait' && d.id === id))
      : q.map((d) => (d.kind === 'wait' && d.id === id ? { ...d, ...change } : d)));
    return () => { push = null; patch = null; };
  }, []);

  if (current == null) return null;
  const done = () => setQueue((q) => q.slice(1));

  if (current.kind === 'ask') return <AskDialog key={current.uid} options={current.options} close={(ok) => { current.resolve(ok); done(); }} />;
  if (current.kind === 'form') return <FormDialog key={current.uid} options={current.options} close={(v) => { current.resolve(v); done(); }} />;
  return (
    <div className="backdrop">
      <div className="dialog" role="dialog" aria-modal>
        <h2 className="h2">{current.title}</h2>
        <div className="sub pre">{current.message}</div>
        {current.code ? <div className="big-code">{current.code}</div> : <div className="spinner" />}
        <div className="buttons">
          <button className="btn btn-secondary" onClick={() => { current.cancel(); done(); }}>Cancel</button>
        </div>
      </div>
    </div>
  );
}

function AskDialog({ options, close }: { options: AskOptions; close: (ok: boolean) => void }) {
  const primary = useRef<HTMLButtonElement>(null);
  useEffect(() => primary.current?.focus(), []);
  return (
    <div className="backdrop" onKeyDown={(e) => {
      if (e.key === 'Escape') close(false);
      else return;
      e.preventDefault();
      e.stopPropagation();
    }}>
      <div className="dialog" role="dialog" aria-modal>
        <h2 className="h2">{options.title}</h2>
        {options.message ? <div className="sub pre">{options.message}</div> : null}
        {options.details && options.details.length > 0 ? (
          <div className="surface details">{options.details.map((line, i) => <div key={i}>{line}</div>)}</div>
        ) : null}
        <div className="buttons">
          {options.secondary != null ? <button className="btn btn-secondary" onClick={() => close(false)}>{options.secondary}</button> : null}
          <button ref={primary} className={'btn ' + (options.danger ? 'btn-danger-solid' : 'btn-primary')} onClick={() => close(true)}>
            {options.primary ?? 'OK'}
          </button>
        </div>
      </div>
    </div>
  );
}

function FormDialog({ options, close }: { options: FormOptions; close: (values: string[] | null) => void }) {
  const [values, setValues] = useState(options.fields.map((f) => f.value));
  const [problem, setProblem] = useState<string | null>(null);
  const first = useRef<HTMLInputElement>(null);
  useEffect(() => { first.current?.focus(); first.current?.select(); }, []);
  const submit = () => {
    const trimmed = values.map((v) => v.trim());
    const p = options.check(trimmed);
    if (p != null) setProblem(p);
    else close(trimmed);
  };
  return (
    <div className="backdrop" onKeyDown={(e) => {
      if (e.key === 'Escape') close(null);
      else if (e.key === 'Enter') submit();
      else return;
      e.preventDefault();
      e.stopPropagation();
    }}>
      <div className="dialog dialog-wide" role="dialog" aria-modal>
        <h2 className="h2">{options.title}</h2>
        <div className="sub pre">{options.message}</div>
        {options.fields.map((f, i) => (
          <label key={i} className="form-field">
            <span className="label">{f.label}</span>
            <input ref={i === 0 ? first : undefined} className="input" value={values[i]}
              onChange={(e) => { const v = [...values]; v[i] = e.target.value; setValues(v); setProblem(null); }} />
            {f.hint ? <span className="meta">{f.hint}</span> : null}
          </label>
        ))}
        {problem ? <div className="error form-problem">{problem}</div> : null}
        <div className="buttons">
          <button className="btn btn-secondary" onClick={() => close(null)}>Cancel</button>
          <button className="btn btn-primary" onClick={submit}>{options.primary}</button>
        </div>
      </div>
    </div>
  );
}
