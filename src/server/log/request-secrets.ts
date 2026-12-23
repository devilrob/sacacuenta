/** Author: Roberto Martin — www.getconnection.us */

/**
 * The secrets of ONE request, taken from that request's own headers: every cookie value (raw, URL-decoded and URL-encoded form) and the
 * `Authorization` value and credential. They are what the redaction policy replaces by value inside the strings of a record emitted for that
 * request. This reads request data only: it never reads the environment or any provider or application credential.
 */
type HeaderValue = string | readonly string[] | null | undefined;

function first(value: HeaderValue): string | undefined {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.filter((item): item is string => typeof item === 'string').join('; ');
  return undefined;
}

function variants(value: string): string[] {
  const out = [value];
  try {
    const decoded = decodeURIComponent(value);
    if (decoded !== value) out.push(decoded);
  } catch {
    // not URL-encoded text
  }
  try {
    const encoded = encodeURIComponent(value);
    if (encoded !== value) out.push(encoded);
  } catch {
    // lone surrogate: no encoded form
  }
  return out;
}

/** The names in the IANA HTTP Authentication Scheme Registry (lower case): public identifiers, never secrets when they stand alone. */
const PUBLIC_AUTH_SCHEMES: ReadonlySet<string> = new Set([
  'basic', 'bearer', 'concealed', 'digest', 'dpop', 'gnap', 'hoba', 'mutual', 'negotiate', 'oauth', 'privatetoken', 'scram-sha-1', 'scram-sha-256', 'vapid',
]);

/** `lookup` returns the value of a header by lower-case name (a `Headers` instance or a Node/Next header record, case-insensitively). */
export function secretsFromHeaders(lookup: (name: string) => HeaderValue): string[] {
  const secrets: string[] = [];
  const cookie = first(lookup('cookie'));
  if (cookie !== undefined) {
    for (const part of cookie.split(';')) {
      const value = part.slice(part.indexOf('=') + 1).trim();
      if (value !== '') secrets.push(...variants(value));
    }
  }
  const authorization = first(lookup('authorization'))?.trim();
  if (authorization !== undefined && authorization !== '') {
    const credential = authorization.split(/\s+/).slice(1).join(' ');
    // ARC-OBS-2: the public scheme identifier (the first token, for example `Bearer`) taken ALONE is not a
    // secret, so a header that is only a registered scheme word yields no needle. This is decided HERE, where the origin of the text is known: a cookie
    // whose value is the same word is derived from the cookie above and stays a needle. A single token that is not a registered scheme word could be a
    // bare credential and stays protected (fail closed); a header with a credential keeps its full value and the credential, whatever their length.
    if (credential !== '' || !PUBLIC_AUTH_SCHEMES.has(authorization.toLowerCase())) secrets.push(authorization);
    if (credential !== '') secrets.push(...variants(credential));
  }
  return secrets;
}

/** A case-insensitive lookup over a plain header record (the shape Next.js hands `onRequestError`). */
export function recordLookup(headers: Readonly<Record<string, HeaderValue>> | undefined): (name: string) => HeaderValue {
  return (name) => {
    if (headers === undefined) return undefined;
    for (const key of Object.keys(headers)) if (key.toLowerCase() === name) return headers[key];
    return undefined;
  };
}
