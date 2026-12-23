/** Author: Roberto Martin — www.getconnection.us */
import { describe, expect, it } from 'vitest';
import { SESSION_LIFETIME_SECONDS } from '../../src/domain/identity';
import {
  PLAIN_COOKIE_NAME,
  SECURE_COOKIE_NAME,
  getOrCreateSession,
  isSecureRequest,
  readSessionCookie,
  serializeSessionCookie,
  sessionCookieName,
} from '../../src/server/identity/http';
import { hashSessionToken } from '../../src/server/identity/service';
import {
  DAY,
  HOUR,
  LIFETIME_MS,
  T0,
  TOKEN,
  UUID_V4,
  cookieName,
  cookieToken,
  count,
  fileBytesContain,
  iso,
  newSessionEnv,
  operatorSql,
  query,
  sessionRow,
  installMigratedTemplate,
} from './support';

/**
 * Secure cookie/session integration on a real migrated SQLite database with a fake Clock. Contract-bearing tests
 * name the rules they verify: ARC-ID-1/5/7 (lazy creation, unknown or invalid cookie → new identity), ARC-ID-2/4/10 (opaque
 * unsigned cookie value, names and attributes), ARC-ID-11 (sliding renewal, separate `last_seen_at` throttle), ARC-ID-12
 * (format first, liveness), ARC-SEC-11 (secure request / TRUST_PROXY).
 */

installMigratedTemplate();

const HTTP = 'http://localhost:3000/api/session';
const HTTPS = 'https://example.test/api/session';

function request(url: string, headers: Record<string, string> = {}): Request {
  return new Request(url, { headers });
}

const withCookie = (url: string, name: string, token: string, extra: Record<string, string> = {}): Request => request(url, { cookie: `${name}=${token}`, ...extra });

describe('secure request and cookie names (ARC-SEC-11, ARC-ID-10)', () => {
  it('direct https is secure, direct http is not; forwarded headers matter only with TRUST_PROXY', () => {
    expect(isSecureRequest(request(HTTPS), false)).toBe(true);
    expect(isSecureRequest(request(HTTPS), true)).toBe(true);
    expect(isSecureRequest(request(HTTP), false)).toBe(false);
    expect(isSecureRequest(request(HTTP), true)).toBe(false);
    // TRUST_PROXY=true: the FIRST X-Forwarded-Proto value decides.
    expect(isSecureRequest(request(HTTP, { 'x-forwarded-proto': 'https' }), true)).toBe(true);
    expect(isSecureRequest(request(HTTP, { 'x-forwarded-proto': 'HTTPS' }), true)).toBe(true);
    expect(isSecureRequest(request(HTTP, { 'x-forwarded-proto': 'https, http' }), true)).toBe(true);
    expect(isSecureRequest(request(HTTP, { 'x-forwarded-proto': 'http, https' }), true)).toBe(false);
    expect(isSecureRequest(request(HTTP, { 'x-forwarded-proto': 'http' }), true)).toBe(false);
    // TRUST_PROXY=false: a spoofed forwarded protocol is ignored entirely.
    expect(isSecureRequest(request(HTTP, { 'x-forwarded-proto': 'https' }), false)).toBe(false);
    expect(isSecureRequest(request(HTTP, { 'x-forwarded-proto': 'https, https' }), false)).toBe(false);
  });

  it('the cookie name is __Host-sc_session when secure and sc_session otherwise', () => {
    expect(SECURE_COOKIE_NAME).toBe('__Host-sc_session');
    expect(PLAIN_COOKIE_NAME).toBe('sc_session');
    expect(sessionCookieName(true)).toBe('__Host-sc_session');
    expect(sessionCookieName(false)).toBe('sc_session');
  });

  it('ARC-ID-10: the attributes are exactly HttpOnly, SameSite=Lax, Path=/, Max-Age=15552000 (+ Secure iff secure); never Domain or Expires', () => {
    const token = 'A'.repeat(43);
    const plain = serializeSessionCookie(token, false).split('; ');
    expect(plain).toEqual([`sc_session=${token}`, 'Max-Age=15552000', 'Path=/', 'HttpOnly', 'SameSite=Lax']);
    const secure = serializeSessionCookie(token, true).split('; ');
    expect(secure).toEqual([`__Host-sc_session=${token}`, 'Max-Age=15552000', 'Path=/', 'HttpOnly', 'SameSite=Lax', 'Secure']);
    expect(SESSION_LIFETIME_SECONDS).toBe(15_552_000);
    for (const value of [...plain, ...secure]) expect(value).not.toMatch(/^(Domain|Expires)/i);
    // __Host- prefix rules: Secure, Path=/, no Domain (browsers reject the cookie otherwise).
    expect(secure).toContain('Secure');
    expect(secure).toContain('Path=/');
    expect(plain).not.toContain('Secure');
  });
});

