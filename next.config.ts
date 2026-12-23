/** Author: Roberto Martin — www.getconnection.us */
import type { NextConfig } from 'next';

const nextConfig: NextConfig = {
  output: 'standalone',
  // Next's built-in trailing-slash 308 runs BEFORE `src/proxy.ts` and carries none of the ARC-SEC-9 headers.
  // It is turned off so that EVERY single-trailing-slash request (`/foo/`, `/admin/`, `/api/rates/` ...) reaches the proxy, which issues the
  // identical permanent 308 (query string preserved) WITH the full header set and its own fresh nonce. There is deliberately no
  // `redirects()` and no `headers()` entry here: a redirect that bypasses the proxy would be an uncovered response, and a second header
  // source would duplicate or contradict the one mechanism (ARC-SEC-9).
  //
  // The repeated-slash / backslash normalization 308 is NOT reachable from this file. Measured in
  // the pinned production build (Node 24.21.0, Next.js 16.3.5): `skipProxyUrlNormalize: true` leaves it unchanged and a `headers()` rule
  // is not applied to it, so no option is set here for it. Its enforcement owner is the nginx ingress (docs/operations/nginx/sacacuenta.conf).
  skipTrailingSlashRedirect: true,
};

export default nextConfig;
