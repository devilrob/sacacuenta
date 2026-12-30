/** Author: Roberto Martin — www.getconnection.us */
'use client';

import { useSyncExternalStore } from 'react';

/**
 * The currency in which the reader wants to see selling prices. It is a preference of this browser and nothing else: only its code is kept, in the
 * browser's own storage; the server never receives it with a product, and no figure is saved in it. Where storage is not allowed, it lasts while the page is open.
 */

export const DEFAULT_CURRENCY = 'CUP';
const KEY = 'sacacuenta.moneda';
const CODE = /^[A-Z][A-Z0-9_]{1,31}$/;

/** What was chosen in this page, for a browser that does not keep it. */
let chosen: string | null = null;
const listeners = new Set<() => void>();

export function readDisplayCurrency(): string {
  if (chosen !== null) return chosen;
  try {
    const stored = window.localStorage.getItem(KEY);
    return stored !== null && CODE.test(stored) ? stored : DEFAULT_CURRENCY;
  } catch {
    return DEFAULT_CURRENCY;
  }
}

export function chooseDisplayCurrency(code: string): void {
  if (!CODE.test(code)) return;
  chosen = code;
  try {
    window.localStorage.setItem(KEY, code);
  } catch {
    // Kept in memory above.
  }
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  /** Chosen in another tab. */
  const changed = (event: StorageEvent) => {
    if (event.key !== KEY) return;
    chosen = null;
    listener();
  };
  listeners.add(listener);
  window.addEventListener('storage', changed);
  return () => {
    listeners.delete(listener);
    window.removeEventListener('storage', changed);
  };
}

/** The chosen code. The server and the first render of the page have the default one. */
export const useDisplayCurrency = (): string => useSyncExternalStore(subscribe, readDisplayCurrency, () => DEFAULT_CURRENCY);
