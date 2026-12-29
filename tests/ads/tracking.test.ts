/** Author: Roberto Martin — www.getconnection.us */
import { spawn, spawnSync } from 'node:child_process';
import { createHmac, randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AdImpression } from '../../src/app/AdImpression';
import * as clickRoute from '../../src/app/api/ads/click/route';
import * as impressionRoute from '../../src/app/api/ads/impression/route';
import RatesPage from '../../src/app/rates/page';
import type { AdClock, AdRepository } from '../../src/domain/ads/repository';
import { loadAdSlot } from '../../src/server/ads/service';
import {
  CLICK_PURPOSE,
  IMPRESSION_PURPOSE,
  MAX_TRACKED_KEYS,
  TRACKING_TOKEN_TTL_SECONDS,
  USER_LIMIT_PER_MINUTE,
  createTrackingState,
  handleClickRequest,
  handleImpressionRequest,
  issueTrackingTokens,
  safeRedirectTarget,
  trackingMethodNotAllowed,
  verifyTrackingToken,
  type TrackingOptions,
} from '../../src/server/ads/tracking';
import { DatabaseError, closeDatabase, openDatabase } from '../../src/server/db';
import { createAdRepository } from '../../src/server/db/ad-repository';
import { createIdentityRepository } from '../../src/server/db/identity-repository';
import { findExistingSessionUser } from '../../src/server/identity/http';
import { createRenewableIdentityService } from '../../src/server/identity/service';
import { AdSlot } from '../../src/ui/ads';
import { count, installMigratedTemplate, newMigratedDataDir } from '../identity/support';

/**
 * impression/click integrity (ARC-ADS-2/5, ARC-ID-7/9, ARC-SEC-8/10, ARC-API-2/5/6) under the effective
 * contract and the project's issuance-time rulings recorded in the
 * and the implementation commit: current eligibility governs selection and token issuance only;
 * an issued token stays valid until its first successful use or its fixed 10-minute expiry. The real routes with the
 * startup-fixed flag ON run in a fresh process started by the runner at the bottom (`P07T04_SCENARIO` is set only there).
 */

const effects = vi.hoisted(() => ({ run: false }));
// The client trigger's effect cannot run without a DOM; this runs it synchronously when a test asks, to prove its POSTs.
vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return { ...actual, useEffect: (effect: () => void, deps?: unknown[]) => (effects.run ? effect() : actual.useEffect(effect, deps)) };
});

installMigratedTemplate();