describe('cookie parsing is bounded and never throws (ARC-ID-12: shape first, nothing else touches the database)', () => {
  const token = 'Zx9-_'.repeat(8) + 'abc'; // 43 characters over the base64url alphabet
  it('reads exactly one well-formed value of the right cookie name, among other cookies', () => {
    expect(token).toMatch(TOKEN);
    expect(readSessionCookie(`sc_session=${token}`, 'sc_session')).toBe(token);
    expect(readSessionCookie(`theme=dark; sc_session=${token}; other=1`, 'sc_session')).toBe(token);
    expect(readSessionCookie(`  sc_session =${token}`, 'sc_session')).toBe(token);
    expect(readSessionCookie(`sc_session=${token}`, '__Host-sc_session')).toBeNull(); // the other cookie name is not read
    expect(readSessionCookie(`__Host-sc_session=${token}`, 'sc_session')).toBeNull();
    expect(readSessionCookie(`xsc_session=${token}`, 'sc_session')).toBeNull();
    expect(readSessionCookie(`SC_SESSION=${token}`, 'sc_session')).toBeNull(); // names are case-sensitive
  });

  it.each<[string, string | null]>([
    ['null header', null],
    ['empty header', ''],
    ['no equals sign', 'sc_session'],
    ['empty value', 'sc_session='],
    ['too short', `sc_session=${'A'.repeat(42)}`],
    ['too long', `sc_session=${'A'.repeat(44)}`],
    ['base64 padding', `sc_session=${'A'.repeat(42)}=`],
    ['standard base64 plus', `sc_session=${'A'.repeat(42)}+`],
    ['standard base64 slash', `sc_session=${'A'.repeat(42)}/`],
    ['unicode', `sc_session=${'A'.repeat(42)}é`],
    ['double-quoted value', `sc_session="${'A'.repeat(43)}"`],
    ['whitespace inside', `sc_session=${'A'.repeat(20)} ${'A'.repeat(22)}`],
    ['10 KB value', `sc_session=${'A'.repeat(10 * 1024)}`],
    ['10 MB header', `sc_session=${'A'.repeat(10 * 1024 * 1024)}`],
    ['duplicate names with the same value', `sc_session=${'A'.repeat(43)}; sc_session=${'A'.repeat(43)}`],
    ['duplicate names with conflicting values', `sc_session=${'A'.repeat(43)}; sc_session=${'B'.repeat(43)}`],
    ['valid value hidden behind a huge header', `${'x=y; '.repeat(3000)}sc_session=${'A'.repeat(43)}`],
  ])('%s → no session cookie, no exception', (_label, header) => {
    expect(() => readSessionCookie(header, 'sc_session')).not.toThrow();
    expect(readSessionCookie(header, 'sc_session')).toBeNull();
  });
});

