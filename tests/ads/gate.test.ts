/** Author: Roberto Martin — www.getconnection.us */
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as clickRoute from '../../src/app/api/ads/click/route';
import * as impressionRoute from '../../src/app/api/ads/impression/route';
import * as adsRoute from '../../src/app/api/ads/route';
import RootLayout from '../../src/app/layout';
import RatesPage from '../../src/app/rates/page';
import { runtimeAdsConfig } from '../../src/server/ads/flag';
import { ConfigError, loadConfig, loadConfigOrExit, readAdsEnabled, type EnvSource } from '../../src/server/config';
import { closeDatabase, openDatabase } from '../../src/server/db';
import { createAdRepository } from '../../src/server/db/ad-repository';

/**
 * Activation-gate enforcement and OFF proof (ARC-ADS-1/2/4/7, ARC-CFG-2/3/6/7 CFG-X3 refined).
 * `NODE_ENV=production` ∧ `ADS_ENABLED=true` needs `ADS_GATE_APPROVAL_REF` in the `D-nnn` format, else startup fails with an
 * error naming gate G-CPG (release checklist). The check is format-only and validation-only: `Config` and `RuntimeConfig`
 * keep their shapes, and the reference never enables ads. The OFF-everywhere page/network trace runs in fresh processes
 * started by the runner at the bottom (`P07T05_SCENARIO` is set only there), through the real startup hook.
 */

const root = join(__dirname, '../..');
const read = (file: string) => readFileSync(join(root, file), 'utf8');
const walk = (dir: string): string[] =>
  readdirSync(dir).flatMap((name) => (statSync(join(dir, name)).isDirectory() ? walk(join(dir, name)) : [join(dir, name)]));

const SCENARIO = process.env['P07T05_SCENARIO'];
const FRESH = 'P07T05 fresh-process OFF-everywhere scenario';

/** A production environment that passes every other rule (CFG-X1, CFG-X2, CFG-X7), so only the gate is under test. */
const PROD: EnvSource = {
  NODE_ENV: 'production',
  COOKIE_SECRET: 'test-only-not-a-secret-cookie-0123456789abcdef',
  RATE_PROVIDER: 'manual',
  DATA_DIR: '/data',
};
const CONFIG_KEYS = ['adsEnabled', 'appVersion', 'buildSha', 'buildTime', 'dataDir', 'logLevel', 'nodeEnv', 'port', 'rateProvider'];
const MALFORMED = ['D-12', 'D-1', 'D-', 'D123', 'd-123', 'D-123 ', ' D-123', 'D-123\n', 'D-12a', 'D--123', 'DX-123', 'D-١٢٣', 'D-123;D-456', 'CANARY-GATE-VALUE-4711'];
const WELL_FORMED = ['D-123', 'D-001', 'D-000', 'D-0042', 'D-9999999'];