const root = join(__dirname, '../..');
const code = (file: string) => readFileSync(join(root, file), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
const SCENARIO = process.env['P07T04_SCENARIO'];
const FRESH = 'P07T04 fresh-process tracking scenario';
const HOME_SLOT = 'home_rate_summary_bottom';
const SECRET = 'p07t04-test-secret-0123456789abcdefghijklmnop';
const T0 = Date.parse('2027-03-01T12:00:00.000Z');
const TTL_MS = 600_000;
const ORIGIN = 'http://localhost:3000';
const REQUEST_ID = /^req_[0-9a-f]{32}$/;
const TOKEN_SHAPE = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/;

/** A settable clock. */
function clockAt(ms: number): AdClock & { set(ms: number): void; ms: number } {
  const clock = { ms, now: () => new Date(clock.ms), set: (value: number) => void (clock.ms = value) };
  return clock;
}

afterEach(() => {
  effects.run = false;
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** A migrated database with one slot, advertiser, ACTIVE campaign and TEXT creative targeting `home_rate_summary_bottom`. */
function seeded(targetUrl = 'https://example.com/oferta?x=1') {
  const dataDir = newMigratedDataDir();
  const repo = createAdRepository(openDatabase({ dataDir }), { ids: { newId: () => randomUUID() }, clock: { now: () => new Date(T0) } });
  const slot = repo.createSlot({ key: HOME_SLOT, name: 'Inicio', active: true });
  const advertiser = repo.createAdvertiser({ name: 'Anunciante', active: true });
  const campaign = repo.createCampaign({ advertiserId: advertiser.id, name: 'C', status: 'ACTIVE', startsAt: '2020-01-01T00:00:00.000Z', endsAt: null, weight: 1 });
  repo.addCampaignSlot(campaign.id, slot.id);
  const creative = repo.createCreative({ campaignId: campaign.id, kind: 'TEXT', headline: 'Oferta', body: null, imageUrl: null, targetUrl, active: true });
  return { dataDir, repo, slot, advertiser, campaign, creative };
}

/** `[impressions, clicks]` straight from SQLite (read-only). */
function events(dataDir: string): [number, number] {
  const db = new DatabaseSync(join(dataDir, 'sacacuenta.sqlite'), { readOnly: true });
  try {
    return ['ad_impressions', 'ad_clicks'].map((t) => (db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get() as { n: number }).n) as [number, number];
  } finally {
    db.close();
  }
}

/** The durable single-use rows (`ad_tracking_uses`), read-only. */
function replayRows(dataDir: string): Record<string, unknown>[] {
  const db = new DatabaseSync(join(dataDir, 'sacacuenta.sqlite'), { readOnly: true });
  try {
    return db.prepare('SELECT * FROM ad_tracking_uses ORDER BY expires_at, use_id').all() as Record<string, unknown>[];
  } finally {
    db.close();
  }
}

function eventRows(dataDir: string, table: 'ad_impressions' | 'ad_clicks'): Record<string, unknown>[] {
  const db = new DatabaseSync(join(dataDir, 'sacacuenta.sqlite'), { readOnly: true });
  try {
    return db.prepare(`SELECT * FROM ${table}`).all() as Record<string, unknown>[];
  } finally {
    db.close();
  }
}

const impressionRequest = (body: unknown, headers: Record<string, string> = {}): Request =>
  new Request(`${ORIGIN}/api/ads/impression`, {
    method: 'POST',
    headers: { origin: ORIGIN, 'sec-fetch-site': 'same-origin', 'content-type': 'application/json', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
const clickRequest = (path: string, headers: Record<string, string> = {}): Request => new Request(`${ORIGIN}${path}`, { headers });
const tokenOf = (href: string) => decodeURIComponent(href.slice('/api/ads/click?token='.length));

function setup(targetUrl?: string) {
  const env = seeded(targetUrl);
  const clock = clockAt(T0);
  const state = createTrackingState();
  const log = vi.fn();
  const options: TrackingOptions = { config: { adsEnabled: true }, repository: env.repo, clock, state, secret: SECRET, resolveUser: async () => null, trustProxy: false, log };
  const issue = () => issueTrackingTokens({ creativeId: env.creative.id, slotId: env.slot.id }, { clock, secret: SECRET });
  return { ...env, clock, state, log, options, issue };
}

async function errorOf(response: Response): Promise<{ code: string; message: string; requestId: string; details?: { fields: { path: string; code: string }[] } }> {
  return ((await response.clone().json()) as { error: { code: string; message: string; requestId: string; details?: { fields: { path: string; code: string }[] } } }).error;
}

function decodeClaims(token: string): Record<string, unknown> {
  return JSON.parse(Buffer.from(token.split('.')[0] as string, 'base64url').toString('utf8')) as Record<string, unknown>;
}

/** Signs arbitrary claims exactly as ARC-ID-9 prescribes (independent re-implementation, used to prove the derivation). */
function forge(claims: unknown, purpose: string, secret = SECRET): string {
  const payload = Buffer.from(JSON.stringify(claims), 'utf8').toString('base64url');
  const key = createHmac('sha256', secret).update(`sacacuenta/v1/${purpose}`).digest();
  return `${payload}.${createHmac('sha256', key).update(payload).digest('base64url')}`;
}

/**
 * The forbidden-token scan of "no target URL, user, session, cookie or client data rides in a token". It covers the whole
 * decoded payload (keys and every non-random value) EXCEPT the value of the random id: its format is asserted here
 * (22 base64url characters), and scanning 22 random characters with a case-insensitive pattern produced a nondeterministic
 * false positive (e.g. a nonce containing "iP" matches "ip").
 */
function expectNoForbiddenClaimContent(token: string): void {
  const decoded = Buffer.from(token.split('.')[0] as string, 'base64url').toString();
  const nonce = decodeClaims(token)['nonce'] as string;
  expect(nonce).toMatch(/^[A-Za-z0-9_-]{22}$/);
  const scanned = decoded.replace(`"${nonce}"`, '""'); // blank only the nonce value; keys and all other values stay scanned
  expect(scanned).not.toContain(nonce);
  expect(scanned).toContain('"nonce":""');
  expect(scanned).not.toMatch(/https?:|example\.com|user|session|cookie|ip|agent/i);
}

describe('Tokens (ARC-ID-9): purpose-bound, signed, 10-minute, minimal claims', () => {
  it('issues two independent tokens per rendered ad whose claims are exactly purpose, creative id, slot id, expiry and a random id', () => {
    const { issue, creative, slot, clock } = setup();
    const tokens = issue();
    const click = tokenOf(tokens.clickHref);
    expect(tokens.clickHref).toMatch(/^\/api\/ads\/click\?token=/);
    expect(tokens.impressionToken).toMatch(TOKEN_SHAPE);
    expect(click).toMatch(TOKEN_SHAPE);
    for (const [token, purpose] of [[tokens.impressionToken, IMPRESSION_PURPOSE], [click, CLICK_PURPOSE]] as const) {
      const claims = decodeClaims(token);
      expect(Object.keys(claims).sort()).toEqual(['creativeId', 'expiresAt', 'nonce', 'purpose', 'slotId']);
      expect(claims).toMatchObject({ purpose, creativeId: creative.id, slotId: slot.id, expiresAt: T0 + TTL_MS });
      expect(claims['nonce']).toMatch(/^[A-Za-z0-9_-]{22}$/); // 16 CSPRNG bytes
      expect(verifyTrackingToken(token, purpose, { clock, secret: SECRET })).toEqual(claims);
    }
    expect(decodeClaims(tokens.impressionToken)['nonce']).not.toBe(decodeClaims(click)['nonce']);
    expect(decodeClaims(issue().impressionToken)['nonce']).not.toBe(decodeClaims(tokens.impressionToken)['nonce']);
    // no target URL, user, session, cookie or client data rides in a token
    for (const token of [tokens.impressionToken, click]) expectNoForbiddenClaimContent(token);
  });

  it('the forbidden-token scan is deterministic: a nonce spelling a forbidden word never fails it, any other forbidden content still does', () => {
    const base = { purpose: IMPRESSION_PURPOSE, creativeId: 'c-1', slotId: 's-1', expiresAt: T0 + TTL_MS };
    for (const nonce of ['iPiPiPiPiPiPiPiPiPiPiP', 'IPuserSessionCookieAge', 'ipipipipipipipipipipip']) {
      expect(() => expectNoForbiddenClaimContent(forge({ ...base, nonce }, IMPRESSION_PURPOSE))).not.toThrow();
    }
    const nonce = 'AbCdEfGhIjKlMnOpQrStUv';
    for (const polluted of [{ ...base, userId: 'u' }, { ...base, ip: '1.2.3.4' }, { ...base, creativeId: 'https://example.com/x' }, { ...base, slotId: 'session-1' }, { ...base, purpose: 'cookie' }]) {
      expect(() => expectNoForbiddenClaimContent(forge({ ...polluted, nonce }, IMPRESSION_PURPOSE))).toThrow();
    }
  });

  it('the purposes are "ad-impression" and "ad-click" and the key is HMAC-SHA256(COOKIE_SECRET, "sacacuenta/v1/" + purpose)', () => {
    const { clock } = setup();
    expect([IMPRESSION_PURPOSE, CLICK_PURPOSE]).toEqual(['ad-impression', 'ad-click']);
    const claims = { purpose: CLICK_PURPOSE, creativeId: 'c1', slotId: 's1', expiresAt: T0 + 1000, nonce: 'A'.repeat(22) };
    expect(verifyTrackingToken(forge(claims, CLICK_PURPOSE), CLICK_PURPOSE, { clock, secret: SECRET })).toEqual(claims);
    expect(verifyTrackingToken(forge(claims, IMPRESSION_PURPOSE), CLICK_PURPOSE, { clock, secret: SECRET })).toBeNull(); // wrong purpose key
    expect(verifyTrackingToken(forge(claims, CLICK_PURPOSE, `${SECRET}-rotated`), CLICK_PURPOSE, { clock, secret: SECRET })).toBeNull(); // rotated secret
  });

  it('an impression token never verifies as a click token, and vice versa', () => {
    const { issue, clock } = setup();
    const tokens = issue();
    expect(verifyTrackingToken(tokens.impressionToken, CLICK_PURPOSE, { clock, secret: SECRET })).toBeNull();
    expect(verifyTrackingToken(tokenOf(tokens.clickHref), IMPRESSION_PURPOSE, { clock, secret: SECRET })).toBeNull();
    // even with the claim rewritten and correctly signed for the other purpose's key, the purpose claim must match
    const swapped = forge({ ...decodeClaims(tokens.impressionToken), purpose: IMPRESSION_PURPOSE }, CLICK_PURPOSE);
    expect(verifyTrackingToken(swapped, CLICK_PURPOSE, { clock, secret: SECRET })).toBeNull();
  });

  it('tampered, malformed and non-canonical tokens are rejected', () => {
    const { issue, clock } = setup();
    const token = issue().impressionToken;
    const [payload, signature] = token.split('.') as [string, string];
    const flip = (s: string, i: number) => s.slice(0, i) + (s[i] === 'A' ? 'B' : 'A') + s.slice(i + 1);
    const bad: unknown[] = [
      `${flip(payload, 3)}.${signature}`,
      `${payload}.${flip(signature, 5)}`,
      `${payload}.${signature.slice(0, -1)}`,
      `${payload}.${signature}=`,
      `${payload}.${signature}.x`,
      payload,
      '',
      ' ',
      `${'a'.repeat(1100)}.${signature}`,
      42,
      null,
      undefined,
      { token },
      token.toUpperCase(),
    ];
    for (const value of bad) expect(verifyTrackingToken(value, IMPRESSION_PURPOSE, { clock, secret: SECRET }), String(value).slice(0, 40)).toBeNull();
    const base = decodeClaims(token);
    const signedButInvalid = [
      { ...base, extra: 1 },
      { purpose: base['purpose'], creativeId: base['creativeId'], slotId: base['slotId'], expiresAt: base['expiresAt'] },
      { ...base, creativeId: '' },
      { ...base, slotId: '../x' },
      { ...base, nonce: 'short' },
      { ...base, expiresAt: String(base['expiresAt']) },
      { ...base, expiresAt: 1.5 },
      { ...base, expiresAt: T0 + TTL_MS + 1 }, // longer than the fixed lifetime: never issued by the server
      [base],
    ];
    for (const claims of signedButInvalid) expect(verifyTrackingToken(forge(claims, IMPRESSION_PURPOSE), IMPRESSION_PURPOSE, { clock, secret: SECRET }), JSON.stringify(claims)).toBeNull();
    expect(verifyTrackingToken(forge(base, IMPRESSION_PURPOSE), IMPRESSION_PURPOSE, { clock, secret: SECRET })).not.toBeNull(); // positive control
    // one canonical spelling only: the last signature character's two padding bits changed → same bytes, still rejected
    const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
    const last = signature[signature.length - 1] as string;
    const twin = `${payload}.${signature.slice(0, -1)}${ALPHABET[ALPHABET.indexOf(last) ^ 1]}`;
    expect(Buffer.from(twin.split('.')[1] as string, 'base64url').equals(Buffer.from(signature, 'base64url'))).toBe(true);
    expect(verifyTrackingToken(twin, IMPRESSION_PURPOSE, { clock, secret: SECRET })).toBeNull();
    expect(verifyTrackingToken(token, IMPRESSION_PURPOSE, { clock, secret: SECRET })).not.toBeNull();
  });

  it('expires exactly 600 s after issue: valid at +599.999 s, rejected from +600 s (fixed, not configurable)', () => {
    const { issue, clock } = setup();
    expect(TRACKING_TOKEN_TTL_SECONDS).toBe(600);
    const token = issue().impressionToken;
    clock.set(T0 + TTL_MS - 1);
    expect(verifyTrackingToken(token, IMPRESSION_PURPOSE, { clock, secret: SECRET })).not.toBeNull();
    clock.set(T0 + TTL_MS);
    expect(verifyTrackingToken(token, IMPRESSION_PURPOSE, { clock, secret: SECRET })).toBeNull();
    const source = code('src/server/ads/tracking.ts');
    expect(source).not.toMatch(/process\.env/);
    expect(source.match(/TTL_SECONDS\s*=/g)).toHaveLength(1);
    expect(source).toMatch(/export const TRACKING_TOKEN_TTL_SECONDS = 600;/);
  });

  it('signatures are compared in constant time (timingSafeEqual) before any claim is parsed', () => {
    const source = code('src/server/ads/tracking.ts');
    const verify = source.slice(source.indexOf('export function verifyTrackingToken'), source.indexOf('/* In-memory'));
    expect(verify).toMatch(/timingSafeEqual\(given, expected\)/);
    expect(verify.indexOf('timingSafeEqual')).toBeLessThan(verify.indexOf('JSON.parse'));
    expect(verify).not.toMatch(/signature\s*===|===\s*signature|expected\s*===|===\s*expected/);
    expect(source).not.toMatch(/from ['"](?!node:crypto|\.\.?\/)[^'"]+['"]/); // Node built-in crypto only, no package
  });
});

describe('Impression endpoint: CSRF-checked JSON POST, recorded once', () => {
  it('a valid POST records exactly one impression and answers the ordinary 200 envelope; the row holds only the allowed fields', async () => {
    const t = setup();
    const response = await handleImpressionRequest(impressionRequest({ token: t.issue().impressionToken }), t.options);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ data: { recorded: true } });
    expect(response.headers.get('content-type')).toBe('application/json');
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('x-request-id')).toMatch(REQUEST_ID);
    expect(response.headers.getSetCookie()).toEqual([]);
    expect(events(t.dataDir)).toEqual([1, 0]);
    const rows = eventRows(t.dataDir, 'ad_impressions');
    expect(Object.keys(rows[0] as object).sort()).toEqual(['created_at', 'creative_id', 'id', 'occurred_at', 'slot_id']);
    expect(rows[0]).toMatchObject({ creative_id: t.creative.id, slot_id: t.slot.id, occurred_at: new Date(T0).toISOString() });
  });

  it('a second use of the same token is 429 RATE_LIMITED with an integer Retry-After ≥ 1 and records nothing more', async () => {
    const t = setup();
    const token = t.issue().impressionToken;
    expect((await handleImpressionRequest(impressionRequest({ token }), t.options)).status).toBe(200);
    for (let i = 0; i < 3; i += 1) {
      const again = await handleImpressionRequest(impressionRequest({ token }), t.options);
      expect(again.status).toBe(429);
      expect((await errorOf(again)).code).toBe('RATE_LIMITED');
      expect(again.headers.get('retry-after')).toMatch(/^[1-9]\d*$/);
      expect(await again.text()).not.toContain(token);
    }
    expect(events(t.dataDir)).toEqual([1, 0]);
  });

  it('malformed, forged, expired, wrong-purpose or tampered tokens are 400 VALIDATION_FAILED, record nothing and consume nothing', async () => {
    const t = setup();
    const tokens = t.issue();
    const good = tokens.impressionToken;
    const expired = forge({ ...decodeClaims(good), expiresAt: T0 }, IMPRESSION_PURPOSE);
    const cases = ['nope', `${good}x`, forge(decodeClaims(good), IMPRESSION_PURPOSE, 'another-secret-0123456789abcdefghij'), expired, tokenOf(tokens.clickHref), good.replace(/.$/, (c) => (c === 'A' ? 'B' : 'A'))];
    for (const token of cases) {
      const response = await handleImpressionRequest(impressionRequest({ token }), t.options);
      expect(response.status, token).toBe(400);
      const error = await errorOf(response);
      expect(error.code).toBe('VALIDATION_FAILED');
      expect(error.details?.fields).toEqual([{ path: 'token', code: 'INVALID_FORMAT', message: 'This field has an invalid format.' }]);
      expect(await response.text()).not.toContain(token);
    }
    expect(events(t.dataDir)).toEqual([0, 0]);
    expect(replayRows(t.dataDir)).toEqual([]);
    expect((await handleImpressionRequest(impressionRequest({ token: good }), t.options)).status).toBe(200); // still unused
  });

  it('body contract (ARC-API-3/7/8): unknown field, missing or non-string token, non-object, invalid JSON, oversized body', async () => {
    const t = setup();
    const token = t.issue().impressionToken;
    const expectFields = async (body: unknown, fields: unknown) => {
      const response = await handleImpressionRequest(impressionRequest(body), t.options);
      expect(response.status).toBe(400);
      expect((await errorOf(response)).details?.fields).toEqual(fields);
    };
    await expectFields({ token, url: 'https://evil.example' }, [{ path: 'url', code: 'UNKNOWN_FIELD', message: 'This field is not allowed.' }]);
    await expectFields({}, [{ path: 'token', code: 'REQUIRED', message: 'This field is required.' }]);
    await expectFields({ token: 7 }, [{ path: 'token', code: 'INVALID_TYPE', message: 'This field has the wrong type.' }]);
    await expectFields([token], [{ path: '', code: 'INVALID_TYPE', message: 'This field has the wrong type.' }]);
    const malformed = await handleImpressionRequest(impressionRequest('{"token":'), t.options);
    expect([malformed.status, (await errorOf(malformed)).code]).toEqual([400, 'MALFORMED_JSON']);
    const empty = await handleImpressionRequest(new Request(`${ORIGIN}/api/ads/impression`, { method: 'POST', headers: { origin: ORIGIN } }), t.options);
    expect([empty.status, (await errorOf(empty)).code]).toEqual([400, 'MALFORMED_JSON']);
    const large = await handleImpressionRequest(impressionRequest({ token, pad: 'x'.repeat(70_000) }), t.options);
    expect([large.status, (await errorOf(large)).code]).toEqual([413, 'PAYLOAD_TOO_LARGE']);
    expect(events(t.dataDir)).toEqual([0, 0]);
  });

  it('the ARC-SEC-8 check applies: cross-site, missing headers or a non-JSON body are refused before anything is read or recorded', async () => {
    const t = setup();
    const token = t.issue().impressionToken;
    const resolveUser = vi.fn(async () => null);
    const options = { ...t.options, resolveUser };
    const cases: [Record<string, string>, number, string][] = [
      [{ 'sec-fetch-site': 'cross-site' }, 403, 'FORBIDDEN_ORIGIN'],
      [{ origin: 'https://evil.example', 'sec-fetch-site': '' }, 403, 'FORBIDDEN_ORIGIN'],
      [{ origin: 'null' }, 403, 'FORBIDDEN_ORIGIN'],
      [{ 'content-type': 'text/plain' }, 415, 'UNSUPPORTED_MEDIA_TYPE'],
    ];
    for (const [headers, status, code] of cases) {
      const request = impressionRequest({ token }, headers);
      if (headers['sec-fetch-site'] === '') request.headers.delete('sec-fetch-site');
      const response = await handleImpressionRequest(request, options);
      expect([response.status, (await errorOf(response)).code], JSON.stringify(headers)).toEqual([status, code]);
    }
    const bare = new Request(`${ORIGIN}/api/ads/impression`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token }) });
    expect((await handleImpressionRequest(bare, options)).status).toBe(403);
    expect(resolveUser).not.toHaveBeenCalled();
    expect(events(t.dataDir)).toEqual([0, 0]);
    expect((await handleImpressionRequest(impressionRequest({ token }), options)).status).toBe(200);
  });

  it('a store failure is a sanitized 503/500 and leaves the token unused (a later genuine attempt still counts once)', async () => {
    const t = setup();
    const token = t.issue().impressionToken;
    const broken = { ...t.repo, recordEventOnce: () => { throw new DatabaseError('OPEN_FAILED', 'CANARY /data/secret'); } } as unknown as AdRepository;
    const failed = await handleImpressionRequest(impressionRequest({ token }), { ...t.options, repository: broken });
    expect([failed.status, (await errorOf(failed)).code]).toEqual([503, 'SERVICE_UNAVAILABLE']);
    expect(await failed.text()).not.toMatch(/CANARY|\/data|token/i);
    expect(String(t.log.mock.calls[0]?.[0])).not.toMatch(/CANARY|\/data/);
    expect(String(t.log.mock.calls[0]?.[0])).not.toContain(token);
    const unexpected = await handleImpressionRequest(impressionRequest({ token }), { ...t.options, repository: { ...t.repo, recordEventOnce: () => { throw new Error('boom'); } } as unknown as AdRepository, databaseHealthy: () => true });
    expect(unexpected.status).toBe(500);
    expect(replayRows(t.dataDir)).toEqual([]);
    expect((await handleImpressionRequest(impressionRequest({ token }), t.options)).status).toBe(200);
    expect(events(t.dataDir)).toEqual([1, 0]);
  });
});

