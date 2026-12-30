'use client';
/** Author: Roberto Martin — www.getconnection.us */
import { useCallback, useEffect, useState } from 'react';
import { leaveIfSignedOut } from './session-expired';

export interface PanelData<T> {
  readonly data: T | null;
  /** When `data` was read, for "hace 5 min". */
  readonly readAt: number;
  readonly failed: boolean;
  readonly show: (data: T) => void;
  readonly reload: () => Promise<void>;
}

/** One reading of a guarded address: its `data`, or an exception with nothing of the answer in it. */
export async function read<T>(url: string, signal?: AbortSignal): Promise<T> {
  const response = await fetch(url, { credentials: 'same-origin', cache: 'no-store', ...(signal === undefined ? {} : { signal }) });
  leaveIfSignedOut(response.status);
  if (!response.ok) throw new RefusedRequest(response.status);
  return ((await response.json()) as { data: T }).data;
}

/**
 * What a screen shows, from its guarded address: read when it opens, and again every `everyMs` while it is being looked at. An answer that is not the
 * expected one shows a fixed text, never its body. What was already on the screen stays when a later reading fails.
 */
export function usePanelData<T>(url: string, everyMs: number | null = null): PanelData<T> {
  const [state, setState] = useState<{ readonly data: T | null; readonly readAt: number; readonly failed: boolean }>({ data: null, readAt: 0, failed: false });

  const show = useCallback((data: T): void => setState({ data, readAt: Date.now(), failed: false }), []);
  const fail = useCallback((): void => setState((before) => ({ ...before, failed: true })), []);
  const reload = useCallback((): Promise<void> => read<T>(url).then(show, fail), [url, show, fail]);

  useEffect(() => {
    const controller = new AbortController();
    const refresh = (): void => {
      read<T>(url, controller.signal).then(show, () => {
        if (!controller.signal.aborted) fail();
      });
    };
    refresh();
    const timer = everyMs === null ? null : setInterval(() => {
      if (document.visibilityState === 'visible') refresh();
    }, everyMs);
    return () => {
      controller.abort();
      if (timer !== null) clearInterval(timer);
    };
  }, [url, everyMs, show, fail]);

  return { ...state, show, reload };
}

/** A change through a guarded address: its `data`, or an exception with nothing of the answer in it. */
export async function sendChange<T>(url: string, body: Readonly<Record<string, unknown>> = {}): Promise<T> {
  const response = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, credentials: 'same-origin', body: JSON.stringify(body) });
  leaveIfSignedOut(response.status);
  if (!response.ok) throw new RefusedRequest(response.status);
  return ((await response.json()) as { data: T }).data;
}

export class RefusedRequest extends Error {
  constructor(readonly status: number) {
    super('refused');
  }
}
