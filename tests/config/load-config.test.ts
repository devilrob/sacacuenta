/** Author: Roberto Martin — www.getconnection.us */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { ConfigError, loadConfig, type ConfigIssue, type EnvSource } from '../../src/server/config';

const CANARY = 'canary-9f3a7c1e-not-a-secret';
/** / CFG-X1: production configurations must carry a compliant (>= 32 bytes) COOKIE_SECRET; this fake value is used only to keep the P01 assertions about OTHER rules meaningful. */
const COOKIE = 'test-only-not-a-secret-cookie-0123456789abcdef';

function issuesOf(env: EnvSource): readonly ConfigIssue[] {
  try {
    loadConfig(env);
  } catch (error) {
    expect(error).toBeInstanceOf(ConfigError);
    return (error as ConfigError).issues;
  }
  throw new Error('expected loadConfig to throw');
}

describe('loadConfig defaults and valid values (ARC-CFG-3, ARC-CFG-6)', () => {
  it('an empty environment yields the registry defaults', () => {
    expect(loadConfig({})).toEqual({
      nodeEnv: 'development',
      port: 3000,
      dataDir: './data',
      logLevel: 'info',
      appVersion: 'unknown',
      buildSha: 'unknown',
      buildTime: 'unknown',
      adsEnabled: false,
      rateProvider: 'mock',
    });
  });

  it('production defaults DATA_DIR to the image path /data', () => {
    expect(loadConfig({ NODE_ENV: 'production', COOKIE_SECRET: COOKIE, RATE_PROVIDER: 'manual' }).dataDir).toBe('/data');
  });

  it.each([
    ['NODE_ENV', 'development', 'nodeEnv', 'development'],
    ['NODE_ENV', 'test', 'nodeEnv', 'test'],
    ['NODE_ENV', 'production', 'nodeEnv', 'production'],
    ['PORT', '1', 'port', 1],
    ['PORT', '8080', 'port', 8080],
    ['PORT', '65535', 'port', 65535],
    ['DATA_DIR', '/var/lib/sacacuenta', 'dataDir', '/var/lib/sacacuenta'],
    ['DATA_DIR', 'relative/dir', 'dataDir', 'relative/dir'],
    ['LOG_LEVEL', 'debug', 'logLevel', 'debug'],
    ['LOG_LEVEL', 'info', 'logLevel', 'info'],
    ['LOG_LEVEL', 'warn', 'logLevel', 'warn'],
    ['LOG_LEVEL', 'error', 'logLevel', 'error'],
    ['ADS_ENABLED', 'true', 'adsEnabled', true],
    ['ADS_ENABLED', 'false', 'adsEnabled', false],
    ['RATE_PROVIDER', 'mock', 'rateProvider', 'mock'],
    ['RATE_PROVIDER', 'manual', 'rateProvider', 'manual'],
  ])('%s=%j is valid', (name, value, key, expected) => {
    // CFG-X1: the one production row needs its (otherwise irrelevant) compliant secret; every other row is unchanged.
    const env = name === 'NODE_ENV' && value === 'production' ? { [name]: value, COOKIE_SECRET: COOKIE, RATE_PROVIDER: 'manual' } : { [name]: value };
    expect(loadConfig(env)[key as keyof ReturnType<typeof loadConfig>]).toBe(expected);
  });
});