describe('getOrCreateSession: lazy creation and reuse (ARC-ID-1, ARC-ID-5, ARC-ID-7)', () => {
  it('no cookie: creates exactly one user and session and returns one Set-Cookie; a second request with it reuses the SAME user', async () => {
    const env = newSessionEnv('lazy');
    expect(count(env.dbPath, 'users')).toBe(0); // nothing is created before the first identity-requiring call
    const first = await getOrCreateSession(request(HTTP), { identity: env.identity, trustProxy: false });
    expect(first.outcome).toBe('created');
    expect(first.userId).toMatch(UUID_V4);
    expect(first.setCookie).not.toBeNull();
    expect(cookieName(first.setCookie as string)).toBe('sc_session');
    const token = cookieToken(first.setCookie as string);
    expect(token).toMatch(TOKEN);
    expect(count(env.dbPath, 'users')).toBe(1);
    expect(count(env.dbPath, 'sessions')).toBe(1);

    const second = await getOrCreateSession(withCookie(HTTP, 'sc_session', token), { identity: env.identity, trustProxy: false });
    expect(second).toEqual({ userId: first.userId, setCookie: null, outcome: 'existing' });
    expect(count(env.dbPath, 'users')).toBe(1);
    expect(count(env.dbPath, 'sessions')).toBe(1);
  });

  it('the cookie value is the opaque token: 43-char base64url of 32 random bytes, no JSON, no user id, no session id, no timestamp', async () => {
    const env = newSessionEnv('opaque');
    const created = await getOrCreateSession(request(HTTP), { identity: env.identity, trustProxy: false });
    const token = cookieToken(created.setCookie as string);
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(token).toHaveLength(43);
    expect(Buffer.from(token, 'base64url')).toHaveLength(32);
    expect(() => JSON.parse(token)).toThrow();
    const sessionId = (query<{ id: string }>(env.dbPath, 'SELECT id FROM sessions')[0] as { id: string }).id;
    for (const secret of [created.userId, sessionId, created.userId.replaceAll('-', ''), sessionId.replaceAll('-', ''), '2030', String(T0)]) {
      expect(token).not.toContain(secret);
      expect(Buffer.from(token, 'base64url').toString('latin1')).not.toContain(secret);
    }
    // No signing or MAC: the cookie value IS the token whose SHA-256 the database holds (ARC-ID-3), nothing derived from a secret.
    expect(query<{ token_hash: string }>(env.dbPath, 'SELECT token_hash FROM sessions')).toEqual([{ token_hash: hashSessionToken(token) }]);
  });

  it('the plaintext token is in no database byte (audit), only its digest', async () => {
    const env = newSessionEnv('audit');
    const created = await getOrCreateSession(request(HTTP), { identity: env.identity, trustProxy: false });
    const token = cookieToken(created.setCookie as string);
    expect(fileBytesContain(env.dbPath, token)).toBe(false);
    expect(fileBytesContain(env.dbPath, hashSessionToken(token))).toBe(true);
    env.clock.set(T0 + 2 * DAY);
    await getOrCreateSession(withCookie(HTTP, 'sc_session', token), { identity: env.identity, trustProxy: false });
    expect(fileBytesContain(env.dbPath, token)).toBe(false);
  });

  it('a well-shaped but unknown or altered token is replaced by a NEW identity; the client value is never adopted or stored', async () => {
    const env = newSessionEnv('tamper');
    const original = await getOrCreateSession(request(HTTP), { identity: env.identity, trustProxy: false });
    const token = cookieToken(original.setCookie as string);
    const altered = `${token.slice(0, 42)}${token.endsWith('A') ? 'B' : 'A'}`; // one character changed, still well-formed
    expect(altered).toMatch(TOKEN);
    expect(altered).not.toBe(token);
    const unknown = 'q'.repeat(43);
    for (const value of [altered, unknown]) {
      const replaced = await getOrCreateSession(withCookie(HTTP, 'sc_session', value), { identity: env.identity, trustProxy: false });
      expect(replaced.outcome).toBe('created');
      expect(replaced.userId).not.toBe(original.userId);
      const newToken = cookieToken(replaced.setCookie as string);
      expect(newToken).not.toBe(value);
      expect(newToken).not.toBe(token);
      // never adopted: neither the value nor its digest is stored, and the digest of the fresh token is
      expect(fileBytesContain(env.dbPath, value)).toBe(false);
      expect(query(env.dbPath, 'SELECT 1 AS x FROM sessions WHERE token_hash = ?', hashSessionToken(value))).toEqual([]);
    }
    expect(count(env.dbPath, 'users')).toBe(3);
    // the original session is untouched and still resolves to the original user
    expect((await getOrCreateSession(withCookie(HTTP, 'sc_session', token), { identity: env.identity, trustProxy: false })).userId).toBe(original.userId);
  });

  it('a malformed cookie value yields a new identity and never an error', async () => {
    const env = newSessionEnv('malformed');
    let expected = 0;
    for (const value of ['', 'short', 'A'.repeat(44), `${'A'.repeat(42)}=`, `${'A'.repeat(42)}é`, 'A'.repeat(10 * 1024)]) {
      const result = await getOrCreateSession(request(HTTP, { cookie: `sc_session=${value}` }), { identity: env.identity, trustProxy: false });
      expect(result.outcome).toBe('created');
      expected += 1;
    }
    expect(count(env.dbPath, 'users')).toBe(expected);
  });

  it('an expired session is not resumed and not renewed: a new identity is created and the old row is left as it was', async () => {
    const env = newSessionEnv('expired');
    const first = await getOrCreateSession(request(HTTP), { identity: env.identity, trustProxy: false });
    const token = cookieToken(first.setCookie as string);
    const before = sessionRow(env.dbPath, token);
    env.clock.set(T0 + LIFETIME_MS); // `expires_at > now` is strict: expired at the boundary
    const replaced = await getOrCreateSession(withCookie(HTTP, 'sc_session', token), { identity: env.identity, trustProxy: false });
    expect(replaced.outcome).toBe('created');
    expect(replaced.userId).not.toBe(first.userId);
    expect(cookieToken(replaced.setCookie as string)).not.toBe(token);
    expect(sessionRow(env.dbPath, token)).toEqual(before); // not renewed, not touched, not revived
  });

  it('a revoked session is not resumed and not renewed; it stays revoked and a new identity is created', async () => {
    const env = newSessionEnv('revoked');
    const first = await getOrCreateSession(request(HTTP), { identity: env.identity, trustProxy: false });
    const token = cookieToken(first.setCookie as string);
    env.clock.set(T0 + 3 * DAY);
    await env.identity.revoke(token);
    const before = sessionRow(env.dbPath, token);
    expect(before.revoked_at).toBe(iso(T0 + 3 * DAY));
    env.clock.set(T0 + 10 * DAY); // even far past the renewal threshold
    const replaced = await getOrCreateSession(withCookie(HTTP, 'sc_session', token), { identity: env.identity, trustProxy: false });
    expect(replaced.outcome).toBe('created');
    expect(replaced.userId).not.toBe(first.userId);
    expect(sessionRow(env.dbPath, token)).toEqual(before);
  });

  it('a DISABLED user does not resume or renew; a new identity is created and the user is not re-enabled', async () => {
    const env = newSessionEnv('disabled');
    const first = await getOrCreateSession(request(HTTP), { identity: env.identity, trustProxy: false });
    const token = cookieToken(first.setCookie as string);
    operatorSql(env.dbPath, "UPDATE users SET status = 'DISABLED' WHERE id = ?", first.userId);
    const before = sessionRow(env.dbPath, token);
    env.clock.set(T0 + 5 * DAY);
    const replaced = await getOrCreateSession(withCookie(HTTP, 'sc_session', token), { identity: env.identity, trustProxy: false });
    expect(replaced.outcome).toBe('created');
    expect(replaced.userId).not.toBe(first.userId);
    expect(sessionRow(env.dbPath, token)).toEqual(before);
    expect(query(env.dbPath, 'SELECT status FROM users WHERE id = ?', first.userId)).toEqual([{ status: 'DISABLED' }]);
  });
});

