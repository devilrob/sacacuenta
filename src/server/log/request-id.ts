/** Author: Roberto Martin — www.getconnection.us */

/**
 * ARC-API-5 request id: `req_` + 32 lowercase hexadecimal characters. This file is the ONE place that defines the format and mints an id
 * (a CSPRNG: Web Crypto, which exists in every Node runtime this application runs on). It imports nothing, so `src/proxy.ts`, the route
 * wrapper and the three legacy generators share one definition.
 *
 * The id is a correlation label only (ARC-API-5): it is never an authentication credential and never an input to authentication,
 * authorization, CSRF, session identity, cookie names or attributes, rate-limit identity, trusted-scheme resolution or user privilege.
 */
export const REQUEST_ID_PATTERN = /^req_[0-9a-f]{32}$/;

export function isRequestId(value: unknown): value is string {
  return typeof value === 'string' && REQUEST_ID_PATTERN.test(value);
}

export function mintRequestId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  let hex = '';
  for (const byte of bytes) hex += byte.toString(16).padStart(2, '0');
  return `req_${hex}`;
}

/** Where the authoritative id of a request came from (the `idSource` field of the log schema). */
export type IdSource = 'ingress' | 'proxy' | 'forwarded' | 'wrapper';

/**
 * Internal request header through which `src/proxy.ts` tells the route wrapper where the id it forwards came from. The proxy REPLACES it
 * on every forwarded request, so a client-sent value never survives; it is a log label and decides nothing.
 */
export const ID_SOURCE_HEADER = 'x-sc-request-id-source';

export function parseIdSource(value: string | null | undefined): IdSource | null {
  return value === 'ingress' || value === 'proxy' ? value : null;
}