describe('Click endpoint (ARC-SEC-8 / ARC-API-2 exceptions): record once, 302 to the stored target', () => {
  it('a valid click records exactly one click and answers 302 to the stored target: no body, X-Request-Id, no-store, no cookie', async () => {
    const t = setup();
    const response = await handleClickRequest(clickRequest(t.issue().clickHref), t.options);
    expect(response.status).toBe(302);
    expect(response.headers.get('location')).toBe('https://example.com/oferta?x=1');
    expect(await response.text()).toBe('');
    expect(response.headers.get('x-request-id')).toMatch(REQUEST_ID);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.getSetCookie()).toEqual([]);
    expect(events(t.dataDir)).toEqual([0, 1]);
    const rows = eventRows(t.dataDir, 'ad_clicks');
    expect(Object.keys(rows[0] as object).sort()).toEqual(['created_at', 'creative_id', 'id', 'occurred_at', 'slot_id']);
    expect(rows[0]).toMatchObject({ creative_id: t.creative.id, slot_id: t.slot.id });
  });

  it('the destination can never be supplied by the caller: query, header, cookie or body values are ignored', async () => {
    const t = setup();
    const { clickHref } = t.issue();
    const request = new Request(`${ORIGIN}${clickHref}&url=https://evil.example&redirect=https://evil.example&location=https://evil.example`, {
      headers: { location: 'https://evil.example', referer: 'https://evil.example', cookie: 'target=https://evil.example', 'x-forwarded-host': 'evil.example' },
    });
    const response = await handleClickRequest(request, t.options);
    expect(response.status).toBe(302);
    expect(response.headers.get('location')).toBe('https://example.com/oferta?x=1');
  });

  it('a second use never redirects and never records again: 429 RATE_LIMITED, Retry-After ≥ 1', async () => {
    const t = setup();
    const { clickHref } = t.issue();
    expect((await handleClickRequest(clickRequest(clickHref), t.options)).status).toBe(302);
    const again = await handleClickRequest(clickRequest(clickHref), t.options);
    expect(again.status).toBe(429);
    expect(again.headers.get('location')).toBeNull();
    expect((await errorOf(again)).code).toBe('RATE_LIMITED');
    expect(again.headers.get('retry-after')).toMatch(/^[1-9]\d*$/);
    expect(events(t.dataDir)).toEqual([0, 1]);
  });

  it('bad, expired, wrong-purpose, tampered, missing or repeated tokens never redirect and record nothing (400)', async () => {
    const t = setup();
    const tokens = t.issue();
    const good = tokenOf(tokens.clickHref);
    const q = (token: string) => `/api/ads/click?token=${encodeURIComponent(token)}`;
    const paths = [
      q('garbage'),
      q(tokens.impressionToken),
      q(forge({ ...decodeClaims(good), expiresAt: T0 }, CLICK_PURPOSE)),
      q(forge({ ...decodeClaims(good), creativeId: 'other-creative' }, CLICK_PURPOSE, 'forger-secret-0123456789abcdefghijklm')),
      q(good.replace(/^./, (c) => (c === 'e' ? 'f' : 'e'))),
      '/api/ads/click',
      '/api/ads/click?url=https://evil.example',
      `${q(good)}&token=${encodeURIComponent(good)}`,
    ];
    for (const path of paths) {
      const response = await handleClickRequest(clickRequest(path), t.options);
      expect(response.status, path).toBe(400);
      expect(response.headers.get('location'), path).toBeNull();
      expect((await errorOf(response)).code).toBe('VALIDATION_FAILED');
    }
    expect(events(t.dataDir)).toEqual([0, 0]);
    expect((await handleClickRequest(clickRequest(tokens.clickHref), t.options)).status).toBe(302); // the genuine token is still unused
  });

  it('an unsafe or missing stored target never redirects, records nothing and leaves the token unused (404)', async () => {
    const t = setup();
    const unsafe = [
      'http://example.com/',
      'javascript:alert(1)',
      'https://user:pw@example.com/',
      'https://@example.com/',
      'https://ex\u0000ample.com/',
      'https://example.com/\u0000x',
      'https://ex\nample.com/',
      'https://example.com/\tx',
      ' https://example.com/',
      'https://example.com/a b',
      'https://münich.example/',
      'https:///path',
      '//evil.example/',
      'https://',
      '',
    ];
    const recordEventOnce = vi.fn();
    for (const targetUrl of unsafe) {
      expect(safeRedirectTarget(targetUrl), JSON.stringify(targetUrl)).toBeNull();
      const repository = { getCreative: () => ({ ...t.creative, targetUrl }), recordEventOnce } as unknown as AdRepository;
      const { clickHref } = t.issue();
      const response = await handleClickRequest(clickRequest(clickHref), { ...t.options, repository });
      expect(response.status, JSON.stringify(targetUrl)).toBe(404);
      expect(response.headers.get('location')).toBeNull();
    }
    const missing = await handleClickRequest(clickRequest(t.issue().clickHref), { ...t.options, repository: { getCreative: () => null, recordEventOnce } as unknown as AdRepository });
    expect(missing.status).toBe(404);
    expect(recordEventOnce).not.toHaveBeenCalled(); // no replay row, no event: the token is never claimed
    expect(replayRows(t.dataDir)).toEqual([]);
    for (const call of t.log.mock.calls) expect(String(call[0])).not.toMatch(/token|https?:/);
  });

  it('accepted stored forms keep working: Unicode in path/query is percent-encoded for the header, the host stays as stored', () => {
    expect(safeRedirectTarget('https://example.com/ruta/ñ?q=é')).toBe('https://example.com/ruta/%C3%B1?q=%C3%A9');
    expect(safeRedirectTarget('https://xn--mnich-kva.example/')).toBe('https://xn--mnich-kva.example/');
    expect(safeRedirectTarget('HTTPS://Example.com:8443/a%00b#f')).toBe('https://example.com:8443/a%00b#f');
  });

  it('issuance-time validity (project rulings): deactivating the creative, pausing the campaign, deactivating the advertiser or slot, or ending the window stops NEW tokens only', async () => {
    const t = setup();
    const candidates = () => t.repo.listSlotCandidates(HOME_SLOT);
    const view = () => loadAdSlot(HOME_SLOT, { config: { adsEnabled: true }, candidates, clock: t.clock, random: { next: () => 0 } });
    const issued = [view().creative, view().creative, view().creative, view().creative, view().creative];
    for (const c of issued) expect(c).not.toBeNull();
    t.repo.setCreativeActive(t.creative.id, false);
    expect(view()).toEqual({ enabled: true, creative: null }); // no new selection, so no new token, immediately
    t.repo.setCampaignStatus(t.campaign.id, 'PAUSED');
    t.repo.setAdvertiserActive(t.advertiser.id, false);
    t.repo.setSlotActive(t.slot.id, false);
    const options = { ...t.options, secret: undefined }; // the service signed with the process COOKIE_SECRET
    t.clock.set(T0 + TTL_MS - 1);
    expect((await handleClickRequest(clickRequest(issued[0]!.href), options)).status).toBe(302);
    expect((await handleImpressionRequest(impressionRequest({ token: issued[1]!.impressionToken }), options)).status).toBe(200);
    expect(events(t.dataDir)).toEqual([1, 1]);
    // still single use and still bounded by the fixed 10-minute expiry
    expect((await handleClickRequest(clickRequest(issued[0]!.href), options)).status).toBe(429);
    t.clock.set(T0 + TTL_MS);
    expect((await handleClickRequest(clickRequest(issued[2]!.href), options)).status).toBe(400);
    expect((await handleImpressionRequest(impressionRequest({ token: issued[3]!.impressionToken }), options)).status).toBe(400);
    expect(events(t.dataDir)).toEqual([1, 1]);
  });
});

