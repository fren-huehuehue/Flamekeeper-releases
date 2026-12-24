import type { Bridge } from '../shared/api';

// The main process, as the preload script exposes it
declare global {
  interface Window {
    flamekeeper: Bridge;
  }
}

export const api = window.flamekeeper.api;
export const on = window.flamekeeper.on;

export const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));
export const isOffline = (e: unknown) => (e as { code?: string } | null)?.code === 'offline';