describe('loadConfig invalid values (ARC-CFG-6): rule IDs name the variable, never the value', () => {
  it.each([
    ['NODE_ENV', '', 'NODE_ENV_ENUM'],
    ['NODE_ENV', 'prod', 'NODE_ENV_ENUM'],
    ['NODE_ENV', 'Production', 'NODE_ENV_ENUM'],
    ['PORT', '', 'PORT_DIGITS'],
    ['PORT', 'abc', 'PORT_DIGITS'],
    ['PORT', '-1', 'PORT_DIGITS'],
    ['PORT', '+80', 'PORT_DIGITS'],
    ['PORT', '8e2', 'PORT_DIGITS'],
    ['PORT', '80.0', 'PORT_DIGITS'],
    ['PORT', ' 80', 'PORT_DIGITS'],
    ['PORT', '80 ', 'PORT_DIGITS'],
    ['PORT', '80\n', 'PORT_DIGITS'],
    ['PORT', '1,000', 'PORT_DIGITS'],
    ['PORT', '0', 'PORT_RANGE'],
    ['PORT', '65536', 'PORT_RANGE'],
    ['PORT', '9'.repeat(400), 'PORT_RANGE'],
    ['DATA_DIR', '', 'DATA_DIR_NON_EMPTY'],
    ['DATA_DIR', 'a\0b', 'DATA_DIR_NO_NUL'],
    ['LOG_LEVEL', '', 'LOG_LEVEL_ENUM'],
    ['LOG_LEVEL', 'INFO', 'LOG_LEVEL_ENUM'],
    ['LOG_LEVEL', 'trace', 'LOG_LEVEL_ENUM'],
    ['ADS_ENABLED', '', 'ADS_ENABLED_BOOLEAN'],
    ['ADS_ENABLED', '1', 'ADS_ENABLED_BOOLEAN'],
    ['ADS_ENABLED', '0', 'ADS_ENABLED_BOOLEAN'],
    ['ADS_ENABLED', 'TRUE', 'ADS_ENABLED_BOOLEAN'],
    ['ADS_ENABLED', 'True', 'ADS_ENABLED_BOOLEAN'],
    ['ADS_ENABLED', 'yes', 'ADS_ENABLED_BOOLEAN'],
    ['ADS_ENABLED', ' true', 'ADS_ENABLED_BOOLEAN'],
    ['RATE_PROVIDER', '', 'RATE_PROVIDER_ENUM'],
    ['RATE_PROVIDER', 'MOCK', 'RATE_PROVIDER_ENUM'],
    ['RATE_PROVIDER', 'mock ', 'RATE_PROVIDER_ENUM'],
    ['RATE_PROVIDER', 'unknown', 'RATE_PROVIDER_ENUM'],
  ])('%s=%j is rejected with rule %s', (name, value, rule) => {
    expect(issuesOf({ [name]: value })).toEqual([{ variable: name, rule }]);
  });

  it('reports every per-variable issue in registry order', () => {
    const issues = issuesOf({
      ADS_ENABLED: 'yes',
      BUILD_TIME: 'q',
      BUILD_SHA: 'q',
      APP_VERSION: '!',
      LOG_LEVEL: 'x',
      PORT: 'y',
      NODE_ENV: 'z',
    });
    expect(issues.map((i) => i.variable)).toEqual([
      'NODE_ENV',
      'PORT',
      'LOG_LEVEL',
      'APP_VERSION',
      'BUILD_SHA',
      'BUILD_TIME',
      'ADS_ENABLED',
    ]);
  });
});

describe('RATE_PROVIDER (ARC-CFG-3, CFG-X2)', () => {
  it('defaults to mock outside production, rejects mock or an unset value in production, and allows manual', () => {
    expect(loadConfig({}).rateProvider).toBe('mock');
    expect(issuesOf({ NODE_ENV: 'production', COOKIE_SECRET: COOKIE })).toEqual([{ variable: 'RATE_PROVIDER', rule: 'CFG-X2' }]);
    expect(issuesOf({ NODE_ENV: 'production', COOKIE_SECRET: COOKIE, RATE_PROVIDER: 'mock' })).toEqual([{ variable: 'RATE_PROVIDER', rule: 'CFG-X2' }]);
    expect(loadConfig({ NODE_ENV: 'production', COOKIE_SECRET: COOKIE, RATE_PROVIDER: 'manual' }).rateProvider).toBe('manual');
  });

  it('Accepts eltoque only with ELTOQUE_API_TOKEN (CFG-X4) without echoing an environment input', () => {
    expect(issuesOf({ RATE_PROVIDER: 'eltoque' })).toEqual([{ variable: 'ELTOQUE_API_TOKEN', rule: 'CFG-X4' }]);
    expect(() => loadConfig({ RATE_PROVIDER: 'eltoque' })).toThrow('CFG-X4');
    expect(loadConfig({ RATE_PROVIDER: 'eltoque', ELTOQUE_API_TOKEN: 'test-only-not-a-secret-eltoque-token' }).rateProvider).toBe('eltoque');
    expect(loadConfig({ NODE_ENV: 'production', COOKIE_SECRET: COOKIE, RATE_PROVIDER: 'eltoque', ELTOQUE_API_TOKEN: 'test-only-not-a-secret-eltoque-token' }).rateProvider).toBe('eltoque');
  });
});

