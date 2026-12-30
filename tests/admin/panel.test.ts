/** Author: Roberto Martin — www.getconnection.us */
import { randomBytes, randomUUID, scryptSync } from 'node:crypto';
import { chmodSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { activityText } from '../../src/app/admin/activity';
import { LoginForm } from '../../src/app/admin/login/LoginForm';
import { bars, chartLabel } from '../../src/app/admin/metrics/logic';
import { facts, warnings } from '../../src/app/admin/overview';
import { manualOf, rateRequest, removalText, type StatusView } from '../../src/app/admin/rates/logic';
import { backupText, bytes, systemWarnings } from '../../src/app/admin/system/logic';
import { havanaInstant, havanaLocal } from '../../src/i18n/havana-date';
import { adminCredentialsOf, createAdminEpoch, createAdminLoginState, findAdminSession, handleAdminLogin, settleAdminSessions, type AdminAuthOptions } from '../../src/server/admin/auth';
import { handleAdminManualRateCreate, handleAdminRatesStatus } from '../../src/server/admin/rates-service';
import { handleCloseOtherSessions, handleOverview, handleSecurity, handleSystem, type Overview } from '../../src/server/admin/panel-service';
import { requireAdsAdmin } from '../../src/server/admin/guard';
import { matchTotp, totpCode, totpStep } from '../../src/server/admin/totp';
import { readAdminCredentials } from '../../src/server/config';
import { formatScryptPhc, validateAdminEnv } from '../../src/server/config/admin';
import { parseTotpSecret } from '../../src/server/config/second-step';
import { closeDatabase, openDatabase } from '../../src/server/db';
import { migrationExecutor } from '../../src/server/db/connection';
import { BACKUP_STATUS_FILE, parseBackupStatus } from '../../src/server/ops/backup-status';
import { installMigratedTemplate, newMigratedDataDir } from '../identity/support';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

/** The Owner's panel (milestone 4): second step, closing of sessions, the three screens that report, and what they must never say. */

const USERNAME = 'owner';
const PASSWORD = `test-only-${randomBytes(12).toString('hex')}`;
const SALT = randomBytes(16);
const HASH = formatScryptPhc({ log2N: 17, r: 8, p: 1, salt: SALT, hash: scryptSync(PASSWORD, SALT, 32, { N: 2 ** 17, r: 8, p: 1, maxmem: 2 ** 28 + 2 ** 20 }) });
/** The secret of the examples of RFC 6238: `12345678901234567890`. */
// The published test value of RFC 6238, nobody's.
const RFC_6238 = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
const secret = parseTotpSecret(RFC_6238) as Buffer;
const URL_HTTP = 'http://localhost:3000/api/admin/session';
const ORIGIN = { origin: 'http://localhost:3000', host: 'localhost:3000', 'content-type': 'application/json' };
const NOW = Date.now();

installMigratedTemplate();
let dir: string;
beforeEach(() => {
  closeDatabase();
  dir = newMigratedDataDir();
  vi.stubEnv('ADMIN_USERNAME', USERNAME);
  vi.stubEnv('ADMIN_PASSWORD_HASH', HASH);
  vi.stubEnv('ADMIN_ACCESS', 'private');
  vi.stubEnv('DATA_DIR', dir);
  vi.stubEnv('TRUST_PROXY', 'false');
});
afterEach(() => {
  vi.unstubAllEnvs();
  closeDatabase();
});

const sql = () => migrationExecutor(openDatabase({ dataDir: dir }));
const actions = (): unknown[] => sql().all('SELECT action FROM admin_audit ORDER BY rowid').map((row) => row['action']);
const live = (): number => Number(sql().all('SELECT COUNT(*) AS n FROM admin_sessions WHERE revoked_at IS NULL')[0]?.['n']);

/** One process: its own memory of attempts and of whose sessions are valid. */
const newProcess = (now = NOW): AdminAuthOptions & { now: () => number } => ({ epoch: createAdminEpoch(), state: createAdminLoginState(), now: () => now, log: () => undefined });
const login = (options: AdminAuthOptions, body: Record<string, unknown> = {}): Promise<Response> =>
  handleAdminLogin(new Request(URL_HTTP, { method: 'POST', headers: ORIGIN, body: JSON.stringify({ username: USERNAME, password: PASSWORD, ...body }) }), options);
const cookieOf = (response: Response): string => (response.headers.getSetCookie()[0] as string).split(';')[0] as string;
const get = (cookie: string, path = '/api/admin/security'): Request => new Request(`http://localhost:3000${path}`, { headers: { ...ORIGIN, cookie } });
const signedIn = (cookie: string, options: AdminAuthOptions): boolean => findAdminSession(get(cookie), options) !== null;

describe('second step: configuration', () => {
  const issuesOf = (env: Record<string, string>) => {
    const { issues, crossIssue } = validateAdminEnv(env);
    return [...issues, ...(crossIssue === null ? [] : [crossIssue])].map(({ variable, rule }) => `${variable} ${rule}`);
  };

  it('reads base32 secrets of at least 160 bits, and refuses anything else', () => {
    expect(secret.toString()).toBe('12345678901234567890');
    for (const bad of ['', 'GEZDGNBV', RFC_6238.toLowerCase(), `${RFC_6238}=`, RFC_6238.replace('G', '1'), `${RFC_6238.slice(0, 16)} ${RFC_6238.slice(16)}`, `${RFC_6238}A`, 'A'.repeat(136)]) expect(parseTotpSecret(bad), bad).toBeNull();
  });

  it('refuses wrong settings at start without repeating their value', () => {
    const base = { ADMIN_USERNAME: USERNAME, ADMIN_PASSWORD_HASH: HASH };
    expect(issuesOf({ ...base, ADMIN_ACCESS: 'private', ADMIN_TOTP_SECRET: RFC_6238 })).toEqual([]);
    expect(issuesOf({ ...base, ADMIN_ACCESS: 'internal' })).toEqual(['ADMIN_ACCESS ADMIN_ACCESS_ENUM']);
    expect(issuesOf({ ...base, ADMIN_TOTP_SECRET: 'short-canary' })).toEqual(['ADMIN_TOTP_SECRET ADMIN_TOTP_SECRET_FORMAT']);
    expect(issuesOf({ ...base, ADMIN_TOTP_SECRET_FILE: 'relative/path' })).toEqual(['ADMIN_TOTP_SECRET_FILE ADMIN_TOTP_SECRET_FILE_ABSOLUTE']);
    expect(issuesOf({ ...base, ADMIN_TOTP_SECRET: RFC_6238, ADMIN_TOTP_SECRET_FILE: '/run/secrets/totp' })).toEqual(['ADMIN_TOTP_SECRET_FILE CFG-X10']);
  });

  it('is required unless the installation says that it is private, and a secret that cannot be read never counts as none', () => {
    const file = join(dir, 'totp');
    const state = (env: Record<string, string>) => {
      const read = readAdminCredentials({ ADMIN_USERNAME: USERNAME, ADMIN_PASSWORD_HASH: HASH, ...env });
      return [read?.access, read?.secondStep.state];
    };
    expect(state({})).toEqual(['public', 'MISSING']);
    expect(state({ ADMIN_ACCESS: 'public' })).toEqual(['public', 'MISSING']);
    expect(state({ ADMIN_ACCESS: 'private' })).toEqual(['private', 'OFF']);
    expect(state({ ADMIN_TOTP_SECRET: RFC_6238 })).toEqual(['public', 'ON']);
    expect(state({ ADMIN_ACCESS: 'private', ADMIN_TOTP_SECRET_FILE: file })).toEqual(['private', 'MISSING']); // not there
    writeFileSync(file, 'not a secret\n');
    expect(state({ ADMIN_ACCESS: 'private', ADMIN_TOTP_SECRET_FILE: file })).toEqual(['private', 'MISSING']);
    writeFileSync(file, `${RFC_6238}\n`);
    chmodSync(file, 0o600);
    expect(state({ ADMIN_ACCESS: 'private', ADMIN_TOTP_SECRET_FILE: file })).toEqual(['private', 'ON']);
    expect(state({ ADMIN_TOTP_SECRET_FILE: dir })).toEqual(['public', 'MISSING']); // a folder
  });
});

describe('second step: codes', () => {
  it('gives the codes of RFC 6238', () => {
    for (const [seconds, code] of [[59, '287082'], [1111111109, '081804'], [1111111111, '050471'], [1234567890, '005924'], [2000000000, '279037']] as const) expect(totpCode(secret, totpStep(seconds * 1000))).toBe(code);
  });

  it('accepts the current code and its two neighbours, with spaces, and nothing else', () => {
    const step = totpStep(NOW);
    for (const near of [-1, 0, 1]) expect(matchTotp(secret, totpCode(secret, step + near), NOW)).toBe(step + near);
    const code = totpCode(secret, step);
    expect(matchTotp(secret, `${code.slice(0, 3)} ${code.slice(3)}`, NOW)).toBe(step);
    for (const wrong of ['', '12345', `${code}0`, 'abcdef', '１２３４５６']) expect(matchTotp(secret, wrong, NOW), wrong).toBeNull();
    for (const far of [-3, -2, 2, 3]) if (![-1, 0, 1].some((near) => totpCode(secret, step + near) === totpCode(secret, step + far))) expect(matchTotp(secret, totpCode(secret, step + far), NOW)).toBeNull();
  });

  it('lets in only with the password and a code not used before, and never says which one was wrong', async () => {
    vi.stubEnv('ADMIN_TOTP_SECRET', RFC_6238);
    const app = newProcess();
    const code = totpCode(secret, totpStep(NOW));
    const refused = [await login(app), await login(app, { code: '000000' }), await login(app, { code, password: 'wrong' }), await login(app, { code: totpCode(secret, totpStep(NOW) - 5) })];
    const bodies = await Promise.all(refused.map(async (response) => ({ ...((await response.json()) as { error: Record<string, unknown> }).error, requestId: '' })));
    expect(refused.map((response) => response.status)).toEqual([401, 401, 401, 401]);
    expect(new Set(bodies.map((body) => JSON.stringify(body))).size).toBe(1);
    expect(refused.flatMap((response) => response.headers.getSetCookie())).toEqual([]);
    // A right code sent with a wrong password was not spent.
    expect((await login(app, { code })).status).toBe(201);
    expect((await login(app, { code })).status).toBe(401);
    expect((await login(app, { code: totpCode(secret, totpStep(NOW) - 1) })).status).toBe(401); // older than the one used
    expect((await login(app, { code: totpCode(secret, totpStep(NOW) + 1) })).status).toBe(201);
    expect(JSON.stringify(sql().all('SELECT * FROM admin_audit'))).not.toContain(code);
  }, 60_000);

  it('two requests at the same time cannot use one code', async () => {
    vi.stubEnv('ADMIN_TOTP_SECRET', RFC_6238);
    const app = newProcess();
    const code = totpCode(secret, totpStep(NOW));
    expect((await Promise.all([login(app, { code }), login(app, { code })])).map((response) => response.status).sort()).toEqual([201, 401]);
  }, 60_000);

  it('a code used just before a restart does not work after it', async () => {
    vi.stubEnv('ADMIN_TOTP_SECRET', RFC_6238);
    const code = totpCode(secret, totpStep(NOW));
    expect((await login(newProcess(), { code })).status).toBe(201);
    expect((await login(newProcess(NOW + 1000), { code })).status).toBe(401);
    expect((await login(newProcess(NOW + 90_000), { code: totpCode(secret, totpStep(NOW + 90_000)) })).status).toBe(201);
  }, 60_000);

  it('wrong codes count in the limit of attempts', async () => {
    vi.stubEnv('ADMIN_TOTP_SECRET', RFC_6238);
    const app = { ...newProcess(), verifyPassword: async () => true };
    const statuses: number[] = [];
    for (let i = 0; i < 12; i += 1) statuses.push((await login(app, { code: 'xxxxxx' })).status);
    expect(statuses.at(0)).toBe(401);
    expect(statuses.at(-1)).toBe(429);
    expect((await login(app, { code: totpCode(secret, totpStep(NOW)) })).status).toBe(429);
  });

  it('when it is required and missing, nobody enters, no session works, and the page says what to do without a form', async () => {
    const app = newProcess();
    const cookie = cookieOf(await login(app));
    expect(signedIn(cookie, app)).toBe(true);
    vi.stubEnv('ADMIN_ACCESS', '');
    const verifyPassword = vi.fn(async () => true);
    expect((await login({ ...app, verifyPassword })).status).toBe(503);
    expect(verifyPassword).not.toHaveBeenCalled();
    expect(signedIn(cookie, app)).toBe(false);
    const html = renderToStaticMarkup(createElement(LoginForm, { secondStep: 'MISSING' }));
    expect(html).toContain('Falta configurar el segundo paso');
    expect(html).not.toContain('<form');
    expect(renderToStaticMarkup(createElement(LoginForm, { secondStep: 'ON', status: 'invalid' }))).toMatch(/el código no son correctos[\s\S]*name="code"/);
    expect(renderToStaticMarkup(createElement(LoginForm, {}))).not.toContain('name="code"');
  }, 60_000);
});

describe('sessions belong to one process and one set of credentials', () => {
  it('a restart closes every session, once, and leaves one entry in the log', async () => {
    const before = newProcess();
    const cookies = [cookieOf(await login(before)), cookieOf(await login(before))];
    expect(cookies.map((cookie) => signedIn(cookie, before))).toEqual([true, true]);
    const after = newProcess(NOW + 1000);
    settleAdminSessions(after);
    expect(cookies.map((cookie) => signedIn(cookie, after))).toEqual([false, false]);
    expect(live()).toBe(0);
    const cookie = cookieOf(await login(after));
    settleAdminSessions(after);
    expect(signedIn(cookie, after)).toBe(true);
    expect(actions()).toEqual(['login', 'login', 'sessions_close_all', 'login']);
  }, 60_000);

  it('a restart without open sessions writes nothing', () => {
    settleAdminSessions(newProcess());
    expect(actions()).toEqual([]);
  });

  it.each([
    ['the password', () => vi.stubEnv('ADMIN_PASSWORD_HASH', formatScryptPhc({ log2N: 17, r: 8, p: 1, salt: randomBytes(16), hash: randomBytes(32) }))],
    ['the user', () => vi.stubEnv('ADMIN_USERNAME', 'another')],
    ['the second step', () => vi.stubEnv('ADMIN_TOTP_SECRET', RFC_6238)],
  ])('changing %s closes the sessions even without a restart', async (_name, change) => {
    const app = newProcess();
    const cookie = cookieOf(await login(app));
    expect(signedIn(cookie, app)).toBe(true);
    change();
    expect(signedIn(cookie, app)).toBe(false);
    expect(live()).toBe(0);
  }, 60_000);

  it('if the closing cannot be stored, an old session does not pass', async () => {
    const cookie = cookieOf(await login(newProcess()));
    sql().all("CREATE TRIGGER no_close BEFORE UPDATE OF revoked_at ON admin_sessions BEGIN SELECT RAISE(ABORT, 'no'); END");
    const after = newProcess();
    expect(() => signedIn(cookie, after)).toThrow();
    expect(() => signedIn(cookie, after)).toThrow(); // and it is tried again every time
  }, 60_000);

  it('"Cerrar las otras sesiones" leaves only the one that asks, with one entry; without others it writes nothing', async () => {
    const app = newProcess();
    const [mine, other] = [cookieOf(await login(app)), cookieOf(await login(app))];
    const close = () => handleCloseOtherSessions(new Request('http://localhost:3000/api/admin/security/sessions', { method: 'POST', headers: { ...ORIGIN, cookie: mine }, body: '{}' }), app);
    const answer = (await (await close()).json()) as { data: { closed: number; security: { sessions: { current: boolean }[] } } };
    expect(answer.data.closed).toBe(1);
    expect(answer.data.security.sessions.map((session) => session.current)).toEqual([true]);
    expect([signedIn(mine, app), signedIn(other, app)]).toEqual([true, false]);
    expect(((await (await close()).json()) as { data: { closed: number } }).data.closed).toBe(0);
    expect(actions()).toEqual(['login', 'login', 'sessions_close_others']);
    const crossSite = await handleCloseOtherSessions(new Request('http://localhost:3000/api/admin/security/sessions', { method: 'POST', headers: { ...ORIGIN, origin: 'https://evil.example', cookie: mine }, body: '{}' }), app);
    expect(crossSite.status).toBe(403);
  }, 60_000);
});

describe('backups: verified, failed or not known', () => {
  const at = (hours: number): string => new Date(NOW - hours * 3_600_000).toISOString();
  const read = (value: unknown) => parseBackupStatus(typeof value === 'string' ? value : JSON.stringify(value), new Date(NOW));
  const status = (value: unknown) => [read(value).state, read(value).overdue];

  it('tells the three states apart, and warns from 48 hours', () => {
    expect(status({ version: 1, verifiedAt: at(1), bytes: 5000 })).toEqual(['VERIFIED', false]);
    expect(status({ version: 1, verifiedAt: at(47.99), bytes: 5000 })).toEqual(['VERIFIED', false]);
    expect(status({ version: 1, verifiedAt: at(48), bytes: 5000 })).toEqual(['VERIFIED', true]);
    expect(status({ version: 1, verifiedAt: at(3), bytes: 5000, failedAt: at(1) })).toEqual(['FAILED', false]);
    expect(status({ version: 1, failedAt: at(1) })).toEqual(['FAILED', true]);
    expect(status({ version: 1, verifiedAt: at(1), bytes: 5000, failedAt: at(3) })).toEqual(['VERIFIED', false]);
  });

  it('does not believe a damaged file or one from the future', () => {
    for (const bad of ['', '[]', 'null', '{', { version: 2, verifiedAt: at(1), bytes: 1 }, { version: 1 }, { version: 1, verifiedAt: at(-1), bytes: 1 }, { version: 1, verifiedAt: at(1) }, { version: 1, verifiedAt: at(1), bytes: -1 }, { version: 1, verifiedAt: 'ayer', bytes: 1 }, { version: 1, failedAt: 5 }]) expect(status(bad), JSON.stringify(bad)).toEqual(['UNKNOWN', true]);
  });

  it('does not believe a date that is not in the calendar, and takes the 29 February of a leap year', () => {
    const later = new Date('2030-01-01T00:00:00.000Z');
    const state = (when: string) => [{ verifiedAt: when, bytes: 5000 }, { failedAt: when }].map((value) => parseBackupStatus(JSON.stringify({ version: 1, ...value }), later).state);
    for (const bad of ['2026-02-29T10:00:00.000Z', '2026-02-31T10:00:00.000Z', '2026-04-31T10:00:00.000Z', '2026-13-01T10:00:00.000Z', '2026-00-10T10:00:00.000Z', '2026-05-10T24:00:00.000Z', '2026-05-10T10:60:00.000Z']) expect(state(bad), bad).toEqual(['UNKNOWN', 'UNKNOWN']);
    expect(state('2028-02-29T10:00:00.000Z')).toEqual(['VERIFIED', 'FAILED']);
  });

  it('says each one in its own words', () => {
    const words = (value: unknown) => backupText(read(value));
    expect(words({ version: 1, verifiedAt: at(1), bytes: 5000 })).toMatchObject({ tone: 'ok', title: 'Copia comprobada' });
    expect(words({ version: 1, verifiedAt: at(50), bytes: 5000 })).toMatchObject({ tone: 'warn', title: 'Copia atrasada' });
    expect(words({ version: 1, verifiedAt: at(5), bytes: 5000, failedAt: at(1) })).toMatchObject({ tone: 'bad', title: 'La última copia falló' });
    const unknown = words('');
    expect(unknown).toMatchObject({ tone: 'warn', title: 'Sin datos de copias' });
    expect(unknown.text).toContain('No significa que no existan');
  });
});

describe('what the screens report', () => {
  const CANARIES = { name: 'Café canario 8841', note: 'nota canaria 8842', amount: '884388', user: 'c8844000-0000-4000-8000-000000000000', key: 'test-only-eltoque-key-canary-8845' };

  /** A small private installation with one merchant whose data would be recognized anywhere. */
  function merchant(): void {
    const db = sql();
    const at = new Date(NOW).toISOString();
    db.all('INSERT INTO users (id, created_at, last_seen_at, status) VALUES (?, ?, ?, ?)', CANARIES.user, at, at, 'ACTIVE');
    db.run("INSERT INTO products (id, user_id, name, notes, quantity_on_hand, margin_mode, margin_percent, rounding_mode, rounding_step, created_at, updated_at) VALUES (?, ?, ?, ?, 884388, 'MARKUP_ON_COST', '30', 'HALF_UP', '1', ?, ?)", randomUUID(), CANARIES.user, CANARIES.name, CANARIES.note, at, at);
  }

  it('Resumen, Seguridad and Sistema hold no data of merchants, no secret and no path, and Sistema works on the smallest installation', async () => {
    merchant();
    vi.stubEnv('RATE_PROVIDER', 'eltoque');
    vi.stubEnv('ELTOQUE_API_TOKEN', CANARIES.key);
    vi.stubEnv('ADMIN_TOTP_SECRET', RFC_6238);
    const app = newProcess();
    const cookie = cookieOf(await login(app, { code: totpCode(secret, totpStep(NOW)) }));
    await login(app, { password: 'wrong' });
    writeFileSync(join(dir, BACKUP_STATUS_FILE), JSON.stringify({ version: 1, verifiedAt: new Date(NOW - 1000).toISOString(), bytes: 5000 }));
    const answers = await Promise.all([handleOverview(app), handleSystem(app), handleSecurity(get(cookie), app)].map(async (response) => [(await response).status, await (await response).text()] as const));
    for (const [code, text] of answers) {
      expect(code).toBe(200);
      for (const forbidden of [...Object.values(CANARIES), RFC_6238, HASH, PASSWORD, dir, cookie.split('=')[1] as string, 'token', USERNAME]) expect(text, forbidden).not.toContain(forbidden);
    }
    const { data } = JSON.parse((answers[0] as readonly [number, string])[1]) as { data: Overview };
    expect(data.usage).toEqual({ enough: false });
    expect(data.system.checks).toEqual({ dataDir: true, database: true, migrations: true });
    expect(data.system.backup.state).toBe('VERIFIED');
    expect(data.system.settings.adsEnabled).toBe(false);
    expect(data.failedLogins24h).toBe(1);
    expect(data.recent.map((entry) => entry.action)).toEqual(['login_failed', 'login']);
    const security = JSON.parse((answers[2] as readonly [number, string])[1]) as { data: { secondStep: boolean; sessions: object[] } };
    expect(security.data.secondStep).toBe(true);
    expect(security.data.sessions.map((session) => Object.keys(session).sort())).toEqual([['current', 'lastSeenAt', 'startedAt']]);
  }, 60_000);

  it('the log is given 20 entries at a time, the newest first, without repeating or skipping any', async () => {
    const db = sql();
    // The same instant for all: the order is the one of writing.
    for (let i = 0; i < 45; i += 1) db.all("INSERT INTO admin_audit (id, at, action, target, summary, request_id) VALUES (?, ?, 'instrument_show', ?, 's', ?)", randomUUID(), new Date(NOW).toISOString(), `C${i}`, `req_${randomBytes(16).toString('hex')}`);
    const page = async (query: string) => ((await (await handleSecurity(get('', `/api/admin/security${query}`), newProcess())).json()) as { data: { log: { entries: { code: string }[]; before: number | null } } }).data.log;
    const first = await page('');
    const second = await page(`?before=${first.before}`);
    const third = await page(`?before=${second.before}`);
    expect([first, second, third].map(({ entries }) => entries.length)).toEqual([20, 20, 5]);
    expect(third.before).toBeNull();
    expect([first, second, third].flatMap(({ entries }) => entries.map((entry) => entry.code))).toEqual(Array.from({ length: 45 }, (_, i) => `C${44 - i}`));
    expect((await page('?before=abc')).entries).toEqual(first.entries);
  });

  it('while advertising is off, a signed-in Owner finds no administration of it, and without a session it is 401 as everywhere', async () => {
    const app = newProcess();
    const cookie = cookieOf(await login(app));
    const ads = (header: string) => requireAdsAdmin(new Request('http://localhost:3000/api/admin/ads', { headers: { ...ORIGIN, cookie: header } }), app)?.status;
    expect([ads(cookie), ads('')]).toEqual([404, 401]);
    expect(adminCredentialsOf(app)).not.toBeNull();
  }, 60_000);

  const healthy = async (): Promise<Overview> => {
    const { data } = (await (await handleOverview(newProcess())).json()) as { data: Overview };
    const { eltoque, system } = data;
    return {
      ...data,
      eltoque: { ...eltoque, connection: null, instruments: [], summary: { ...eltoque.summary, withoutRate: [], stale: [], fallbackInUse: [], oldManualRates: [] } },
      system: { ...system, backup: { state: 'VERIFIED', verifiedAt: new Date(NOW).toISOString(), bytes: 1, failedAt: null, overdue: false }, storage: { databaseBytes: 1, freeBytes: 5e9 } },
      failedLogins24h: 0,
    };
  };

  it('Resumen warns in each situation, leads to the screen that solves it, and is quiet when there is nothing', async () => {
    const base = await healthy();
    expect(warnings(base)).toEqual([]);
    const { eltoque, system } = base;
    const connection = { state: 'AUTH_REJECTED', stateOrigin: 'PROVIDER', key: 'CONFIGURED', intervalSeconds: 600, lastSuccessAt: null } as unknown as NonNullable<Overview['eltoque']['connection']>;
    const withState = (state: string): Overview => ({ ...base, eltoque: { ...eltoque, connection: { ...connection, state } as typeof connection } });
    const withRates = (summary: Partial<Overview['eltoque']['summary']>): Overview => ({ ...base, eltoque: { ...eltoque, summary: { ...eltoque.summary, ...summary } } });
    const withSystem = (change: Partial<Overview['system']>): Overview => ({ ...base, system: { ...system, ...change } });
    const cases: [string, Overview, string, string][] = [
      ...['NOT_CONFIGURED', 'AUTH_REJECTED', 'NO_CONNECTION', 'RATE_LIMITED', 'INTERRUPTED', 'INVALID_RESPONSE', 'CLOCK_SKEW'].map((state): [string, Overview, string, string] => [state, withState(state), '/admin/eltoque', 'elTOQUE']),
      ['no rate', withRates({ withoutRate: ['MLC'] }), '/admin/rates', 'MLC'],
      ['backup rate', withRates({ fallbackInUse: ['CAD'] }), '/admin/rates', 'CAD'],
      ['old data', withRates({ stale: ['USD'] }), '/admin/rates', 'USD'],
      ['old manual rate', withRates({ oldManualRates: ['EUR'] }), '/admin/rates', 'EUR'],
      ['new currency', { ...base, eltoque: { ...eltoque, instruments: [{ code: 'GBP', name: 'Libra', site: 'NEW', origin: 'PROVIDER' } as unknown as Overview['eltoque']['instruments'][number]] } }, '/admin/eltoque', 'GBP'],
      ['no data of backups', withSystem({ backup: { state: 'UNKNOWN', verifiedAt: null, bytes: null, failedAt: null, overdue: true } }), '/admin/system', 'Sin datos de copias'],
      ['database', withSystem({ checks: { ...system.checks, database: false } }), '/admin/system', 'base de datos'],
      ['data folder', withSystem({ checks: { ...system.checks, dataDir: false } }), '/admin/system', 'carpeta'],
      ['space', withSystem({ storage: { databaseBytes: 1, freeBytes: 999_999_999 } }), '/admin/system', 'espacio'],
      ['sign-ins', { ...base, failedLogins24h: 5 }, '/admin/security', '5 intentos'],
    ];
    for (const [name, document, href, words] of cases) {
      const found = warnings(document);
      expect(found.map((warning) => warning.href), name).toEqual([href]);
      expect(found[0]?.text, name).toContain(words);
    }
    for (const state of ['OK', 'PENDING']) expect(warnings(withState(state)), state).toEqual([]);
    expect(warnings({ ...base, failedLogins24h: 4 })).toEqual([]);
    expect(facts(base, NOW).map((fact) => fact.value)).toContain('Correcto');
    expect(systemWarnings(withSystem({ storage: { databaseBytes: 1, freeBytes: null } }).system)).toEqual([]);
  });

  it('writes sizes, the chart and the log for a person', () => {
    expect([bytes(null), bytes(4_200_000), bytes(312e9), bytes(5000)]).toEqual(['No se pudo medir', '4,2 MB', '312 GB', '5 kB']);
    const days = [{ day: '2026-12-01', value: 0 }, { day: '2026-12-02', value: 1 }, { day: '2026-12-03', value: 200 }];
    expect(bars(days).map((bar) => bar.height)).toEqual([0, 2, 100]);
    expect(chartLabel(days)).toContain('de 0 a 200');
    expect(activityText({ action: 'manual_rate_create', code: 'USD', cupPerUnit: '512.50', mode: 'OVERRIDE' })).toBe('Tasa manual de USD: 512,50 CUP');
    expect(activityText({ action: 'manual_rate_revoke', code: 'CAD', cupPerUnit: '345', mode: 'FALLBACK' })).toBe('Respaldo de CAD: 345 CUP, quitado');
    expect(activityText({ action: 'constructor', code: null, cupPerUnit: null, mode: null })).toBe('Otro cambio');
  });
});

describe('Tasas', () => {
  it('reads the end date as the hour of Cuba, in winter, in summer and at the changes of hour', () => {
    expect(havanaInstant('2026-12-30T18:00')).toBe('2026-12-30T23:00:00.000Z');
    expect(havanaInstant('2026-07-01T18:00')).toBe('2026-07-01T22:00:00.000Z');
    expect(havanaInstant('2026-11-01T00:30')).toBe('2026-11-01T04:30:00.000Z'); // it happens twice: the first
    expect(havanaInstant('2026-03-08T00:30')).toBe('2026-03-08T05:30:00.000Z'); // it does not exist: 01:30
    for (const bad of ['', '2026-12-30', 'x', '2026-13-01T00:00']) expect(havanaInstant(bad), bad).toBeNull();
    expect(havanaLocal('2026-12-30T23:00:00.000Z')).toBe('2026-12-30T18:00');
  });

  it('checks the form and says which field is wrong', () => {
    const form = { cupPerUnit: '512,5', mode: 'OVERRIDE', until: '', reason: ' prueba ' } as const;
    expect(rateRequest('USD', form, [], NOW)).toEqual({ body: { code: 'USD', mode: 'OVERRIDE', cupPerUnit: '512.5', reason: 'prueba', expiresAt: null } });
    for (const cupPerUnit of ['', '0', '-5', '1.250,5', 'abc', '1e3']) expect(rateRequest('USD', { ...form, cupPerUnit }, [], NOW), cupPerUnit).toEqual({ problem: 'value' });
    expect(rateRequest('USD', { ...form, until: '2020-01-01T00:00' }, [], NOW)).toEqual({ problem: 'until' });
    expect(rateRequest('USD', { ...form, reason: '  ' }, [], NOW)).toEqual({ problem: 'reason' });
  });

  const change = async (body: Record<string, unknown>): Promise<Response> =>
    handleAdminManualRateCreate(new Request('http://localhost:3000/api/admin/rates/manual', { method: 'POST', headers: ORIGIN, body: JSON.stringify({ code: 'USD', mode: 'OVERRIDE', cupPerUnit: '500', reason: 'r', ...body }) }), newProcess());
  const status = async (): Promise<StatusView> => ((await handleAdminRatesStatus(get(''), newProcess()).json()) as { data: StatusView }).data;
  const idOf = async (response: Response): Promise<string> => ((await response.json()) as { data: { manualRate: { id: string } } }).data.manualRate.id;

  it('changing a rate removes the one it replaces in the same step, and only that one', async () => {
    vi.stubEnv('RATE_PROVIDER', 'manual');
    const first = await idOf(await change({}));
    await change({ mode: 'FALLBACK', cupPerUnit: '480' });
    await change({ code: 'EUR', cupPerUnit: '600' });
    expect((await change({ cupPerUnit: '510', replaces: [first] })).status).toBe(201);
    expect((await status()).manualRates.map((rate) => `${rate.code} ${rate.mode} ${rate.cupPerUnit}`).sort()).toEqual(['EUR OVERRIDE 600', 'USD FALLBACK 480', 'USD OVERRIDE 510']);
    expect(actions().slice(-2)).toEqual(['manual_rate_revoke', 'manual_rate_create']);
    // One of another currency, or already gone, is left as it is.
    const eur = manualOf((await status()).manualRates, 'EUR', 'OVERRIDE')?.rate.id as string;
    expect((await change({ cupPerUnit: '520', replaces: [eur, first] })).status).toBe(201);
    expect(manualOf((await status()).manualRates, 'EUR', 'OVERRIDE')).not.toBeNull();
    for (const replaces of ['x', ['x'], [5], Array.from({ length: 101 }, () => randomUUID())]) expect((await change({ replaces })).status).toBe(400);
  });

  it('if the new rate is refused, the one it would replace stays', async () => {
    vi.stubEnv('RATE_PROVIDER', 'manual');
    const id = await idOf(await change({}));
    expect((await change({ cupPerUnit: '0', replaces: [id] })).status).toBe(400);
    expect((await status()).manualRates.map((rate) => rate.id)).toEqual([id]);
    expect(actions()).toEqual(['manual_rate_create']);
  });

  it('says what removing will do: the backup, or no rate at all', async () => {
    vi.stubEnv('RATE_PROVIDER', 'manual');
    await change({});
    expect(removalText(await status(), 'USD', 'OVERRIDE')).toBe('USD se quedará sin tasa y dejará de mostrarse en el sitio.');
    await change({ mode: 'FALLBACK', cupPerUnit: '480' });
    expect(removalText(await status(), 'USD', 'OVERRIDE')).toBe('El sitio pasará a usar tu tasa de respaldo: 480 CUP.');
    expect(removalText(await status(), 'USD', 'FALLBACK')).toBe('El sitio seguirá usando la misma tasa: 500 CUP. Te quedas sin respaldo.');
  });
});