describe('Limits (ARC-SEC-10): per existing user 60 / minute; no session → no identity, no user bucket', () => {
  it('with an existing session: 60 successful ad requests per minute (both endpoints), then 429 with Retry-After; nothing consumed; refills', async () => {
    const t = setup();
    const options = { ...t.options, resolveUser: async () => 'user-1' };
    expect(USER_LIMIT_PER_MINUTE).toBe(60);
    for (let i = 0; i < 60; i += 1) {
      const tokens = t.issue();
      const response = i % 2 === 0 ? await handleImpressionRequest(impressionRequest({ token: tokens.impressionToken }), options) : await handleClickRequest(clickRequest(tokens.clickHref), options);
      expect(response.status, String(i)).toBe(i % 2 === 0 ? 200 : 302);
    }
    const next = t.issue();
    const limited = await handleClickRequest(clickRequest(next.clickHref), options);
    expect(limited.status).toBe(429);
    expect(limited.headers.get('retry-after')).toBe('1');
    expect(limited.headers.get('location')).toBeNull();
    const limitedImpression = await handleImpressionRequest(impressionRequest({ token: next.impressionToken }), options);
    expect(limitedImpression.status).toBe(429);
    expect(events(t.dataDir)).toEqual([30, 30]);
    expect(replayRows(t.dataDir)).toHaveLength(60); // the rate-limited token was not claimed (no replay row)
    expect((await handleClickRequest(clickRequest(t.issue().clickHref), { ...options, resolveUser: async () => 'user-2' })).status).toBe(302); // other user
    t.clock.set(T0 + 1000);
    expect((await handleClickRequest(clickRequest(next.clickHref), options)).status).toBe(302); // the limited token was not consumed
    expect(events(t.dataDir)).toEqual([30, 32]);
    expect(replayRows(t.dataDir)).toHaveLength(62);
  }, 60_000); // 62 durable event commits (`synchronous = FULL`): a local 60 s limit for this test only, as in session-api

  it('without a session: no bucket at all (70 fresh tokens pass); client IP, User-Agent and tokens are never used as identity', async () => {
    const t = setup();
    for (let i = 0; i < 70; i += 1) {
      const response = await handleClickRequest(clickRequest(t.issue().clickHref, { 'x-forwarded-for': '203.0.113.7', 'user-agent': 'same-agent' }), { ...t.options, trustProxy: true });
      expect(response.status).toBe(302);
    }
    expect(t.state.buckets.size).toBe(0);
    expect(events(t.dataDir)).toEqual([0, 70]);
    expect(code('src/server/ads/tracking.ts')).not.toMatch(/x-forwarded-for|user-agent|remoteAddress|clientIp|fingerprint/i);
  }, 60_000); // 70 durable event commits: a local 60 s limit for this test only

  it('the real read-only lookup: an existing session keys the bucket by its user id; no cookie or an unknown cookie creates nothing and sets no cookie', async () => {
    const t = setup();
    const sessions = createIdentityRepository(openDatabase({ dataDir: t.dataDir })); // the same (one managed) database
    const created = await createRenewableIdentityService({ repository: sessions, clock: { now: () => new Date(T0) } }).createAnonymousUser();
    const resolveUser = (request: Request) => findExistingSessionUser(request, { sessions, trustProxy: false, now: () => new Date(T0) });
    const options = { ...t.options, resolveUser };
    const withSession = await handleClickRequest(clickRequest(t.issue().clickHref, { cookie: `sc_session=${created.token}` }), options);
    expect(withSession.status).toBe(302);
    expect([...t.state.buckets.keys()]).toEqual([created.userId]);
    for (const headers of [{}, { cookie: `sc_session=${'Z'.repeat(43)}` }] as Record<string, string>[]) {
      const response = await handleImpressionRequest(impressionRequest({ token: t.issue().impressionToken }, headers), options);
      expect(response.status).toBe(200);
      expect(response.headers.getSetCookie()).toEqual([]);
    }
    expect(withSession.headers.getSetCookie()).toEqual([]);
    expect(count(join(t.dataDir, 'sacacuenta.sqlite'), 'users')).toBe(1);
    expect(count(join(t.dataDir, 'sacacuenta.sqlite'), 'sessions')).toBe(1);
    expect([...t.state.buckets.keys()]).toEqual([created.userId]);
  });

  it('The per-user buckets are the only in-memory state (bounded to 10 000 keys); single use is never kept in memory', () => {
    const t = setup();
    expect(MAX_TRACKED_KEYS).toBe(10_000);
    expect(Object.keys(t.state)).toEqual(['buckets']);
    expect(code('src/server/ads/tracking.ts')).not.toMatch(/markUsed|\.used\b|used:\s*new Map/);
  });
});

