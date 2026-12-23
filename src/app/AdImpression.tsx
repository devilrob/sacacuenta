/** Author: Roberto Martin — www.getconnection.us */
'use client';

import { useEffect } from 'react';

/** Tokens this page load has already sent: one POST per token, even if React runs the effect again (development double run, remount). */
const sent = new Set<string>();

/**
 * The post-render impression trigger. It renders nothing. After the browser has mounted the rendered
 * first-party creative, it sends exactly ONE same-origin `POST /api/ads/impression` with the JSON body `{"token": …}`: the
 * browser adds `Origin`/`Sec-Fetch-Site`, which the server's ARC-SEC-8 check verifies. There is no GET, image, beacon,
 * retry, storage, cookie access or third-party request; a failed request is simply not counted. Server rendering alone
 * sends nothing, so an impression is counted only for a creative that actually rendered.
 */
export function AdImpression({ token }: { token: string }) {
  useEffect(() => {
    if (sent.has(token)) return;
    sent.add(token);
    fetch('/api/ads/impression', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token }),
      credentials: 'same-origin',
      cache: 'no-store',
    }).catch(() => undefined);
  }, [token]);
  return null;
}
