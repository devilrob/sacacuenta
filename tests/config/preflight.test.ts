/** Author: Roberto Martin — www.getconnection.us */
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * The pre-Next launcher (`src/server/config/preflight.mts`) is the single startup validation. It
 * must see the process environment exactly as supplied and reuse the authoritative parser.
 */

const root = fileURLToPath(new URL('../..', import.meta.url));
const launcher = 'src/server/config/preflight.mts';

function run(env: Record<string, string | undefined>, args: string[] = []): { status: number | null; stdout: string; stderr: string } {
  const base: Record<string, string> = {};
  for (const key of ['PATH', 'HOME', 'TMPDIR', 'LANG']) {
    const value = process.env[key];
    if (value !== undefined) base[key] = value;
  }
  const result = spawnSync(process.execPath, [launcher, ...args], {
    cwd: root,
    env: { ...base, ...env } as NodeJS.ProcessEnv,
    encoding: 'utf8',
    timeout: 30_000,
  });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

describe('pre-Next launcher validates the original environment', () => {
  it('valid values (default, digits-only PORT within 1..65535) exit 0 with no output at all (no runtime warning either)', () => {
    const valid: Array<Record<string, string>> = [{}, { PORT: '3216' }, { PORT: '1' }, { PORT: '65535' }, { PORT: '3216', ADS_ENABLED: 'false' }];
    for (const env of valid) {
      expect(run(env)).toEqual({ status: 0, stdout: '', stderr: '' });
    }
  });

  it.each([
    ['3216x', 'PORT_DIGITS'],
    ['x3216', 'PORT_DIGITS'],
    ['3216.0', 'PORT_DIGITS'],
    ['+3216', 'PORT_DIGITS'],
    ['-3216', 'PORT_DIGITS'],
    ['', 'PORT_DIGITS'],
    ['0', 'PORT_RANGE'],
    ['65536', 'PORT_RANGE'],
  ])('PORT=%j is rejected with exit 1 and one redacted line naming PORT and %s', (port, rule) => {
    const result = run({ PORT: port });
    expect(result.status).toBe(1);
    expect(result.stdout).toBe('');
    expect(JSON.parse(result.stderr.trim())).toEqual({
      level: 'error',
      msg: 'invalid configuration',
      issues: [{ variable: 'PORT', rule }],
    });
    if (port.length > 2) expect(result.stderr).not.toContain(port);
  });

  it.each([
    ['APP_VERSION', 'not a version!', 'APP_VERSION_FORMAT'],
    ['APP_VERSION', '.leading-dot', 'APP_VERSION_FORMAT'],
    ['BUILD_SHA', 'ABC1234', 'BUILD_SHA_FORMAT'],
    ['BUILD_SHA', 'abc12', 'BUILD_SHA_FORMAT'],
    ['BUILD_TIME', 'yesterday', 'BUILD_TIME_FORMAT'],
    ['BUILD_TIME', '2026-02-30T00:00:00Z', 'BUILD_TIME_FORMAT'],
    ['BUILD_TIME', '2026-09-20T18:00:00+00:00', 'BUILD_TIME_FORMAT'],
  ])('%s=%j is rejected before Next with exit 1 and one redacted line naming %s', (name, value, rule) => {
    const result = run({ [name]: value });
    expect(result.status).toBe(1);
    expect(result.stdout).toBe('');
    expect(JSON.parse(result.stderr.trim())).toEqual({
      level: 'error',
      msg: 'invalid configuration',
      issues: [{ variable: name, rule }],
    });
    expect(result.stderr).not.toContain(value);
  });

  it('unset, empty and valid build metadata pass silently (empty is unset, never coerced from an invalid value)', () => {
    const valid: Array<Record<string, string>> = [
      { APP_VERSION: '', BUILD_SHA: '', BUILD_TIME: '' },
      { APP_VERSION: 'unknown', BUILD_SHA: 'unknown', BUILD_TIME: 'unknown' },
      { APP_VERSION: '0.0.0-dev', BUILD_SHA: 'abc1234', BUILD_TIME: '2026-09-20T18:00:00Z' },
    ];
    for (const env of valid) expect(run(env)).toEqual({ status: 0, stdout: '', stderr: '' });
  });

  it('argument = the NODE_ENV Next applies when unset: `production` makes a relative DATA_DIR fail (CFG-X7)', () => {
    // CFG-X1 comes first in production, so a compliant (fake) secret keeps this test about CFG-X7.
    const relative = { DATA_DIR: './data-elsewhere', COOKIE_SECRET: 'test-only-not-a-secret-cookie-0123456789abcdef', RATE_PROVIDER: 'manual' };
    expect(run(relative).status).toBe(0);
    expect(run(relative, ['development']).status).toBe(0);
    const result = run(relative, ['production']);
    expect(result.status).toBe(1);
    expect(JSON.parse(result.stderr.trim()).issues).toEqual([{ variable: 'DATA_DIR', rule: 'CFG-X7' }]);
  });

  it('enforces RATE_PROVIDER restrictions before Next starts', () => {
    for (const [env, expected] of [
      [{ NODE_ENV: 'production', COOKIE_SECRET: 'test-only-not-a-secret-cookie-0123456789abcdef' }, { variable: 'RATE_PROVIDER', rule: 'CFG-X2' }],
      [{ RATE_PROVIDER: 'eltoque' }, { variable: 'ELTOQUE_API_TOKEN', rule: 'CFG-X4' }],
    ] as const) {
      const result = run(env);
      expect(result.status).toBe(1);
      expect(JSON.parse(result.stderr.trim()).issues).toEqual([expected]);
    }
    expect(run({ RATE_PROVIDER: 'eltoque', ELTOQUE_API_TOKEN: 'test-only-not-a-secret-eltoque-token' }).status).toBe(0);
  });

  it('a NODE_ENV that is set is validated as supplied and wins over the argument, even when empty', () => {
    expect(run({ NODE_ENV: 'development', DATA_DIR: './x' }, ['production']).status).toBe(0);
    for (const nodeEnv of ['', 'staging']) {
      const result = run({ NODE_ENV: nodeEnv }, ['production']);
      expect(result.status).toBe(1);
      expect(JSON.parse(result.stderr.trim()).issues).toEqual([{ variable: 'NODE_ENV', rule: 'NODE_ENV_ENUM' }]);
    }
  });
});