describe('Methods and ads OFF (ARC-ADS-2, ARC-API-6; HEAD/OPTIONS never mutate)', () => {
  it('OFF: every method of both endpoints is 404 before any token, session or database work; nothing is consumed or recorded', async () => {
    const t = setup();
    const tokens = t.issue();
    const resolveUser = vi.fn(async () => 'user-1');
    const repository = { getCreative: vi.fn(), recordEventOnce: vi.fn() } as unknown as AdRepository;
    const off = { ...t.options, config: { adsEnabled: false }, resolveUser, repository };
    for (const response of [
      await handleImpressionRequest(impressionRequest({ token: tokens.impressionToken }), off),
      await handleClickRequest(clickRequest(tokens.clickHref), off),
      trackingMethodNotAllowed('POST', off),
      trackingMethodNotAllowed('GET', off),
    ]) {
      expect(response.status).toBe(404);
      expect((await errorOf(response)).code).toBe('NOT_FOUND');
      expect(response.headers.get('location')).toBeNull();
    }
    expect(resolveUser).not.toHaveBeenCalled();
    for (const fn of Object.values(repository)) expect(fn).not.toHaveBeenCalled();
    expect(replayRows(t.dataDir)).toEqual([]);
    expect(events(t.dataDir)).toEqual([0, 0]);
  });

  it('ON: unsupported methods are 405 with the endpoint Allow value (GET for click, POST for impression)', async () => {
    for (const [allow, other] of [['GET', 'POST'], ['POST', 'GET']] as const) {
      const response = trackingMethodNotAllowed(allow, { config: { adsEnabled: true } });
      expect(response.status).toBe(405);
      expect(response.headers.get('allow')).toBe(allow);
      expect((await errorOf(response)).code).toBe('METHOD_NOT_ALLOWED');
      expect(response.headers.get('allow')).not.toBe(other);
    }
  });

  it('the routes export exactly the seven methods; every non-primary handler (HEAD and OPTIONS included) takes no request, so it cannot read a token', () => {
    const methods = ['DELETE', 'GET', 'HEAD', 'OPTIONS', 'PATCH', 'POST', 'PUT'];
    for (const [route, primary] of [[clickRoute, 'GET'], [impressionRoute, 'POST']] as const) {
      const handlers = route as unknown as Record<string, unknown>;
      expect(methods.filter((m) => typeof handlers[m] === 'function')).toEqual(methods);
      for (const m of methods) expect((handlers[m] as (...args: unknown[]) => unknown).length, `${primary} route ${m}`).toBe(m === primary ? 1 : 0);
      expect(route.dynamic).toBe('force-dynamic');
      expect(route.runtime).toBe('nodejs');
    }
    for (const file of ['src/app/api/ads/click/route.ts', 'src/app/api/ads/impression/route.ts']) {
      expect(code(file)).not.toMatch(/server\/config|process\.env|cookies\s*\(|next\/headers/);
    }
  });

  it('the real routes in this process (no startup capture: fail-closed OFF) answer 404 to every method, even with a genuine token', async () => {
    const t = setup();
    vi.stubEnv('DATA_DIR', t.dataDir);
    const tokens = issueTrackingTokens({ creativeId: t.creative.id, slotId: t.slot.id });
    const click = clickRequest(tokens.clickHref);
    const responses = [
      await clickRoute.GET(click),
      clickRoute.HEAD(),
      clickRoute.OPTIONS(),
      clickRoute.POST(),
      await impressionRoute.POST(impressionRequest({ token: tokens.impressionToken })),
      impressionRoute.GET(),
      impressionRoute.HEAD(),
      impressionRoute.OPTIONS(),
    ];
    for (const response of responses) expect(response.status).toBe(404);
    expect(events(t.dataDir)).toEqual([0, 0]);
  });
});

describe('Rendering: the trigger lives only inside a rendered slot and POSTs once after mount', () => {
  const creative = { headline: 'H', body: null, imageUrl: null, href: '/api/ads/click?token=t' };

  it('AdSlot renders its child only when it renders itself; the trigger adds no markup; "Publicidad" and sponsored noopener stay', () => {
    const child = createElement('i', { id: 'child' });
    const on = renderToStaticMarkup(createElement(AdSlot, { slot: HOME_SLOT, enabled: true, label: 'Publicidad', creative }, child));
    expect(on).toBe(
      `<aside class="ad-slot" data-ad-slot="${HOME_SLOT}" aria-label="Publicidad"><p class="ad-slot__label">Publicidad</p>` +
        '<a class="ad-slot__link" href="/api/ads/click?token=t" rel="sponsored noopener"><span class="ad-slot__headline">H</span></a><i id="child"></i></aside>',
    );
    for (const props of [{ enabled: false, creative }, { enabled: true, creative: null }]) {
      expect(renderToStaticMarkup(createElement(AdSlot, { slot: HOME_SLOT, label: 'Publicidad', ...props }, child))).toBe('');
    }
    const withTrigger = renderToStaticMarkup(createElement(AdSlot, { slot: HOME_SLOT, enabled: true, label: 'Publicidad', creative }, createElement(AdImpression, { token: 'tok' })));
    expect(withTrigger).toBe(on.replace('<i id="child"></i>', ''));
  });

  it('after mount the trigger sends exactly one same-origin JSON POST per token, never on server render, and swallows a failure (no retry)', async () => {
    const fetchMock = vi.fn(async () => { throw new Error('offline'); });
    vi.stubGlobal('fetch', fetchMock);
    expect(renderToStaticMarkup(createElement(AdImpression, { token: 'server-only' }))).toBe('');
    expect(fetchMock).not.toHaveBeenCalled(); // server rendering alone never counts
    effects.run = true;
    expect(AdImpression({ token: 'tok-1' })).toBeNull();
    expect(AdImpression({ token: 'tok-1' })).toBeNull(); // development double effect / remount: still one POST
    expect(AdImpression({ token: 'tok-2' })).toBeNull();
    await Promise.resolve();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[0]).toEqual([
      '/api/ads/impression',
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"token":"tok-1"}', credentials: 'same-origin', cache: 'no-store' },
    ]);
    const source = code('src/app/AdImpression.tsx');
    expect(source.trimStart().startsWith("'use client';")).toBe(true);
    expect(source.match(/fetch\(/g)).toHaveLength(1);
    expect(source).not.toMatch(/sendBeacon|new Image|<img|method: 'GET'|localStorage|sessionStorage|document\.cookie|setTimeout|setInterval|retry|https?:\/\/|AdSlot|ui\/ads|data-ad-/);
  });

  it('the page passes the selected creative\'s impression token as the one slot child; no second slot or placement', () => {
    const page = code('src/app/rates/page.tsx');
    expect(page).toMatch(/<AdSlot slot=\{HOME_AD_SLOT\} enabled=\{ad\.enabled\} label=\{dictionary\.ads\.label\} creative=\{ad\.creative\}>\s*\{ad\.creative === null \? null : <AdImpression token=\{ad\.creative\.impressionToken\} \/>\}\s*<\/AdSlot>/);
    expect(page.match(/<AdImpression\b/g)).toHaveLength(1);
    expect(page.match(/<AdSlot\b/g)).toHaveLength(1);
  });
});