describe('secure cookies and TRUST_PROXY through getOrCreateSession (ARC-ID-10, ARC-SEC-11)', () => {
  it('a secure request gets __Host-sc_session with Secure and resumes only through that name; the other name is ignored', async () => {
    const env = newSessionEnv('secure');
    const created = await getOrCreateSession(request(HTTPS), { identity: env.identity, trustProxy: false });
    const setCookie = created.setCookie as string;
    expect(cookieName(setCookie)).toBe('__Host-sc_session');
    expect(setCookie.split('; ')).toContain('Secure');
    expect(setCookie.split('; ')).toContain('Path=/');
    expect(setCookie).not.toMatch(/Domain=/i);
    const token = cookieToken(setCookie);
    expect(await getOrCreateSession(withCookie(HTTPS, '__Host-sc_session', token), { identity: env.identity, trustProxy: false })).toMatchObject({ userId: created.userId, outcome: 'existing' });
    // the plain-name cookie is not accepted on a secure request, and the __Host- one is not read on a plain request
    expect((await getOrCreateSession(withCookie(HTTPS, 'sc_session', token), { identity: env.identity, trustProxy: false })).outcome).toBe('created');
    expect((await getOrCreateSession(withCookie(HTTP, '__Host-sc_session', token), { identity: env.identity, trustProxy: false })).outcome).toBe('created');
  });

  it('TRUST_PROXY=true honours X-Forwarded-Proto: https (secure cookie); TRUST_PROXY=false ignores a spoofed value (plain cookie)', async () => {
    const env = newSessionEnv('proxy');
    const spoofed = { 'x-forwarded-proto': 'https' };
    const trusted = await getOrCreateSession(request(HTTP, spoofed), { identity: env.identity, trustProxy: true });
    expect(cookieName(trusted.setCookie as string)).toBe('__Host-sc_session');
    expect((trusted.setCookie as string).split('; ')).toContain('Secure');
    const untrusted = await getOrCreateSession(request(HTTP, spoofed), { identity: env.identity, trustProxy: false });
    expect(cookieName(untrusted.setCookie as string)).toBe('sc_session');
    expect((untrusted.setCookie as string).split('; ')).not.toContain('Secure');
    // TRUST_PROXY=true but the proxy says http: not secure
    const plain = await getOrCreateSession(request(HTTP, { 'x-forwarded-proto': 'http' }), { identity: env.identity, trustProxy: true });
    expect(cookieName(plain.setCookie as string)).toBe('sc_session');
  });
});

