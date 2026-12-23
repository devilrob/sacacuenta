/** Author: Roberto Martin — www.getconnection.us */
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { ConfigError, getCookieSecret, loadConfig, readTrustProxy, type ConfigIssue, type EnvSource } from '../../src/server/config';

/**
 * `COOKIE_SECRET` and `TRUST_PROXY` (ARC-CFG-1/2/6/7/9, CFG-X1, ARC-ID-9, ARC-SEC-11). Registry row: `COOKIE_SECRET`
 * secret, E≡U, >= 32 BYTES of UTF-8, not starting `REPLACE_`, required in production (CFG-X1); non-production unset yields a
 * per-process random 32-byte secret. Every value below is a visibly fake test value.
 */

const root = fileURLToPath(new URL('../..', import.meta.url));
const CANARY = 'canary-9f3a7c1e-not-a-secret';
const GOOD = 'test-only-not-a-secret-cookie-0123456789abcdef'; // 46 bytes
const EXACT_32 = 'a'.repeat(32);
const PRODUCTION: EnvSource = { NODE_ENV: 'production', DATA_DIR: '/data', RATE_PROVIDER: 'manual' };

function issuesOf(env: EnvSource): readonly ConfigIssue[] {
  try {
    loadConfig(env);
  } catch (error) {
    expect(error).toBeInstanceOf(ConfigError);
    return (error as ConfigError).issues;
  }
  throw new Error('expected loadConfig to throw');
}

describe('CFG-X1: production requires COOKIE_SECRET (ARC-CFG-7)', () => {
  it('missing, or empty (E≡U), fails naming the variable and rule CFG-X1 and nothing else', () => {
    expect(issuesOf(PRODUCTION)).toEqual([{ variable: 'COOKIE_SECRET', rule: 'CFG-X1' }]);
    expect(issuesOf({ ...PRODUCTION, COOKIE_SECRET: '' })).toEqual([{ variable: 'COOKIE_SECRET', rule: 'CFG-X1' }]);
  });

  it('a valid secret passes (the exact minimum of 32 bytes included)', () => {
    expect(loadConfig({ ...PRODUCTION, COOKIE_SECRET: GOOD }).nodeEnv).toBe('production');
    expect(loadConfig({ ...PRODUCTION, COOKIE_SECRET: EXACT_32 }).nodeEnv).toBe('production');
  });

  it('the minimum is 32 BYTES of UTF-8 — not characters and not a decoded key length', () => {
    expect(issuesOf({ ...PRODUCTION, COOKIE_SECRET: 'a'.repeat(31) })).toEqual([{ variable: 'COOKIE_SECRET', rule: 'COOKIE_SECRET_MIN_BYTES' }]);
    expect(issuesOf({ ...PRODUCTION, COOKIE_SECRET: `${'é'.repeat(15)}a` })).toEqual([{ variable: 'COOKIE_SECRET', rule: 'COOKIE_SECRET_MIN_BYTES' }]); // 16 characters, 31 bytes
    expect(loadConfig({ ...PRODUCTION, COOKIE_SECRET: 'é'.repeat(16) }).nodeEnv).toBe('production'); // 16 characters, exactly 32 bytes
    expect(loadConfig({ ...PRODUCTION, COOKIE_SECRET: 'QUJD'.repeat(8) }).nodeEnv).toBe('production'); // 32 base64 characters are taken as text: 32 bytes
  });

  it('ARC-CFG-9: a value starting REPLACE_ is rejected as a placeholder, whatever its length', () => {
    expect(issuesOf({ ...PRODUCTION, COOKIE_SECRET: 'REPLACE_ME' })).toEqual([{ variable: 'COOKIE_SECRET', rule: 'COOKIE_SECRET_PLACEHOLDER' }]);
    expect(issuesOf({ ...PRODUCTION, COOKIE_SECRET: `REPLACE_${'x'.repeat(60)}` })).toEqual([{ variable: 'COOKIE_SECRET', rule: 'COOKIE_SECRET_PLACEHOLDER' }]);
    expect(issuesOf({ NODE_ENV: 'development', COOKIE_SECRET: 'REPLACE_ME' })).toEqual([{ variable: 'COOKIE_SECRET', rule: 'COOKIE_SECRET_PLACEHOLDER' }]);
  });

  it('per-variable rules come first (an invalid PORT wins), and CFG-X1 is evaluated before CFG-X7', () => {
    expect(issuesOf({ ...PRODUCTION, PORT: 'nope' })).toEqual([{ variable: 'PORT', rule: 'PORT_DIGITS' }]);
    expect(issuesOf({ NODE_ENV: 'production', DATA_DIR: 'relative', RATE_PROVIDER: 'manual' })).toEqual([{ variable: 'COOKIE_SECRET', rule: 'CFG-X1' }]);
    expect(issuesOf({ NODE_ENV: 'production', DATA_DIR: 'relative', COOKIE_SECRET: GOOD, RATE_PROVIDER: 'manual' })).toEqual([{ variable: 'DATA_DIR', rule: 'CFG-X7' }]);
  });
});