/** `use_id`, re-derived independently: lowercase hex HMAC-SHA256(HMAC-SHA256(secret, "sacacuenta/v1/" + purpose + "-use"), nonce). */
function expectedUseId(token: string, purpose: string, secret = SECRET): string {
  const key = createHmac('sha256', secret).update(`sacacuenta/v1/${purpose}-use`).digest();
  return createHmac('sha256', key).update(String(decodeClaims(token)['nonce'])).digest('hex');
}

const R1_SCENARIO = process.env['P07T04R1_SCENARIO'];
const R1_FRESH = 'P07T04R1 fresh-process click scenario';

/** One real click in a NEW OS process (real startup hook, real route, same DATA_DIR); resolves with that process's outcome. */
function clickInFreshProcess(dataDir: string, href: string, startAt = 0): Promise<{ status: number; location: string | null; pid: number }> {
  const out = join(dataDir, `r1-${randomUUID()}.json`);
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    P07T04R1_SCENARIO: 'click', P07T04R1_HREF: href, P07T04R1_OUT: out, P07T04R1_START_AT: String(startAt),
    ADS_ENABLED: 'true', COOKIE_SECRET: SECRET, NEXT_RUNTIME: 'nodejs', DATA_DIR: dataDir, RATE_PROVIDER: 'mock', NO_COLOR: '1', FORCE_COLOR: '0',
  };
  for (const key of Object.keys(env)) if (/^(VITEST|__VITEST|TINYPOOL)/.test(key)) delete env[key];
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [join(root, 'node_modules/vitest/vitest.mjs'), 'run', 'tests/ads/tracking.test.ts', '-t', R1_FRESH], { cwd: root, env });
    let output = '';
    child.stdout.on('data', (chunk: Buffer) => (output += chunk.toString()));
    child.stderr.on('data', (chunk: Buffer) => (output += chunk.toString()));
    child.on('error', reject);
    child.on('close', (code) => {
      if (code !== 0 || !/Tests\s+1 passed/.test(output) || !existsSync(out)) reject(new Error(`child failed (${code}): ${output}`));
      else resolve(JSON.parse(readFileSync(out, 'utf8')) as { status: number; location: string | null; pid: number });
    });
  });
}

