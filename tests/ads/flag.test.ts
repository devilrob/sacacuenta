/** Author: Roberto Martin — www.getconnection.us */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as adsRoute from '../../src/app/api/ads/route';
import RootLayout from '../../src/app/layout';
import * as flag from '../../src/server/ads/flag';
import { ConfigError, loadConfig, readAdsEnabled, readRuntimeConfig } from '../../src/server/config';
import { closeDatabase, openDatabase } from '../../src/server/db';
import { AdSlot } from '../../src/ui/ads/AdSlot';

/**
 * Feature-flag gating (ARC-ADS-1/2, ARC-CFG-1/3/6). Rules: the
 * flag is the already-validated `ADS_ENABLED`, reached through `readAdsEnabled` (single-use); OFF → the
 * stub is `404` and `AdSlot` is `null`; ON → the stub is `204` with an empty body and `AdSlot` is one
 * inert `data-ad-slot` placeholder. The value is captured once, at process startup,
 * by the Node-runtime `register()` hook, and never changes.
 */

const root = join(__dirname, '../..');
const code = (file: string) => readFileSync(join(root, file), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
const specifiers = (file: string) => [...code(file).matchAll(/from\s+['"]([^'"]+)['"]/g)].map((m) => m[1]).sort();
const walk = (dir: string): string[] =>
  readdirSync(dir).flatMap((name) => (statSync(join(dir, name)).isDirectory() ? walk(join(dir, name)) : [join(dir, name)]));

const P07_T02_FILES = ['src/server/ads/flag.ts', 'src/app/api/ads/route.ts', 'src/ui/ads/AdSlot.tsx'];
const OFF = { adsEnabled: false } as const;
const ON = { adsEnabled: true } as const;
const fixedId = () => 'req_0123456789abcdef0123456789abcdef';
const METHODS = ['HEAD', 'OPTIONS', 'POST', 'PUT', 'PATCH', 'DELETE'] as const;
const PROCESS_ADS_CONFIG = Symbol.for('sacacuenta.adsFlag');
/** a first-party creative and its disclosure label, so the gate is observed on the real slot rendering. */
const SLOT_LABEL = 'Publicidad';
const SLOT_CREATIVE = { headline: 'H', body: null, imageUrl: null, href: '/api/ads/click?token=t' } as const; // Server-provided link destination
const captured = () => Object.getOwnPropertyDescriptor(globalThis, PROCESS_ADS_CONFIG);

/**
 * Fresh-process scenarios. The flag is captured once per process by the real startup hook (`register()` in
 * `src/instrumentation.ts`), so every test that runs that hook or the real route's runtime path runs in a NEW Vitest process
 * started with a given ADS_ENABLED (see the runner below); this parent process never runs the startup capture.
 * `R2_SCENARIO` is set only by that runner.
 */
const SCENARIO = process.env['P07T02R2_SCENARIO'];
const FRESH = 'P07T02R2 fresh-process startup scenario';

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

/** Every SQL statement of this process goes through these driver methods; the spies see any ad (or other) query. */
function spyOnSql() {
  return [vi.spyOn(DatabaseSync.prototype, 'prepare'), vi.spyOn(DatabaseSync.prototype, 'exec')];
}
const sqlCalls = (spies: ReturnType<typeof spyOnSql>) => spies.reduce((n, spy) => n + spy.mock.calls.length, 0);

describe('readAdsEnabled: runtime reader of the already-validated ADS_ENABLED (ARC-CFG-1)', () => {
  it('is true only for the exact value `true`; `false` and unset are OFF', () => {
    expect(readAdsEnabled({ ADS_ENABLED: 'true' })).toBe(true);
    expect(readAdsEnabled({ ADS_ENABLED: 'false' })).toBe(false);
    expect(readAdsEnabled({})).toBe(false);
  });

  it('agrees with the one authoritative validation (loadConfig) for every environment it accepts', () => {
    for (const env of [{}, { ADS_ENABLED: 'true' }, { ADS_ENABLED: 'false' }, { NODE_ENV: 'test', ADS_ENABLED: 'true' }]) {
      expect(readAdsEnabled(env)).toBe(loadConfig(env).adsEnabled);
    }
  });

  it('is not a second validator: it never throws, normalises, trims or accepts aliases; the launcher alone rejects them', () => {
    for (const value of ['', '1', 'TRUE', 'True', 'yes', ' true', 'true ']) {
      expect(() => loadConfig({ ADS_ENABLED: value }), value).toThrow(ConfigError); // existing startup contract, unchanged
      expect(readAdsEnabled({ ADS_ENABLED: value }), value).toBe(false); // never reached at runtime; fails closed if it were
    }
    const runtime = code('src/server/config/runtime.ts');
    expect(runtime).not.toMatch(/loadConfig|RegExp|\.test\(|\.exec\(|\/\^|trim|toLowerCase|toUpperCase/);
  });

  it('reads exactly ADS_ENABLED, never writes the environment, and leaves the five-key RuntimeConfig unchanged', () => {
    for (const [base, expected] of [[{ ADS_ENABLED: 'true' }, true], [{ ADS_ENABLED: 'false' }, false], [{}, false]] as const) {
      const read: PropertyKey[] = [];
      const frozen = Object.freeze({ ...base, NODE_ENV: 'test', PORT: '1', COOKIE_SECRET: 'x' });
      const env = new Proxy(frozen, { get: (target, key) => (read.push(key), Reflect.get(target, key)) });
      expect(readAdsEnabled(env)).toBe(expected);
      expect(read).toEqual(['ADS_ENABLED']);
      expect(frozen).toEqual({ ...base, NODE_ENV: 'test', PORT: '1', COOKIE_SECRET: 'x' });
    }
    const runtime = readRuntimeConfig({ ADS_ENABLED: 'true' });
    expect(Object.keys(runtime).sort()).toEqual(['appVersion', 'buildSha', 'buildTime', 'dataDir', 'rateProvider']);
  });

  it('reads process.env only through its default argument', () => {
    vi.stubEnv('ADS_ENABLED', 'true');
    expect(readAdsEnabled()).toBe(true);
    vi.stubEnv('ADS_ENABLED', 'false');
    expect(readAdsEnabled()).toBe(false);
    vi.stubEnv('ADS_ENABLED', undefined);
    expect(readAdsEnabled()).toBe(false);
  });
});

describe('adsEnabled(config): the single server-authoritative switch (ARC-ADS-1)', () => {
  it('follows the validated config value only', () => {
    expect(flag.adsEnabled(ON)).toBe(true);
    expect(flag.adsEnabled(OFF)).toBe(false);
    expect(flag.adsEnabled(loadConfig({}))).toBe(false); // default config → off (ARC-CFG-3)
    expect(flag.adsEnabled(loadConfig({ ADS_ENABLED: 'true' }))).toBe(true);
  });

  it('importing the route, the flag, AdSlot and the startup hook module (as `next build` does) captures nothing', async () => {
    await import('../../src/instrumentation');
    expect(captured()).toBeUndefined();
  });

  it('fail-closed without the startup capture: OFF even when ADS_ENABLED=true, and nothing is captured on use', async () => {
    vi.stubEnv('ADS_ENABLED', 'true');
    expect(flag.runtimeAdsConfig()).toEqual({ adsEnabled: false });
    expect(Object.isFrozen(flag.runtimeAdsConfig())).toBe(true);
    expect(adsRoute.GET().status).toBe(404);
    for (const method of METHODS) expect(adsRoute[method]().status, method).toBe(404);
    expect(renderToStaticMarkup(createElement(AdSlot, { slot: 'home_top', enabled: flag.adsEnabled(flag.runtimeAdsConfig()) }))).toBe('');
    expect(captured()).toBeUndefined(); // first feature use never captures (the R1 behavior is gone)
  });

  it('the startup capture is wired into the Node-only startup hook, before the other startup steps, and nowhere else', () => {
    const hook = code('src/instrumentation.ts');
    const branch = hook.indexOf("process.env.NEXT_RUNTIME === 'nodejs'");
    const load = hook.indexOf("await import('./server/ads/flag')");
    const call = hook.indexOf('captureAdsFlagAtStartup();');
    expect(branch).toBeGreaterThan(-1);
    expect(load).toBeGreaterThan(branch);
    expect(call).toBeGreaterThan(load);
    expect(call).toBeLessThan(hook.indexOf("await import('./server/config')"));
    expect(call).toBeLessThan(hook.indexOf("await import('./server/db/migrate')"));
    const callers = walk(join(root, 'src')).filter((f) => /captureAdsFlagAtStartup/.test(code(relative(root, f)))).map((f) => relative(root, f)).sort();
    expect(callers).toEqual(['src/instrumentation.ts', 'src/server/ads/flag.ts']);
    expect(code('src/server/ads/flag.ts')).toMatch(/export function captureAdsFlagAtStartup\(\): void \{/); // no argument: no caller chooses the value
    const runtime = code('src/server/ads/flag.ts').split('export function runtimeAdsConfig')[1]!.split('\n}')[0]!;
    expect(runtime).not.toMatch(/readAdsEnabled|process\.env|defineProperty/); // read-only: no env read, no capture
  });

  it('is not modifiable at runtime: no setter, reset or toggle is exported and the module reads no environment itself', () => {
    expect(Object.keys(flag).sort()).toEqual(['adsEnabled', 'adsStubMethodNotAllowed', 'captureAdsFlagAtStartup', 'handleAdsStubRequest', 'runtimeAdsConfig']);
    expect(specifiers('src/server/ads/flag.ts')).toEqual(['../config', '../log', 'node:crypto']); // The request id comes from the request context
    for (const file of P07_T02_FILES) {
      expect(code(file), file).not.toMatch(/process\.env|ADS_ENABLED|loadConfig/);
      expect(code(file), file).not.toMatch(/\blet\b|\bset[A-Z]\w*\s*\(|[Tt]oggle|[Rr]eset|[Cc]lear|\bdelete\s|writable:\s*true|configurable:\s*true/);
    }
    expect(P07_T02_FILES.filter((file) => /globalThis/.test(code(file)))).toEqual(['src/server/ads/flag.ts']);
    expect(code('src/server/ads/flag.ts')).toMatch(/Object\.defineProperty\(globalThis, PROCESS_ADS_CONFIG, \{ value: config, writable: false, configurable: false, enumerable: false \}\)/);
  });
});

describe('ad API stub: OFF → 404 (ARC-ADS-2, ARC-API-2/5/6)', () => {
  it('GET is 404 NOT_FOUND in the generic error envelope, with X-Request-Id, no-store and no cookie', async () => {
    const response = flag.handleAdsStubRequest({ config: OFF, requestId: fixedId });
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: { code: 'NOT_FOUND', message: 'The requested resource was not found.', requestId: fixedId() } });
    expect(response.headers.get('X-Request-Id')).toBe(fixedId());
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(response.headers.getSetCookie()).toEqual([]);
  });

  it('every other method is the same 404 while off (no 405 reveals the route)', async () => {
    const response = flag.adsStubMethodNotAllowed({ config: OFF, requestId: fixedId });
    expect(response.status).toBe(404);
    expect(response.headers.get('Allow')).toBeNull();
    expect(await response.json()).toEqual({ error: { code: 'NOT_FOUND', message: 'The requested resource was not found.', requestId: fixedId() } });
  });

});

describe('ad API stub: ON → 204 empty (project ON-state ruling; ARC-ADS-1 config only)', () => {
  it('GET is 204 with an empty body, X-Request-Id, no-store, no content type and no cookie', async () => {
    const response = flag.handleAdsStubRequest({ config: ON, requestId: fixedId });
    expect(response.status).toBe(204);
    expect(response.body).toBeNull();
    expect(await response.text()).toBe('');
    expect(response.headers.get('Content-Type')).toBeNull();
    expect(response.headers.get('X-Request-Id')).toBe(fixedId());
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(response.headers.getSetCookie()).toEqual([]);
  });

  it('other methods are 405 METHOD_NOT_ALLOWED with Allow: GET while on (ARC-API-6)', async () => {
    const response = flag.adsStubMethodNotAllowed({ config: ON, requestId: fixedId });
    expect(response.status).toBe(405);
    expect(response.headers.get('Allow')).toBe('GET');
    expect(await response.json()).toEqual({ error: { code: 'METHOD_NOT_ALLOWED', message: 'The method is not allowed for this endpoint.', requestId: fixedId() } });
  });
});

describe('no ad query, OFF or ON (plan evidence "DB query spy sees 0 ad queries")', () => {
  it('the SQL spy works: a real query on a managed database is seen (positive control)', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'sacacuenta-ads-flag-'));
    try {
      const spies = spyOnSql();
      const db = openDatabase({ dataDir });
      expect(db.ping()).toBe(true);
      expect(sqlCalls(spies)).toBeGreaterThan(0);
    } finally {
      closeDatabase();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('the stub and AdSlot run zero SQL statements in both states (the real route: fresh-process scenarios below)', () => {
    const spies = spyOnSql();
    for (const config of [OFF, ON]) {
      flag.handleAdsStubRequest({ config });
      flag.adsStubMethodNotAllowed({ config });
      renderToStaticMarkup(createElement(AdSlot, { slot: 'home_top', enabled: config.adsEnabled }));
    }
    expect(sqlCalls(spies)).toBe(0);
  });

  it('no advertising flag file can reach the database, a repository or the ad domain (static module graph)', () => {
    expect(specifiers('src/app/api/ads/route.ts')).toEqual(['../../../server/ads/flag', '../../../server/log']); // The route wrapper
    expect(specifiers('src/ui/ads/AdSlot.tsx')).toEqual([]);
    for (const file of P07_T02_FILES) expect(code(file), file).not.toMatch(/server\/db|repository|domain\/ads|node:sqlite|\bSELECT\b|INSERT\s+INTO/i);
  });
});

describe('AdSlot: OFF → null, ON → inert placeholder (ARC-ADS-2, project ON-state ruling)', () => {
  it('off: returns null and renders no markup at all (no element, wrapper or text)', () => {
    expect(AdSlot({ slot: 'home_top', enabled: false })).toBeNull();
    expect(renderToStaticMarkup(createElement(AdSlot, { slot: 'home_top', enabled: false }))).toBe('');
  });

  it('off: a page rendered with the slot is byte-identical to the page without it and has no data-ad- markup', () => {
    const page = (child: ReturnType<typeof createElement> | null) => renderToStaticMarkup(createElement(RootLayout, null, child));
    const withSlot = page(createElement(AdSlot, { slot: 'home_top', enabled: false }));
    expect(withSlot).toBe(page(null));
    expect(withSlot).not.toMatch(/data-ad-|ad-slot|AdSlot/i);
  });

  it('on without an eligible creative or without the label: renders nothing', () => {
    expect(renderToStaticMarkup(createElement(AdSlot, { slot: 'home_top', enabled: true }))).toBe('');
    expect(renderToStaticMarkup(createElement(AdSlot, { slot: 'home_top', enabled: true, label: SLOT_LABEL, creative: null }))).toBe('');
    expect(renderToStaticMarkup(createElement(AdSlot, { slot: 'home_top', enabled: true, creative: SLOT_CREATIVE }))).toBe('');
  });

  it('on: the slot key is an escaped attribute value, never markup; no button, handler, script or frame', () => {
    const html = renderToStaticMarkup(createElement(AdSlot, { slot: '"><script>x</script>', enabled: true, label: SLOT_LABEL, creative: SLOT_CREATIVE }));
    expect(html).not.toContain('<script');
    expect(html).toContain('data-ad-slot="&quot;&gt;&lt;script&gt;x&lt;/script&gt;"');
    expect(html).not.toMatch(/<(button|script|iframe|form)\b|\bon[a-z]+=/i);
  });

  it('exactly one page places a slot: src/app/rates/page.tsx (project placement decision)', () => {
    const pages = walk(join(root, 'src/app')).map((f) => relative(root, f)).filter((f) => /\.(tsx?|css)$/.test(f));
    expect(pages.filter((file) => /AdSlot|ui\/ads|data-ad-/.test(code(file)))).toEqual(['src/app/rates/page.tsx']);
  });
});

describe('no scripts, cookies, storage, network or head/CSP changes; no later-task behavior (ARC-ADS-2/3, CR-5)', () => {
  it('the flag files hold none of it', () => {
    for (const file of P07_T02_FILES) {
      const text = code(file);
      expect(text, file).not.toMatch(/<script|dangerouslySetInnerHTML|document\.|window\.|localStorage|sessionStorage|indexedDB|cookies?\s*\(|Set-Cookie|next\/headers/i);
      // Renders first-party creatives in src/ui/ads (an <img>, the creative's fields); the rest still holds there.
      const ui = file.startsWith('src/ui/ads/');
      expect(text, file).not.toMatch(ui ? /fetch\(|https?:\/\/|XMLHttpRequest|sendBeacon|<iframe/i : /fetch\(|https?:\/\/|XMLHttpRequest|sendBeacon|<img|<iframe/i);
      expect(text, file).not.toMatch(/Content-Security-Policy|next\/head|<head|metadata|generateMetadata/i);
      expect(text, file).not.toMatch(/adsense|doubleclick|googletag|gtag|analytics|pixel/i);
      expect(text, file).not.toMatch(ui ? /impression|click|token|select(Creative|Ad)?\b|weight|campaign|advertiser/i : /impression|click|token|select(Creative|Ad)?\b|weight|campaign|advertiser|creative/i);
    }
  });

  it('under src/app/api/ads: the one generic stub route plus exactly the impression and click routes', () => {
    expect(walk(join(root, 'src/app/api/ads')).map((f) => relative(root, f)).sort()).toEqual(['src/app/api/ads/click/route.ts', 'src/app/api/ads/impression/route.ts', 'src/app/api/ads/route.ts']);
    expect(walk(join(root, 'src/server/ads')).map((f) => relative(root, f)).sort()).toEqual(['src/server/ads/flag.ts', 'src/server/ads/service.ts', 'src/server/ads/tracking.ts']); // service; tracking
    expect(walk(join(root, 'src/ui/ads')).map((f) => relative(root, f)).sort()).toEqual(['src/ui/ads/AdSlot.tsx', 'src/ui/ads/ads.css', 'src/ui/ads/index.ts']);
  });

  it('every new source file carries the author attribution header', () => {
    for (const file of [...P07_T02_FILES, 'tests/ads/flag.test.ts']) {
      expect(readFileSync(join(root, file), 'utf8').split('\n')[0], file).toBe('/** Author: Roberto Martin — www.getconnection.us */');
    }
  });
});

describe.skipIf(SCENARIO !== undefined)('ADS_ENABLED is fixed at process startup by register() (ARC-ADS-1)', () => {
  /** Runs the fresh-process scenarios below in a NEW Vitest process whose startup environment holds the given value. */
  it.each(['unset', 'false', 'true'] as const)('startup ADS_ENABLED %s: env changes before and after first use, repeated startup calls, requests and concurrency never change it', (scenario) => {
    const dataDir = mkdtempSync(join(tmpdir(), 'sacacuenta-ads-startup-'));
    try {
      const env: NodeJS.ProcessEnv = { ...process.env, P07T02R2_SCENARIO: scenario, NEXT_RUNTIME: 'nodejs', DATA_DIR: dataDir, NO_COLOR: '1', FORCE_COLOR: '0' };
      for (const key of Object.keys(env)) if (key === 'ADS_ENABLED' || /^(VITEST|__VITEST|TINYPOOL)/.test(key)) delete env[key];
      if (scenario !== 'unset') env['ADS_ENABLED'] = scenario;
      const run = spawnSync(process.execPath, [join(root, 'node_modules/vitest/vitest.mjs'), 'run', 'tests/ads/flag.test.ts', '-t', FRESH], {
        cwd: root,
        env,
        encoding: 'utf8',
        timeout: 120_000,
      });
      const output = `${run.stdout}${run.stderr}`;
      expect(run.status, output).toBe(0);
      expect(output, output).toMatch(/Tests\s+6 passed/);
      expect(output, output).not.toMatch(/\d+ failed/);
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  }, 150_000);
});

if (SCENARIO !== undefined) describe(FRESH, () => {
  const startsOn = SCENARIO === 'true';
  const opposite = startsOn ? 'false' : 'true';
  const slotHtml = () => renderToStaticMarkup(createElement(AdSlot, { slot: 'home_top', enabled: flag.adsEnabled(flag.runtimeAdsConfig()), label: SLOT_LABEL, creative: SLOT_CREATIVE }));
  const onSlotHtml = renderToStaticMarkup(createElement(AdSlot, { slot: 'home_top', enabled: true, label: SLOT_LABEL, creative: SLOT_CREATIVE }));
  const setEnv = (value: string | undefined) => {
    if (value === undefined) delete process.env['ADS_ENABLED'];
    else process.env['ADS_ENABLED'] = value;
  };
  const MUTATIONS = [opposite, undefined, 'true', 'false', 'TRUE', '', ' true', opposite];

  /** The real route and AdSlot in the state fixed at startup: OFF 404/null, ON 204 empty + 405 / inert placeholder. */
  async function expectStartupState() {
    const get = adsRoute.GET();
    expect(get.status).toBe(startsOn ? 204 : 404);
    if (startsOn) expect(await get.text()).toBe('');
    else expect((await get.json()).error.code).toBe('NOT_FOUND');
    expect(get.headers.get('X-Request-Id')).toMatch(/^req_[0-9a-f]{32}$/);
    expect(get.headers.get('Cache-Control')).toBe('no-store');
    expect(get.headers.getSetCookie()).toEqual([]);
    for (const method of METHODS) {
      const response = adsRoute[method]();
      expect(response.status, method).toBe(startsOn ? 405 : 404);
      expect(response.headers.get('Allow'), method).toBe(startsOn ? 'GET' : null);
    }
    expect(slotHtml()).toBe(startsOn ? onSlotHtml : '');
    if (startsOn) expect(onSlotHtml).toContain('data-ad-slot="home_top"');
  }

  it('the real startup hook fixes the startup value; env changes BEFORE the first feature use (50 concurrent first requests) change nothing', async () => {
    expect(process.env['ADS_ENABLED']).toBe(SCENARIO === 'unset' ? undefined : SCENARIO);
    expect(captured()).toBeUndefined(); // nothing captured before the startup hook runs
    const { register } = await import('../../src/instrumentation');
    await register(); // production startup: capture, then the migration gate
    closeDatabase();
    expect(captured()).toMatchObject({ value: { adsEnabled: startsOn }, writable: false, configurable: false, enumerable: false });
    setEnv(opposite); // after startup, before any feature access (the window)
    const statuses = await Promise.all(Array.from({ length: 50 }, async (_, i) => (i % 2 === 0 ? adsRoute.GET() : adsRoute.POST()).status));
    expect(new Set(statuses)).toEqual(new Set(startsOn ? [204, 405] : [404]));
    await expectStartupState();
  });

  it('env changes AFTER first use (flip, delete, invalid, repeated) change nothing; the same frozen snapshot is returned', async () => {
    const first = flag.runtimeAdsConfig();
    expect(first).toEqual({ adsEnabled: startsOn });
    expect(Object.isFrozen(first)).toBe(true);
    for (const value of MUTATIONS) {
      setEnv(value);
      await expectStartupState();
      expect(flag.runtimeAdsConfig()).toBe(first);
    }
  });

  it('repeated startup calls (captureAdsFlagAtStartup and register) after env changes never replace the snapshot', async () => {
    const first = flag.runtimeAdsConfig();
    const { register } = await import('../../src/instrumentation');
    for (const value of MUTATIONS) {
      setEnv(value);
      flag.captureAdsFlagAtStartup();
      expect(flag.runtimeAdsConfig()).toBe(first);
    }
    setEnv(opposite);
    await register();
    closeDatabase();
    expect(flag.runtimeAdsConfig()).toBe(first);
    await expectStartupState();
  });

  it('the snapshot cannot be replaced or removed: assignment, delete, redefinition and object mutation throw', () => {
    const holder = globalThis as unknown as Record<symbol, unknown>;
    const first = flag.runtimeAdsConfig();
    expect(() => { holder[PROCESS_ADS_CONFIG] = { adsEnabled: !startsOn }; }).toThrow(TypeError);
    expect(() => { delete holder[PROCESS_ADS_CONFIG]; }).toThrow(TypeError);
    expect(() => Object.defineProperty(globalThis, PROCESS_ADS_CONFIG, { value: { adsEnabled: !startsOn } })).toThrow(TypeError);
    expect(() => { (first as { adsEnabled: boolean }).adsEnabled = !startsOn; }).toThrow(TypeError);
    expect(Reflect.deleteProperty(globalThis, PROCESS_ADS_CONFIG)).toBe(false);
    expect(flag.runtimeAdsConfig()).toBe(first);
    expect(flag.runtimeAdsConfig()).toEqual({ adsEnabled: startsOn });
  });

  it('no request input changes it: query, headers, cookie, body and inbound X-Request-Id are ignored', async () => {
    const request = new Request('http://localhost/api/ads?ads=1&ADS_ENABLED=' + String(!startsOn), {
      method: 'POST',
      headers: { cookie: `ADS_ENABLED=${String(!startsOn)}`, 'x-ads-enabled': String(!startsOn), 'X-Request-Id': 'req_attacker', 'content-type': 'application/json' },
      body: JSON.stringify({ ADS_ENABLED: !startsOn }),
    });
    const get = (adsRoute.GET as (r?: Request) => Response)(request);
    expect(get.status).toBe(startsOn ? 204 : 404);
    expect(get.headers.get('X-Request-Id')).not.toBe('req_attacker');
    expect((adsRoute.POST as (r?: Request) => Response)(request).status).toBe(startsOn ? 405 : 404);
    await expectStartupState();
  });

  it('runs zero SQL statements on the ad paths in this process, OFF or ON', () => {
    const spies = spyOnSql();
    for (const value of [undefined, 'true', 'false']) {
      setEnv(value);
      adsRoute.GET();
      for (const method of METHODS) adsRoute[method]();
      slotHtml();
    }
    expect(sqlCalls(spies)).toBe(0);
  });
});