describe('ADS_ENABLED stays OFF unless exactly `true` (ARC-ADS-1, ARC-CFG-3)', () => {
  it('unset yields false', () => {
    expect(loadConfig({}).adsEnabled).toBe(false);
    expect(loadConfig({ NODE_ENV: 'production', COOKIE_SECRET: COOKIE, RATE_PROVIDER: 'manual' }).adsEnabled).toBe(false);
  });

  it.each(['', '1', 'TRUE', 'yes'])('the value %j is rejected, never coerced to true', (value) => {
    expect(() => loadConfig({ ADS_ENABLED: value })).toThrow(ConfigError);
  });
});

describe('Build metadata: APP_VERSION, BUILD_SHA, BUILD_TIME (ARC-CFG-6 E≡U)', () => {
  const rows = [
    { name: 'APP_VERSION', key: 'appVersion', rule: 'APP_VERSION_FORMAT' },
    { name: 'BUILD_SHA', key: 'buildSha', rule: 'BUILD_SHA_FORMAT' },
    { name: 'BUILD_TIME', key: 'buildTime', rule: 'BUILD_TIME_FORMAT' },
  ] as const;

  it.each(rows)('$name: unset yields `unknown`', ({ key }) => {
    expect(loadConfig({})[key]).toBe('unknown');
  });

  it.each(rows)('$name: the empty string is treated as unset (E≡U), never an error', ({ name, key }) => {
    expect(loadConfig({ [name]: '' })[key]).toBe('unknown');
  });

  it.each(rows)('$name: the literal `unknown` is valid', ({ name, key }) => {
    expect(loadConfig({ [name]: 'unknown' })[key]).toBe('unknown');
  });

  it.each([
    ['APP_VERSION', '0.0.0-dev', 'appVersion'],
    ['APP_VERSION', '1.2.3', 'appVersion'],
    ['APP_VERSION', 'v1.2.3+build_5', 'appVersion'],
    ['APP_VERSION', '9', 'appVersion'],
    ['APP_VERSION', `a${'b'.repeat(63)}`, 'appVersion'],
    ['BUILD_SHA', 'abc1234', 'buildSha'],
    ['BUILD_SHA', '0123456789abcdef0123456789abcdef01234567', 'buildSha'],
    ['BUILD_TIME', '2026-09-20T18:00:00Z', 'buildTime'],
    ['BUILD_TIME', '2026-09-20T18:00:00.123Z', 'buildTime'],
    ['BUILD_TIME', '2026-09-20T18:00:00.123456789Z', 'buildTime'],
    ['BUILD_TIME', '2028-02-29T23:59:59Z', 'buildTime'],
    ['BUILD_TIME', '2026-12-31T00:00:00Z', 'buildTime'],
  ] as const)('%s=%j is accepted verbatim', (name, value, key) => {
    expect(loadConfig({ [name]: value })[key]).toBe(value);
  });

  it.each([
    ['APP_VERSION', ' 1.2.3'],
    ['APP_VERSION', '1.2.3 '],
    ['APP_VERSION', '1.2.3\n'],
    ['APP_VERSION', '.1.2'],
    ['APP_VERSION', '-1'],
    ['APP_VERSION', '1 2'],
    ['APP_VERSION', '1.2/3'],
    ['APP_VERSION', 'ünï'],
    ['APP_VERSION', `a${'b'.repeat(64)}`],
    ['APP_VERSION', 'UNKNOWN!'],
    ['BUILD_SHA', 'abc123'],
    ['BUILD_SHA', 'ABC1234'],
    ['BUILD_SHA', 'abc123g'],
    ['BUILD_SHA', 'a'.repeat(41)],
    ['BUILD_SHA', 'abc1234\n'],
    ['BUILD_SHA', 'Unknown'],
    ['BUILD_TIME', 'yesterday'],
    ['BUILD_TIME', '2026-09-20'],
    ['BUILD_TIME', '2026-09-20T18:00Z'],
    ['BUILD_TIME', '2026-09-20T18:00:00'],
    ['BUILD_TIME', '2026-09-20T18:00:00+00:00'],
    ['BUILD_TIME', '2026-09-20T18:00:00z'],
    ['BUILD_TIME', '2026-09-20 18:00:00Z'],
    ['BUILD_TIME', '2026-09-20T18:00:00.Z'],
    ['BUILD_TIME', '2026-09-20T18:00:00.1234567890Z'],
    ['BUILD_TIME', ' 2026-09-20T18:00:00Z'],
    ['BUILD_TIME', '2026-09-20T18:00:00Z\n'],
    ['BUILD_TIME', '2026-13-01T00:00:00Z'],
    ['BUILD_TIME', '2026-00-10T00:00:00Z'],
    ['BUILD_TIME', '2026-02-30T00:00:00Z'],
    ['BUILD_TIME', '2027-02-29T00:00:00Z'],
    ['BUILD_TIME', '2100-02-29T00:00:00Z'],
    ['BUILD_TIME', '2026-04-31T00:00:00Z'],
    ['BUILD_TIME', '2026-09-00T00:00:00Z'],
    ['BUILD_TIME', '2026-09-20T24:00:00Z'],
    ['BUILD_TIME', '2026-09-20T18:60:00Z'],
    ['BUILD_TIME', '2026-09-20T18:00:60Z'],
  ])('%s=%j is rejected (never coerced to `unknown`)', (name, value) => {
    const rule = rows.find((r) => r.name === name)?.rule;
    expect(issuesOf({ [name]: value })).toEqual([{ variable: name, rule }]);
  });

  it('accepts a leap day in a leap year and reports each variable independently', () => {
    expect(loadConfig({ BUILD_TIME: '2000-02-29T00:00:00Z' }).buildTime).toBe('2000-02-29T00:00:00Z');
    expect(issuesOf({ APP_VERSION: '!', BUILD_TIME: '2026-02-30T00:00:00Z' })).toEqual([
      { variable: 'APP_VERSION', rule: 'APP_VERSION_FORMAT' },
      { variable: 'BUILD_TIME', rule: 'BUILD_TIME_FORMAT' },
    ]);
  });

  it('does not change how the variables behave (an invalid build value is the only new failure)', () => {
    expect(loadConfig({ PORT: '8080', APP_VERSION: '1.0.0' }).port).toBe(8080);
    expect(issuesOf({ NODE_ENV: 'production', DATA_DIR: 'data', BUILD_SHA: 'zzz' })).toEqual([{ variable: 'BUILD_SHA', rule: 'BUILD_SHA_FORMAT' }]);
  });
});