describe('non-production behaviour (registry: unset → per-process random secret)', () => {
  it.each(['development', 'test'])('%s: an unset or empty COOKIE_SECRET is accepted (no production requirement)', (nodeEnv) => {
    expect(loadConfig({ NODE_ENV: nodeEnv }).nodeEnv).toBe(nodeEnv);
    expect(loadConfig({ NODE_ENV: nodeEnv, COOKIE_SECRET: '' }).nodeEnv).toBe(nodeEnv);
    expect(loadConfig({}).nodeEnv).toBe('development');
  });

  it('a value that IS supplied is validated in every environment (too short fails even in development)', () => {
    expect(loadConfig({ NODE_ENV: 'development', COOKIE_SECRET: GOOD }).nodeEnv).toBe('development');
    expect(issuesOf({ NODE_ENV: 'development', COOKIE_SECRET: 'too-short' })).toEqual([{ variable: 'COOKIE_SECRET', rule: 'COOKIE_SECRET_MIN_BYTES' }]);
    expect(issuesOf({ NODE_ENV: 'test', COOKIE_SECRET: 'too-short' })).toEqual([{ variable: 'COOKIE_SECRET', rule: 'COOKIE_SECRET_MIN_BYTES' }]);
  });

  it('getCookieSecret: the configured value as is; otherwise ONE random 32-byte secret per process (stable, never the same as a constant)', () => {
    expect(getCookieSecret({ NODE_ENV: 'production', COOKIE_SECRET: GOOD })).toBe(GOOD);
    const first = getCookieSecret({ NODE_ENV: 'development' });
    const second = getCookieSecret({ NODE_ENV: 'test', COOKIE_SECRET: '' });
    expect(second).toBe(first); // one per process
    expect(first).toMatch(/^[A-Za-z0-9_-]{43}$/); // 32 random bytes, base64url
    expect(Buffer.from(first, 'base64url')).toHaveLength(32);
    expect(first).not.toBe(GOOD);
  });

  it('getCookieSecret never falls back silently in production: an unset secret is an error that names no value', () => {
    expect(() => getCookieSecret({ NODE_ENV: 'production' })).toThrow('COOKIE_SECRET is required in production');
    expect(() => getCookieSecret({ NODE_ENV: 'production', COOKIE_SECRET: '' })).toThrow(/required/);
  });
});

describe('TRUST_PROXY (ARC-SEC-11, registry: true|false, default false)', () => {
  it('accepts exactly `true` and `false`; unset is false; anything else, the empty string included, is an error', () => {
    expect(loadConfig({ TRUST_PROXY: 'true' }).nodeEnv).toBe('development');
    expect(loadConfig({ TRUST_PROXY: 'false' }).nodeEnv).toBe('development');
    expect(loadConfig({}).nodeEnv).toBe('development');
    for (const value of ['', '1', '0', 'TRUE', 'True', 'yes', 'on', ' true']) {
      expect(issuesOf({ TRUST_PROXY: value }), JSON.stringify(value)).toEqual([{ variable: 'TRUST_PROXY', rule: 'TRUST_PROXY_BOOLEAN' }]);
    }
  });

  it('readTrustProxy is true only for the exact value `true`', () => {
    expect(readTrustProxy({ TRUST_PROXY: 'true' })).toBe(true);
    for (const env of [{}, { TRUST_PROXY: 'false' }, { TRUST_PROXY: 'TRUE' }, { TRUST_PROXY: '' }]) expect(readTrustProxy(env)).toBe(false);
  });
});