describe.skipIf(SCENARIO !== undefined || R1_SCENARIO !== undefined)('durable single use', () => {
  it('B-001: after more than 10 000 later successful uses the first consumed click token is still refused before expiry — 429, no second event, no redirect', async () => {
    const t = setup();
    const first = t.issue();
    expect((await handleClickRequest(clickRequest(first.clickHref), t.options)).status).toBe(302);
    const later = MAX_TRACKED_KEYS + 1; // more than the former 10 000-entry in-memory map ever held
    for (let i = 0; i < later; i += 1) {
      const response = await handleImpressionRequest(impressionRequest({ token: t.issue().impressionToken }), t.options);
      if (response.status !== 200) throw new Error(`later use ${i} → ${response.status}`);
    }
    expect(events(t.dataDir)).toEqual([later, 1]);
    t.clock.set(T0 + TTL_MS - 1); // still inside the first token's original lifetime
    for (const options of [t.options, { ...t.options, state: createTrackingState() }]) { // also with every in-memory structure new
      const replay = await handleClickRequest(clickRequest(first.clickHref), options);
      expect(replay.status).toBe(429);
      expect(replay.headers.get('location')).toBeNull();
      expect((await errorOf(replay)).code).toBe('RATE_LIMITED');
      expect(replay.headers.get('retry-after')).toMatch(/^[1-9]\d*$/);
    }
    expect(events(t.dataDir)).toEqual([later, 1]);
    expect(replayRows(t.dataDir)).toHaveLength(later + 1);
  }, 900_000);

  it('B-002: a click used in one OS process is refused in a NEW process on the same database (true restart) — 429, no redirect, one event', async () => {
    const t = setup();
    const { clickHref } = issueTrackingTokens({ creativeId: t.creative.id, slotId: t.slot.id }, { secret: SECRET }); // real clock: the children validate it
    closeDatabase();
    const first = await clickInFreshProcess(t.dataDir, clickHref);
    expect([first.status, first.location]).toEqual([302, 'https://example.com/oferta?x=1']);
    const replay = await clickInFreshProcess(t.dataDir, clickHref);
    expect(replay.pid).not.toBe(first.pid);
    expect([replay.status, replay.location]).toEqual([429, null]);
    expect(events(t.dataDir)).toEqual([0, 1]);
    expect(replayRows(t.dataDir)).toHaveLength(1);
  }, 180_000);

  it('cross-process: two independent OS processes on one database race the same click token — exactly one 302, the other 429, one event', async () => {
    const t = setup();
    const { clickHref } = issueTrackingTokens({ creativeId: t.creative.id, slotId: t.slot.id }, { secret: SECRET });
    closeDatabase();
    const startAt = Date.now() + 6_000; // both processes start up first, then fire together
    const results = await Promise.all([clickInFreshProcess(t.dataDir, clickHref, startAt), clickInFreshProcess(t.dataDir, clickHref, startAt)]);
    expect(results[0]!.pid).not.toBe(results[1]!.pid);
    expect(results.map((r) => r.status).sort()).toEqual([302, 429]);
    expect(results.filter((r) => r.location !== null).map((r) => r.location)).toEqual(['https://example.com/oferta?x=1']);
    expect(events(t.dataDir)).toEqual([0, 1]);
    expect(replayRows(t.dataDir)).toHaveLength(1);
  }, 180_000);

  it('same process: simultaneous same-token requests — one 200 / one 302 at most, the rest 429, exactly one event each', async () => {
    const t = setup();
    const tokens = t.issue();
    const impressions = await Promise.all([1, 2, 3].map(() => handleImpressionRequest(impressionRequest({ token: tokens.impressionToken }), t.options)));
    const clicks = await Promise.all([1, 2, 3].map(() => handleClickRequest(clickRequest(tokens.clickHref), t.options)));
    expect(impressions.map((r) => r.status).sort()).toEqual([200, 429, 429]);
    expect(clicks.map((r) => r.status).sort()).toEqual([302, 429, 429]);
    expect(clicks.filter((r) => r.headers.get('location') !== null)).toHaveLength(1);
    expect(events(t.dataDir)).toEqual([1, 1]);
    expect(replayRows(t.dataDir)).toHaveLength(2);
  });

  it('atomic failure: a forced event-insert failure after the replay insert rolls BOTH back; the token stays usable and later counts exactly once', async () => {
    const t = setup();
    const file = join(t.dataDir, 'sacacuenta.sqlite');
    const tokens = t.issue();
    const cases = [
      ['ad_impressions', () => handleImpressionRequest(impressionRequest({ token: tokens.impressionToken }), { ...t.options, databaseHealthy: () => true }), 200],
      ['ad_clicks', () => handleClickRequest(clickRequest(tokens.clickHref), { ...t.options, databaseHealthy: () => true }), 302],
    ] as const;
    for (const [table, run, success] of cases) {
      const raw = new DatabaseSync(file);
      raw.exec(`CREATE TRIGGER r1_forced_failure BEFORE INSERT ON ${table} BEGIN SELECT RAISE(ABORT, 'forced event failure'); END;`);
      raw.close();
      const before = events(t.dataDir);
      const rowsBefore = replayRows(t.dataDir).length;
      const failed = await run();
      expect([failed.status, (await errorOf(failed)).code], table).toEqual([500, 'INTERNAL_ERROR']);
      expect(failed.headers.get('location')).toBeNull();
      expect(replayRows(t.dataDir)).toHaveLength(rowsBefore); // no orphan replay row
      expect(events(t.dataDir)).toEqual(before); // no event
      const repair = new DatabaseSync(file);
      repair.exec('DROP TRIGGER r1_forced_failure;');
      repair.close();
      expect((await run()).status, table).toBe(success); // not burned: the retry is the one use
      expect((await run()).status, table).toBe(429);
    }
    expect(events(t.dataDir)).toEqual([1, 1]);
    expect(replayRows(t.dataDir)).toHaveLength(2);
    const logs = t.log.mock.calls.map((call) => String(call[0])).join('\n');
    for (const secretish of [expectedUseId(tokens.impressionToken, IMPRESSION_PURPOSE), expectedUseId(tokenOf(tokens.clickHref), CLICK_PURPOSE), tokens.impressionToken]) expect(logs).not.toContain(secretish);
  });

  it('retention: the replay row stays while the token validates and until expires_at + 600 s; only then is it purged, and the token is already expired', async () => {
    const t = setup();
    const a = t.issue().impressionToken; // expires at T0 + 600 s
    const idA = expectedUseId(a, IMPRESSION_PURPOSE);
    const has = () => replayRows(t.dataDir).some((row) => row['use_id'] === idA);
    const useFresh = async () => expect((await handleImpressionRequest(impressionRequest({ token: t.issue().impressionToken }), t.options)).status).toBe(200);
    expect((await handleImpressionRequest(impressionRequest({ token: a }), t.options)).status).toBe(200);
    t.clock.set(T0 + TTL_MS - 1); // a still validates
    await useFresh(); // a claim transaction (purge opportunity)
    expect(has()).toBe(true);
    expect((await handleImpressionRequest(impressionRequest({ token: a }), t.options)).status).toBe(429);
    t.clock.set(T0 + 2 * TTL_MS - 1); // one millisecond before the safe purge threshold
    await useFresh();
    expect(has()).toBe(true);
    t.clock.set(T0 + 2 * TTL_MS); // expires_at <= now − 600 s
    await useFresh();
    expect(has()).toBe(false);
    const late = await handleImpressionRequest(impressionRequest({ token: a }), t.options);
    expect([late.status, (await errorOf(late)).code]).toEqual([400, 'VALIDATION_FAILED']); // expired, never re-accepted
    expect(events(t.dataDir)[0]).toBe(4);
  });

  it('privacy: the replay row is exactly purpose, use_id (64 lowercase hex, keyed digest) and expires_at; no token, nonce or signature is persisted', async () => {
    const t = setup();
    const tokens = t.issue();
    const click = tokenOf(tokens.clickHref);
    expect((await handleClickRequest(clickRequest(tokens.clickHref), t.options)).status).toBe(302);
    expect((await handleImpressionRequest(impressionRequest({ token: tokens.impressionToken }), t.options)).status).toBe(200);
    const rows = replayRows(t.dataDir);
    expect(rows.map((row) => Object.keys(row).sort())).toEqual([['expires_at', 'purpose', 'use_id'], ['expires_at', 'purpose', 'use_id']]);
    expect(rows.map((row) => row['purpose']).sort()).toEqual(['ad-click', 'ad-impression']);
    for (const row of rows) {
      expect(row['use_id']).toMatch(/^[0-9a-f]{64}$/);
      expect(row['expires_at']).toBe(new Date(T0 + TTL_MS).toISOString());
    }
    expect(rows.find((row) => row['purpose'] === 'ad-click')?.['use_id']).toBe(expectedUseId(click, CLICK_PURPOSE));
    expect(rows.find((row) => row['purpose'] === 'ad-impression')?.['use_id']).toBe(expectedUseId(tokens.impressionToken, IMPRESSION_PURPOSE));
    closeDatabase(); // fold the WAL into the file, then scan every byte on disk
    const bytes = ['sacacuenta.sqlite', 'sacacuenta.sqlite-wal'].map((name) => join(t.dataDir, name)).filter(existsSync).map((f) => readFileSync(f));
    for (const token of [click, tokens.impressionToken]) {
      const [payload, signature] = token.split('.') as [string, string];
      for (const needle of [token, payload, signature, String(decodeClaims(token)['nonce'])]) {
        for (const b of bytes) expect(b.includes(Buffer.from(needle)), needle.slice(0, 12)).toBe(false);
      }
    }
    const source = code('src/server/ads/tracking.ts');
    for (const line of source.split('\n').filter((l) => /log\)|defaultLog|\.log\(/.test(l))) expect(line).not.toMatch(/useId|trackingUseId|nonce/);
  });
});