describe('CFG-X7: NODE_ENV=production requires an absolute DATA_DIR (ARC-CFG-7)', () => {
  it('passes for an absolute path in production', () => {
    expect(loadConfig({ NODE_ENV: 'production', DATA_DIR: '/var/data', COOKIE_SECRET: COOKIE, RATE_PROVIDER: 'manual' }).dataDir).toBe('/var/data');
  });

  it('fails for a relative path in production, naming the variable and the rule', () => {
    expect(issuesOf({ NODE_ENV: 'production', DATA_DIR: 'data', COOKIE_SECRET: COOKIE, RATE_PROVIDER: 'manual' })).toEqual([{ variable: 'DATA_DIR', rule: 'CFG-X7' }]);
    expect(issuesOf({ NODE_ENV: 'production', DATA_DIR: './data', COOKIE_SECRET: COOKIE, RATE_PROVIDER: 'manual' })).toEqual([{ variable: 'DATA_DIR', rule: 'CFG-X7' }]);
  });

  it('does not apply outside production', () => {
    expect(loadConfig({ NODE_ENV: 'development', DATA_DIR: 'data' }).dataDir).toBe('data');
    expect(loadConfig({ NODE_ENV: 'test', DATA_DIR: './x' }).dataDir).toBe('./x');
  });

  it('is evaluated only after per-variable parsing (per-variable issues win)', () => {
    expect(issuesOf({ NODE_ENV: 'production', DATA_DIR: 'data', PORT: 'nope' })).toEqual([
      { variable: 'PORT', rule: 'PORT_DIGITS' },
    ]);
  });
});