describe('secret safety: no error ever echoes the secret (ARC-CFG-2, ARC-SEC-4)', () => {
  it.each<[string, EnvSource]>([
    ['short', { NODE_ENV: 'production', COOKIE_SECRET: CANARY, RATE_PROVIDER: 'manual' }],
    ['placeholder', { NODE_ENV: 'development', COOKIE_SECRET: `REPLACE_${CANARY}` }],
    ['other variable invalid while a secret is set', { NODE_ENV: 'production', COOKIE_SECRET: `${CANARY}-${'x'.repeat(40)}`, PORT: 'nope', RATE_PROVIDER: 'manual' }],
    ['CFG-X7 with a valid secret', { NODE_ENV: 'production', COOKIE_SECRET: `${CANARY}-${'x'.repeat(40)}`, DATA_DIR: 'relative', RATE_PROVIDER: 'manual' }],
  ])('%s', (_label, env) => {
    let caught: unknown;
    try {
      loadConfig(env);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ConfigError);
    const error = caught as ConfigError;
    for (const rendered of [error.message, JSON.stringify(error.issues), String(error), error.stack ?? '']) expect(rendered).not.toContain(CANARY);
  });
});

describe('production fail-fast in the real launcher (`preflight.mts production`, run by `npm start`) — ARC-CFG-1', () => {
  function launch(env: Record<string, string>): { status: number | null; stdout: string; stderr: string } {
    const base: Record<string, string> = { RATE_PROVIDER: 'manual' };
    for (const key of ['PATH', 'HOME', 'TMPDIR', 'LANG']) {
      const value = process.env[key];
      if (value !== undefined) base[key] = value;
    }
    const result = spawnSync(process.execPath, ['src/server/config/preflight.mts', 'production'], { cwd: root, env: { ...base, ...env } as NodeJS.ProcessEnv, encoding: 'utf8', timeout: 30_000 });
    return { status: result.status, stdout: result.stdout, stderr: result.stderr };
  }

  it('missing or empty COOKIE_SECRET: exit 1, one redacted line naming COOKIE_SECRET and CFG-X1, Next never launched', () => {
    const cases: Array<Record<string, string>> = [{}, { COOKIE_SECRET: '' }];
    for (const env of cases) {
      const result = launch(env);
      expect(result.status).toBe(1);
      expect(result.stdout).toBe('');
      expect(JSON.parse(result.stderr.trim())).toEqual({ level: 'error', msg: 'invalid configuration', issues: [{ variable: 'COOKIE_SECRET', rule: 'CFG-X1' }] });
    }
  });

  it('short or placeholder COOKIE_SECRET: exit 1 naming the rule, and the value never appears in the output', () => {
    const short = launch({ COOKIE_SECRET: CANARY });
    expect(short.status).toBe(1);
    expect(JSON.parse(short.stderr.trim()).issues).toEqual([{ variable: 'COOKIE_SECRET', rule: 'COOKIE_SECRET_MIN_BYTES' }]);
    expect(short.stderr + short.stdout).not.toContain(CANARY);
    const placeholder = launch({ COOKIE_SECRET: 'REPLACE_ME' });
    expect(placeholder.status).toBe(1);
    expect(JSON.parse(placeholder.stderr.trim()).issues).toEqual([{ variable: 'COOKIE_SECRET', rule: 'COOKIE_SECRET_PLACEHOLDER' }]);
  });

  it('a valid COOKIE_SECRET: exit 0 and no output at all (the secret is never printed)', () => {
    expect(launch({ COOKIE_SECRET: GOOD })).toEqual({ status: 0, stdout: '', stderr: '' });
    expect(launch({ COOKIE_SECRET: GOOD, TRUST_PROXY: 'true' })).toEqual({ status: 0, stdout: '', stderr: '' });
    const bad = launch({ COOKIE_SECRET: GOOD, TRUST_PROXY: 'maybe' });
    expect(bad.status).toBe(1);
    expect(JSON.parse(bad.stderr.trim()).issues).toEqual([{ variable: 'TRUST_PROXY', rule: 'TRUST_PROXY_BOOLEAN' }]);
    expect(bad.stderr).not.toContain(GOOD);
  });
});