if (R1_SCENARIO !== undefined) describe(R1_FRESH, () => {
  it('runs one real click through the real startup hook and the real route, then writes the outcome', async () => {
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const { register } = await import('../../src/instrumentation');
    await register();
    const startAt = Number(process.env['P07T04R1_START_AT'] ?? '0');
    while (Date.now() < startAt) await new Promise((resolve) => setTimeout(resolve, 2));
    const response = await clickRoute.GET(new Request(`${ORIGIN}${process.env['P07T04R1_HREF']!}`));
    writeFileSync(process.env['P07T04R1_OUT']!, JSON.stringify({ status: response.status, location: response.headers.get('location'), pid: process.pid }));
  }, 60_000);
});

describe.skipIf(SCENARIO !== undefined)('The real routes after the real startup hook with ADS_ENABLED=true (fresh process)', () => {
  it('startup ADS_ENABLED true: issued tokens, real click/impression routes, HEAD/OPTIONS non-mutation, single use', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'sacacuenta-ads-tracking-'));
    try {
      const env: NodeJS.ProcessEnv = { ...process.env, P07T04_SCENARIO: 'true', ADS_ENABLED: 'true', NEXT_RUNTIME: 'nodejs', DATA_DIR: dataDir, RATE_PROVIDER: 'mock', NO_COLOR: '1', FORCE_COLOR: '0' };
      for (const key of Object.keys(env)) if (/^(VITEST|__VITEST|TINYPOOL)/.test(key)) delete env[key];
      const run = spawnSync(process.execPath, [join(root, 'node_modules/vitest/vitest.mjs'), 'run', 'tests/ads/tracking.test.ts', '-t', FRESH], { cwd: root, env, encoding: 'utf8', timeout: 120_000 });
      const output = `${run.stdout}${run.stderr}`;
      expect(run.status, output).toBe(0);
      expect(output, output).toMatch(/Tests\s+2 passed/);
      expect(output, output).not.toMatch(/\d+ failed/);
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  }, 150_000);
});

if (SCENARIO !== undefined) describe(FRESH, () => {
  const dataDir = process.env['DATA_DIR']!;

  it('ON: the default wiring issues tokens for the selected creative; HEAD/OPTIONS consume nothing; GET redirects once; POST counts once', async () => {
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const { register } = await import('../../src/instrumentation');
    await register();
    const repo = createAdRepository(openDatabase({ dataDir }), { ids: { newId: () => randomUUID() }, clock: { now: () => new Date() } });
    const slot = repo.createSlot({ key: HOME_SLOT, name: 'Inicio', active: true });
    const advertiser = repo.createAdvertiser({ name: 'A', active: true });
    const campaign = repo.createCampaign({ advertiserId: advertiser.id, name: 'C', status: 'ACTIVE', startsAt: '2020-01-01T00:00:00.000Z', endsAt: null, weight: 1 });
    repo.addCampaignSlot(campaign.id, slot.id);
    repo.createCreative({ campaignId: campaign.id, kind: 'TEXT', headline: 'Real', body: null, imageUrl: null, targetUrl: 'https://example.com/real', active: true });
    closeDatabase();

    const markup = renderToStaticMarkup(await RatesPage());
    const href = /<a class="ad-slot__link" href="([^"]+)"/.exec(markup)?.[1]?.replace(/&amp;/g, '&');
    expect(href).toMatch(/^\/api\/ads\/click\?token=/);
    expect(markup).not.toContain('https://example.com/real');
    const view = loadAdSlot(HOME_SLOT);
    expect(view.creative).not.toBeNull();

    // HEAD / OPTIONS (also as Next would call them, with the request) never consume, record or redirect
    const click = () => new Request(`${ORIGIN}${href}`);
    for (const handler of [clickRoute.HEAD, clickRoute.OPTIONS, clickRoute.POST] as ((request?: Request) => Response)[]) {
      const response = handler(click());
      expect(response.status).toBe(405);
      expect(response.headers.get('allow')).toBe('GET');
      expect(response.headers.get('location')).toBeNull();
    }
    expect(events(dataDir)).toEqual([0, 0]);
    const first = await clickRoute.GET(click());
    expect([first.status, first.headers.get('location')]).toEqual([302, 'https://example.com/real']);
    expect((await clickRoute.GET(click())).status).toBe(429);
    expect(events(dataDir)).toEqual([0, 1]);

    const impression = () => impressionRequest({ token: view.creative!.impressionToken });
    for (const handler of [impressionRoute.GET, impressionRoute.HEAD, impressionRoute.OPTIONS] as ((request?: Request) => Response)[]) {
      const response = handler(impression());
      expect(response.status).toBe(405);
      expect(response.headers.get('allow')).toBe('POST');
    }
    expect(events(dataDir)).toEqual([0, 1]);
    expect((await impressionRoute.POST(impression())).status).toBe(200);
    expect((await impressionRoute.POST(impression())).status).toBe(429);
    expect(events(dataDir)).toEqual([1, 1]);
  });

  it('ON: an impression token is refused by the click route and a click token by the impression route', async () => {
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const view = loadAdSlot(HOME_SLOT);
    const clickToken = decodeURIComponent(view.creative!.href.split('token=')[1]!);
    expect((await clickRoute.GET(new Request(`${ORIGIN}/api/ads/click?token=${encodeURIComponent(view.creative!.impressionToken)}`))).status).toBe(400);
    expect((await impressionRoute.POST(impressionRequest({ token: clickToken }))).status).toBe(400);
    expect(events(dataDir)).toEqual([1, 1]);
  });
});