describe('secret safety: errors never echo input values (ARC-CFG-2 canary)', () => {
  const cases: ReadonlyArray<readonly [string, EnvSource]> = [
    ['PORT', { PORT: `${CANARY}` }],
    ['PORT range', { PORT: '9'.repeat(30) + CANARY.length }],
    ['NODE_ENV', { NODE_ENV: CANARY }],
    ['LOG_LEVEL', { LOG_LEVEL: CANARY }],
    ['ADS_ENABLED', { ADS_ENABLED: CANARY }],
    ['DATA_DIR NUL', { DATA_DIR: `${CANARY}\0` }],
    ['APP_VERSION', { APP_VERSION: `${CANARY} !` }],
    ['BUILD_SHA', { BUILD_SHA: `${CANARY}` }],
    ['BUILD_TIME', { BUILD_TIME: `${CANARY}` }],
    ['RATE_PROVIDER', { RATE_PROVIDER: CANARY }],
    ['CFG-X7', { NODE_ENV: 'production', COOKIE_SECRET: COOKIE, DATA_DIR: `relative/${CANARY}` }],
  ];

  it.each(cases)('%s: message, issues and string form contain no input value', (_label, env) => {
    let caught: unknown;
    try {
      loadConfig(env);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ConfigError);
    const error = caught as ConfigError;
    for (const rendered of [error.message, JSON.stringify(error.issues), String(error), error.stack ?? '']) {
      expect(rendered).not.toContain(CANARY);
    }
  });

  it('the invalid-PORT canary case names PORT and its rule', () => {
    const issues = issuesOf({ PORT: CANARY });
    expect(issues).toEqual([{ variable: 'PORT', rule: 'PORT_DIGITS' }]);
  });
});

describe('purity: no side effects, no process.env access (env is passed in)', () => {
  it('ignores process.env entirely', () => {
    const before = { ...process.env };
    process.env['PORT'] = '9999';
    process.env['ADS_ENABLED'] = 'true';
    try {
      expect(loadConfig({})).toEqual({
        nodeEnv: 'development',
        port: 3000,
        dataDir: './data',
        logLevel: 'info',
        appVersion: 'unknown',
        buildSha: 'unknown',
        buildTime: 'unknown',
        adsEnabled: false,
        rateProvider: 'mock',
      });
    } finally {
      for (const key of Object.keys(process.env)) if (!(key in before)) delete process.env[key];
      Object.assign(process.env, before);
      if (before['PORT'] === undefined) delete process.env['PORT'];
      if (before['ADS_ENABLED'] === undefined) delete process.env['ADS_ENABLED'];
    }
  });

  it('does not mutate its input and returns a frozen object; calls are independent', () => {
    const env = Object.freeze({ PORT: '4000' });
    const first = loadConfig(env);
    expect(Object.isFrozen(first)).toBe(true);
    expect(env).toEqual({ PORT: '4000' });
    expect(loadConfig({ PORT: '5000' }).port).toBe(5000);
    expect(loadConfig(env).port).toBe(4000);
    expect(loadConfig({}).port).toBe(3000);
  });

  it('the module source has no process access and no I/O imports', () => {
    const source = readFileSync(fileURLToPath(new URL('../../src/server/config/load-config.ts', import.meta.url)), 'utf8');
    expect(source).not.toMatch(/process\.(env|argv|cwd|exit|stderr|stdout)/);
    expect(source).not.toMatch(/from 'node:(fs|net|http|https|child_process|os)'/);
  });
});