function configError(env: EnvSource): ConfigError {
  try {
    loadConfig(env);
  } catch (error) {
    expect(error).toBeInstanceOf(ConfigError);
    return error as ConfigError;
  }
  throw new Error('expected a ConfigError');
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe.skipIf(SCENARIO !== undefined)('CFG-X3 config table (ARC-CFG-7, ARC-ADS-4/7): production ∧ ADS_ENABLED=true needs a D-nnn gate reference', () => {
  it('production + true WITHOUT a reference (unset, or empty ≡ unset) → startup failure naming G-CPG, the variable and CFG-X3', () => {
    for (const env of [{ ...PROD, ADS_ENABLED: 'true' }, { ...PROD, ADS_ENABLED: 'true', ADS_GATE_APPROVAL_REF: '' }]) {
      const error = configError(env);
      expect(error.issues).toEqual([{ variable: 'ADS_GATE_APPROVAL_REF', rule: 'CFG-X3', detail: 'advertising activation gate G-CPG (Master Plan §G-CPG)' }]);
      expect(error.message).toContain('G-CPG');
      expect(error.message).toContain('ADS_GATE_APPROVAL_REF');
      expect(error.message).toContain('CFG-X3');
    }
  });

  it.each(MALFORMED)('production + true with a malformed reference %j → failure naming G-CPG, never echoing the value (ARC-CFG-2)', (ref) => {
    const error = configError({ ...PROD, ADS_ENABLED: 'true', ADS_GATE_APPROVAL_REF: ref });
    expect(error.issues).toEqual([
      { variable: 'ADS_GATE_APPROVAL_REF', rule: 'ADS_GATE_APPROVAL_REF_FORMAT', detail: 'advertising activation gate G-CPG (Master Plan §G-CPG)' },
    ]);
    expect(error.message).toContain('G-CPG');
    if (ref.trim().length > 4) expect(error.message).not.toContain(ref.trim());
  });

  it.each(WELL_FORMED)('production + true with the well-formed reference %j → passes; ads ON; Config shape unchanged', (ref) => {
    const config = loadConfig({ ...PROD, ADS_ENABLED: 'true', ADS_GATE_APPROVAL_REF: ref });
    expect(config.adsEnabled).toBe(true);
    expect(Object.keys(config).sort()).toEqual(CONFIG_KEYS);
    expect(JSON.stringify(config)).not.toContain(ref); // validate-only: the reference is never carried in Config
  });

  it.each(['development', 'test'] as const)('%s + true → passes without any reference (the gate is production-only)', (nodeEnv) => {
    for (const env of [{ NODE_ENV: nodeEnv, ADS_ENABLED: 'true' }, { NODE_ENV: nodeEnv, ADS_ENABLED: 'true', ADS_GATE_APPROVAL_REF: '' }]) {
      const config = loadConfig(env);
      expect(config.adsEnabled).toBe(true);
      expect(config.nodeEnv).toBe(nodeEnv);
      expect(Object.keys(config).sort()).toEqual(CONFIG_KEYS);
    }
    expect(loadConfig({ NODE_ENV: nodeEnv, ADS_ENABLED: 'true', ADS_GATE_APPROVAL_REF: 'D-123' }).adsEnabled).toBe(true);
  });

  it('defaults → ads OFF in every mode, and production without ADS_ENABLED=true needs no reference', () => {
    expect(loadConfig({}).adsEnabled).toBe(false);
    for (const nodeEnv of ['development', 'test']) expect(loadConfig({ NODE_ENV: nodeEnv }).adsEnabled).toBe(false);
    expect(loadConfig(PROD).adsEnabled).toBe(false);
    expect(loadConfig({ ...PROD, ADS_ENABLED: 'false' }).adsEnabled).toBe(false);
    expect(loadConfig({ ...PROD, ADS_GATE_APPROVAL_REF: '' }).adsEnabled).toBe(false);
  });

  it('the reference never enables ads by itself (ARC-ADS-7): set without ADS_ENABLED=true it is validated and ads stay OFF', () => {
    for (const env of [{ ...PROD, ADS_GATE_APPROVAL_REF: 'D-123' }, { ...PROD, ADS_ENABLED: 'false', ADS_GATE_APPROVAL_REF: 'D-123' }, { ADS_GATE_APPROVAL_REF: 'D-123' }]) {
      expect(loadConfig(env).adsEnabled).toBe(false);
      expect(readAdsEnabled(env)).toBe(false);
    }
  });

  it('validated whenever non-empty, in every mode: a malformed value fails even with ads OFF', () => {
    for (const env of [{ ADS_GATE_APPROVAL_REF: 'D-12' }, { NODE_ENV: 'test', ADS_ENABLED: 'true', ADS_GATE_APPROVAL_REF: 'x' }, { ...PROD, ADS_GATE_APPROVAL_REF: 'D12' }]) {
      expect(configError(env).issues).toEqual([
        { variable: 'ADS_GATE_APPROVAL_REF', rule: 'ADS_GATE_APPROVAL_REF_FORMAT', detail: 'advertising activation gate G-CPG (Master Plan §G-CPG)' },
      ]);
    }
  });

  it('startup (loadConfigOrExit) writes ONE redacted line naming G-CPG and exits 1 before anything is served (ARC-CFG-1/2)', () => {
    for (const ref of [undefined, 'CANARY-GATE-VALUE-4711']) {
      const lines: string[] = [];
      const exit = vi.fn<(code: number) => never>((code) => {
        throw new Error(`exit ${code}`);
      });
      const env = ref === undefined ? { ...PROD, ADS_ENABLED: 'true' } : { ...PROD, ADS_ENABLED: 'true', ADS_GATE_APPROVAL_REF: ref };
      expect(() => loadConfigOrExit(env, { writeError: (line) => lines.push(line), exit })).toThrow('exit 1');
      expect(exit).toHaveBeenCalledWith(1);
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain('G-CPG');
      expect(lines[0]).not.toContain('CANARY');
    }
  });
});

describe.skipIf(SCENARIO !== undefined)('CFG-X3 through the real pre-Next launcher (preflight.mts, the single startup validation)', () => {
  function launch(env: Record<string, string>) {
    const base: Record<string, string> = {};
    for (const key of ['PATH', 'HOME', 'TMPDIR', 'LANG']) if (process.env[key] !== undefined) base[key] = process.env[key]!;
    return spawnSync(process.execPath, ['src/server/config/preflight.mts', 'production'], { cwd: root, env: { ...base, ...env } as NodeJS.ProcessEnv, encoding: 'utf8', timeout: 30_000 });
  }
  const prodEnv = { COOKIE_SECRET: PROD['COOKIE_SECRET']!, RATE_PROVIDER: 'manual' };

  it('production + true without a reference exits 1 with one line naming G-CPG; a malformed one too; a D-nnn value starts', () => {
    const missing = launch({ ...prodEnv, ADS_ENABLED: 'true' });
    expect(missing.status).toBe(1);
    expect(JSON.parse(missing.stderr.trim())).toEqual({
      level: 'error',
      msg: 'invalid configuration',
      issues: [{ variable: 'ADS_GATE_APPROVAL_REF', rule: 'CFG-X3', detail: 'advertising activation gate G-CPG (Master Plan §G-CPG)' }],
    });
    const malformed = launch({ ...prodEnv, ADS_ENABLED: 'true', ADS_GATE_APPROVAL_REF: 'CANARY-GATE-VALUE-4711' });
    expect(malformed.status).toBe(1);
    expect(malformed.stderr).toContain('G-CPG');
    expect(malformed.stderr).not.toContain('CANARY');
    expect(launch({ ...prodEnv, ADS_ENABLED: 'true', ADS_GATE_APPROVAL_REF: 'D-123' })).toMatchObject({ status: 0, stdout: '', stderr: '' });
    expect(launch(prodEnv)).toMatchObject({ status: 0, stdout: '', stderr: '' }); // defaults: ads OFF, no reference needed
  }, 60_000);
});

describe.skipIf(SCENARIO !== undefined)('only config validation knows the gate reference; no shipped file turns ads on (Evidence grep)', () => {
  it('no source file outside src/server/config/load-config.ts names the variable or holds the D-nnn format', () => {
    const files = walk(join(root, 'src')).map((file) => relative(root, file));
    expect(files.filter((file) => /ADS_GATE_APPROVAL_REF|G-CPG/.test(read(file)))).toEqual(['src/server/config/load-config.ts']);
    expect(files.filter((file) => /D-\[0-9\]|D-\\d|\^D-/.test(read(file)))).toEqual(['src/server/config/load-config.ts']);
  });

  it('.env.example, compose.yaml and Dockerfile never set ADS_ENABLED=true and carry no approval reference value', () => {
    for (const file of ['.env.example', 'compose.yaml', 'Dockerfile']) {
      expect(read(file), file).not.toMatch(/ADS_ENABLED\s*[:=]\s*["']?true/i);
      expect(read(file), file).not.toMatch(/^[ \t-]*ADS_GATE_APPROVAL_REF[ \t]*[:=][ \t]*["']?[^\s"'#]/m);
    }
    expect(read('.env.example').match(/^ADS_[A-Z_]+=.*$/gm)).toEqual(['ADS_ENABLED=false', 'ADS_GATE_APPROVAL_REF=']);
    expect(read('compose.yaml').match(/^\s*ADS_[A-Z_]+:.*$/gm)?.map((line) => line.trim())).toEqual(['ADS_ENABLED: "false"']);
    expect(read('Dockerfile')).not.toContain('ADS_'); // the image sets nothing, so the registry default (false) applies
  });
});

describe.skipIf(SCENARIO !== undefined)('OFF everywhere under defaults: the real page, routes and network after the real startup hook (fresh process)', () => {
  /** `unset`: pure defaults; `example`: the `.env.example` ad values; `reference-only`: a well-formed reference without ADS_ENABLED. */
  it.each(['unset', 'example', 'reference-only'] as const)('startup %s: zero ad artifacts, zero slots, zero ad SQL, zero network, every ad route 404', (scenario) => {
    const dataDir = mkdtempSync(join(tmpdir(), 'sacacuenta-ads-gate-'));
    try {
      const env: NodeJS.ProcessEnv = { ...process.env, P07T05_SCENARIO: scenario, NEXT_RUNTIME: 'nodejs', DATA_DIR: dataDir, NO_COLOR: '1', FORCE_COLOR: '0' };
      for (const key of Object.keys(env)) if (/^(ADS_|RATE_PROVIDER$|VITEST|__VITEST|TINYPOOL)/.test(key)) delete env[key];
      if (scenario === 'example') Object.assign(env, { ADS_ENABLED: 'false', ADS_GATE_APPROVAL_REF: '' });
      if (scenario === 'reference-only') env['ADS_GATE_APPROVAL_REF'] = 'D-123';
      const run = spawnSync(process.execPath, [join(root, 'node_modules/vitest/vitest.mjs'), 'run', 'tests/ads/gate.test.ts', '-t', FRESH], { cwd: root, env, encoding: 'utf8', timeout: 120_000 });
      const output = `${run.stdout}${run.stderr}`;
      expect(run.status, output).toBe(0);
      expect(output, output).toMatch(/Tests\s+3 passed/);
      expect(output, output).not.toMatch(/\d+ failed/);
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  }, 150_000);
});

if (SCENARIO !== undefined) describe(FRESH, () => {
  const dataDir = process.env['DATA_DIR']!;
  const AD_TABLES = /\b(ad_slots|advertisers|campaigns|campaign_slots|creatives|ad_impressions|ad_clicks|ad_tracking_uses)\b/;
  // The disclosure label is "Publicidad" (case-sensitive: the privacy notice legitimately says "no se utiliza para publicidad").
  const AD_ARTIFACTS = /ad-slot|data-ad-|Publicidad|\/api\/ads|token=|sponsored|Anuncio propio|Imagen propia|example\.com|<img|<iframe|<script/;
  const AD_PROVIDERS = /adsense|googlesyndication|googletag|doubleclick|gtag/i;
  const spyOnSql = () => {
    const prepare = vi.spyOn(DatabaseSync.prototype, 'prepare');
    const exec = vi.spyOn(DatabaseSync.prototype, 'exec');
    return () => [...prepare.mock.calls, ...exec.mock.calls].map((call) => String(call[0]));
  };
  const rows = () => {
    const db = new DatabaseSync(join(dataDir, 'sacacuenta.sqlite'), { readOnly: true });
    try {
      return ['ad_impressions', 'ad_clicks', 'ad_tracking_uses'].map((t) => (db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get() as { n: number }).n);
    } finally {
      db.close();
    }
  };

  it('startup under these defaults validates, captures ads OFF and migrates (the reference never switches ads on)', async () => {
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    expect(process.env['ADS_ENABLED']).toBe(SCENARIO === 'example' ? 'false' : undefined);
    expect(loadConfig(process.env).adsEnabled).toBe(false);
    const { register } = await import('../../src/instrumentation');
    await register();
    expect(runtimeAdsConfig()).toEqual({ adsEnabled: false });
  });

  it('the full page (layout + home) has zero ad artifacts and zero slots, runs no ad SQL and makes no network call — with eligible creatives present', async () => {
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    // Positive control: an eligible text and image creative on the home slot, so an ON page WOULD render one.
    const repo = createAdRepository(openDatabase({ dataDir }), { ids: { newId: () => randomUUID() }, clock: { now: () => new Date() } });
    const slot = repo.createSlot({ key: 'home_rate_summary_bottom', name: 'Inicio', active: true });
    const advertiser = repo.createAdvertiser({ name: 'Anunciante', active: true });
    const campaign = repo.createCampaign({ advertiserId: advertiser.id, name: 'Campaña', status: 'ACTIVE', startsAt: '2020-01-01T00:00:00.000Z', endsAt: null, weight: 1 });
    repo.addCampaignSlot(campaign.id, slot.id);
    repo.createCreative({ campaignId: campaign.id, kind: 'TEXT', headline: 'Anuncio propio', body: null, imageUrl: null, targetUrl: 'https://example.com/propio', active: true });
    repo.createCreative({ campaignId: campaign.id, kind: 'IMAGE', headline: 'Imagen propia', body: null, imageUrl: 'https://cdn.example.com/propia.png', targetUrl: 'https://example.com/imagen', active: true });
    expect(repo.listSlotCandidates('home_rate_summary_bottom')).toHaveLength(2);
    closeDatabase();

    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const statements = spyOnSql();
    const html = renderToStaticMarkup(createElement(RootLayout, null, await RatesPage()));
    expect(html.startsWith('<html')).toBe(true);
    expect(html).toContain('class="rate-card" data-code='); // positive control: the real page rendered its content
    expect(statements().some((s) => /rate_snapshots/.test(s))).toBe(true); // positive control: the SQL spy sees the page's queries
    expect(html).not.toMatch(AD_ARTIFACTS);
    expect(html).not.toMatch(AD_PROVIDERS);
    expect(html.match(/data-ad-slot|class="ad-slot/g)).toBeNull(); // zero slots
    expect(statements().filter((s) => AD_TABLES.test(s))).toEqual([]);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(rows()).toEqual([0, 0, 0]);
  });

  it('every method of every ad route answers 404 before reading anything: no ad SQL, no network, no cookie, no redirect, nothing recorded', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const statements = spyOnSql();
    const origin = 'http://localhost:3000';
    const json = { 'Content-Type': 'application/json', Origin: origin, 'Sec-Fetch-Site': 'same-origin' };
    const responses: Response[] = [
      adsRoute.GET(),
      ...(['HEAD', 'OPTIONS', 'POST', 'PUT', 'PATCH', 'DELETE'] as const).map((m) => adsRoute[m]()),
      await impressionRoute.POST(new Request(`${origin}/api/ads/impression`, { method: 'POST', headers: json, body: JSON.stringify({ token: 'a.b' }) })),
      ...(['GET', 'HEAD', 'OPTIONS', 'PUT', 'PATCH', 'DELETE'] as const).map((m) => impressionRoute[m]()),
      await clickRoute.GET(new Request(`${origin}/api/ads/click?token=a.b`)),
      ...(['HEAD', 'OPTIONS', 'POST', 'PUT', 'PATCH', 'DELETE'] as const).map((m) => clickRoute[m]()),
    ];
    expect(responses).toHaveLength(21);
    for (const response of responses) {
      expect(response.status).toBe(404);
      expect(response.headers.get('Location')).toBeNull();
      expect(response.headers.get('Allow')).toBeNull();
      expect(response.headers.getSetCookie()).toEqual([]);
      expect((await response.json()).error.code).toBe('NOT_FOUND');
    }
    expect(statements().filter((s) => AD_TABLES.test(s))).toEqual([]);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(rows()).toEqual([0, 0, 0]);
  });
});