describe('sliding renewal (ARC-ID-11; ARC-ENT-3 expires_at is extended by renewal only)', () => {
  it('+23 h: no renewal, no Set-Cookie, expires_at unchanged; +25 h: expires_at = now + 180 d and the SAME token is re-issued', async () => {
    const env = newSessionEnv('renew');
    const created = await getOrCreateSession(request(HTTP), { identity: env.identity, trustProxy: false });
    const token = cookieToken(created.setCookie as string);
    expect(sessionRow(env.dbPath, token).expires_at).toBe(iso(T0 + LIFETIME_MS));

    env.clock.set(T0 + 23 * HOUR);
    const early = await getOrCreateSession(withCookie(HTTP, 'sc_session', token), { identity: env.identity, trustProxy: false });
    expect(early).toEqual({ userId: created.userId, setCookie: null, outcome: 'existing' });
    expect(sessionRow(env.dbPath, token).expires_at).toBe(iso(T0 + LIFETIME_MS));

    env.clock.set(T0 + 25 * HOUR);
    const renewed = await getOrCreateSession(withCookie(HTTP, 'sc_session', token), { identity: env.identity, trustProxy: false });
    expect(renewed.outcome).toBe('renewed');
    expect(renewed.userId).toBe(created.userId);
    expect(renewed.setCookie).toBe(serializeSessionCookie(token, false)); // same token value, fresh Max-Age=15552000, no rotation
    expect(cookieToken(renewed.setCookie as string)).toBe(token);
    expect(sessionRow(env.dbPath, token).expires_at).toBe(iso(T0 + 25 * HOUR + LIFETIME_MS));
    expect(count(env.dbPath, 'users')).toBe(1);
    expect(count(env.dbPath, 'sessions')).toBe(1);
  });

  it('the boundary is inclusive: 24 h − 1 ms does not renew, exactly 24 h does (expires_at − now <= lifetime − 24 h)', async () => {
    const env = newSessionEnv('boundary');
    const created = await getOrCreateSession(request(HTTP), { identity: env.identity, trustProxy: false });
    const token = cookieToken(created.setCookie as string);
    env.clock.set(T0 + DAY - 1);
    expect((await getOrCreateSession(withCookie(HTTP, 'sc_session', token), { identity: env.identity, trustProxy: false })).outcome).toBe('existing');
    expect(sessionRow(env.dbPath, token).expires_at).toBe(iso(T0 + LIFETIME_MS));
    env.clock.set(T0 + DAY);
    expect((await getOrCreateSession(withCookie(HTTP, 'sc_session', token), { identity: env.identity, trustProxy: false })).outcome).toBe('renewed');
    expect(sessionRow(env.dbPath, token).expires_at).toBe(iso(T0 + DAY + LIFETIME_MS));
  });

  it('after a renewal the next one is due only 24 h later (no renewal on every request), and there is no absolute cap', async () => {
    const env = newSessionEnv('chain');
    const created = await getOrCreateSession(request(HTTP), { identity: env.identity, trustProxy: false });
    const token = cookieToken(created.setCookie as string);
    let now = T0;
    let renewals = 0;
    for (let step = 0; step < 40; step += 1) {
      now += 7 * HOUR; // a visit every 7 hours for ~11.7 days
      env.clock.set(now);
      const result = await getOrCreateSession(withCookie(HTTP, 'sc_session', token), { identity: env.identity, trustProxy: false });
      expect(result.userId).toBe(created.userId);
      if (result.outcome === 'renewed') renewals += 1;
    }
    // Visits are 7 h apart, so a renewal (>= 24 h after the last one) falls on every 4th visit: 28 h, 56 h, … 280 h = 10 of 40.
    expect(renewals).toBe(10);
    // the expiry always follows the LAST renewal, far beyond the original 180 days
    expect(Date.parse(sessionRow(env.dbPath, token).expires_at)).toBeGreaterThan(T0 + LIFETIME_MS);
    expect(count(env.dbPath, 'sessions')).toBe(1);
    // 40 real visits, each a durable write (`synchronous = FULL`): the duration is proportional to disk latency (6.9 s at 100 ms per
    // fsync), so this test alone has a local 60 s limit instead of the default 5 s, as the 1 000-creation tests do.
  }, 60_000);

  it('idle for the whole lifetime: 181 days later the session no longer resolves and is replaced (never renewed from an expired state)', async () => {
    const env = newSessionEnv('idle');
    const created = await getOrCreateSession(request(HTTP), { identity: env.identity, trustProxy: false });
    const token = cookieToken(created.setCookie as string);
    env.clock.set(T0 + 181 * DAY);
    const replaced = await getOrCreateSession(withCookie(HTTP, 'sc_session', token), { identity: env.identity, trustProxy: false });
    expect(replaced.outcome).toBe('created');
    expect(sessionRow(env.dbPath, token).expires_at).toBe(iso(T0 + LIFETIME_MS));
  });

  it('last_seen_at and expires_at follow SEPARATE clocks: 1 h throttle for last_seen_at (unchanged), 24 h for renewal', async () => {
    const env = newSessionEnv('clocks');
    const created = await getOrCreateSession(request(HTTP), { identity: env.identity, trustProxy: false });
    const token = cookieToken(created.setCookie as string);
    const seen = (): string => sessionRow(env.dbPath, token).last_seen_at;
    const userSeen = (): string => (query<{ last_seen_at: string }>(env.dbPath, 'SELECT last_seen_at FROM users WHERE id = ?', created.userId)[0] as { last_seen_at: string }).last_seen_at;
    const visit = async (ms: number): Promise<string> => {
      env.clock.set(ms);
      return (await getOrCreateSession(withCookie(HTTP, 'sc_session', token), { identity: env.identity, trustProxy: false })).outcome;
    };

    expect(await visit(T0 + 30 * 60_000)).toBe('existing'); // inside both windows
    expect([seen(), userSeen(), sessionRow(env.dbPath, token).expires_at]).toEqual([iso(T0), iso(T0), iso(T0 + LIFETIME_MS)]);

    expect(await visit(T0 + HOUR)).toBe('existing'); // last_seen due (>= 3 600 s), renewal not due
    expect([seen(), userSeen(), sessionRow(env.dbPath, token).expires_at]).toEqual([iso(T0 + HOUR), iso(T0 + HOUR), iso(T0 + LIFETIME_MS)]);

    expect(await visit(T0 + HOUR + 59 * 60_000)).toBe('existing'); // last_seen throttled again, renewal still not due
    expect(seen()).toBe(iso(T0 + HOUR));

    expect(await visit(T0 + DAY)).toBe('renewed'); // both due at once: both written, independently
    expect([seen(), userSeen(), sessionRow(env.dbPath, token).expires_at]).toEqual([iso(T0 + DAY), iso(T0 + DAY), iso(T0 + DAY + LIFETIME_MS)]);

    expect(await visit(T0 + DAY + 2 * HOUR)).toBe('existing'); // last_seen due again; renewal not (just renewed)
    expect([seen(), sessionRow(env.dbPath, token).expires_at]).toEqual([iso(T0 + DAY + 2 * HOUR), iso(T0 + DAY + LIFETIME_MS)]);
  });

  it('the repository guard never shortens an expiry and never renews a live session that is not due, revoked, expired or disabled', async () => {
    const env = newSessionEnv('guard');
    const created = await env.identity.createAnonymousUser();
    const hash = hashSessionToken(created.token);
    const at = (ms: number): string => iso(ms);
    const expiry = (): string => sessionRow(env.dbPath, created.token).expires_at;
    const original = expiry();
    // not due (expires_at is later than renewBefore): nothing happens
    expect(env.repo.renewSession(hash, at(T0), at(T0 + LIFETIME_MS - DAY - 1), at(T0 + LIFETIME_MS))).toBe(false);
    expect(expiry()).toBe(original);
    // due: extended once; the very same statement repeated (a concurrent or stale renewal) changes nothing and never shortens
    expect(env.repo.renewSession(hash, at(T0 + DAY), at(T0 + DAY + LIFETIME_MS - DAY), at(T0 + DAY + LIFETIME_MS))).toBe(true);
    expect(expiry()).toBe(at(T0 + DAY + LIFETIME_MS));
    expect(env.repo.renewSession(hash, at(T0 + DAY), at(T0 + DAY + LIFETIME_MS - DAY), at(T0 + DAY + LIFETIME_MS))).toBe(false);
    expect(env.repo.renewSession(hash, at(T0 + 2 * DAY), at(T0 + LIFETIME_MS + DAY), at(T0 + 2 * DAY + LIFETIME_MS))).toBe(true); // a later renewal lengthens
    const longest = expiry();
    // a STALE renewal, computed from a clock EARLIER than the last renewal (T0 + 2 d), would shorten the expiry to T0 + 36 h + 180 d;
    // it is not due against the current expiry, so the guard refuses it and the expiry is unchanged
    expect(env.repo.renewSession(hash, at(T0 + 36 * HOUR), at(T0 + 36 * HOUR + LIFETIME_MS - DAY), at(T0 + 36 * HOUR + LIFETIME_MS))).toBe(false);
    expect(expiry()).toBe(longest);
    // exactly 24 h after the last renewal it is due again (inclusive boundary at the repository too)
    expect(env.repo.renewSession(hash, at(T0 + 3 * DAY), at(T0 + 3 * DAY + LIFETIME_MS - DAY), at(T0 + 3 * DAY + LIFETIME_MS))).toBe(true);
    expect(Date.parse(expiry())).toBeGreaterThan(Date.parse(longest));
    // expired at `now` (expires_at > now is strict): no renewal even if "due"
    const current = Date.parse(expiry());
    expect(env.repo.renewSession(hash, at(current), at(current + LIFETIME_MS), at(current + LIFETIME_MS))).toBe(false);
    // unknown hash
    expect(env.repo.renewSession('0'.repeat(64), at(T0), at(T0 + LIFETIME_MS), at(T0 + 2 * LIFETIME_MS))).toBe(false);
    // revoked
    await env.identity.revoke(created.token);
    const revokedExpiry = expiry();
    expect(env.repo.renewSession(hash, at(T0 + DAY), at(T0 + LIFETIME_MS + 10 * DAY), at(T0 + DAY + LIFETIME_MS + 10 * DAY))).toBe(false);
    expect(expiry()).toBe(revokedExpiry);
    // disabled user
    const other = await env.identity.createAnonymousUser();
    const otherUser = other.userId;
    operatorSql(env.dbPath, "UPDATE users SET status = 'DISABLED' WHERE id = ?", otherUser);
    const before = sessionRow(env.dbPath, other.token).expires_at;
    expect(env.repo.renewSession(hashSessionToken(other.token), at(T0 + DAY), at(T0 + LIFETIME_MS + 10 * DAY), at(T0 + DAY + LIFETIME_MS + 10 * DAY))).toBe(false);
    expect(sessionRow(env.dbPath, other.token).expires_at).toBe(before);
  });
});
