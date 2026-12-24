import { contextBridge, ipcRenderer } from 'electron';
import { type Api, type Bridge, type Events, type Reply, ApiMethods } from '../shared/api';

// Every Api method on the page becomes an ipc call; a failed call throws with the main process's own message (and
// its code, e.g. "offline")
type Missing = Exclude<keyof Api, (typeof ApiMethods)[number]>;
const complete: [Missing] extends [never] ? true : Missing = true;
void complete;

const api = Object.fromEntries(ApiMethods.map((name) => [name, async (...args: unknown[]) => {
  const reply = (await ipcRenderer.invoke(name, ...args)) as Reply<unknown>;
  if (!reply.ok) throw Object.assign(new Error(reply.error), { code: reply.code });
  return reply.value;
}])) as unknown as Api;

const bridge: Bridge = {
  api,
  on<K extends keyof Events>(event: K, listener: (value: Events[K]) => void) {
    const handler = (_: unknown, value: Events[K]) => listener(value);
    ipcRenderer.on(event, handler);
    return () => { ipcRenderer.removeListener(event, handler); };
  },
};

contextBridge.exposeInMainWorld('flamekeeper', bridge);
