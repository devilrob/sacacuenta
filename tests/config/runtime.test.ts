/** Author: Roberto Martin — www.getconnection.us */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { loadConfig, readRuntimeConfig } from '../../src/server/config';

const root = fileURLToPath(new URL('../..', import.meta.url));

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? sourceFiles(path) : [path];
  });
}

/** Code without comments, so the guards inspect what runs and not the prose that documents it. */
const code = (text: string): string => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

describe('readRuntimeConfig reads already-validated values (ARC-CFG-1: validation happens once, in the preflight)', () => {
  it('yields the registry defaults for an empty environment, using the same helpers as loadConfig', () => {
    const runtime = readRuntimeConfig({});
    const config = loadConfig({});
    expect(runtime).toEqual({
      dataDir: config.dataDir,
      appVersion: config.appVersion,
      buildSha: config.buildSha,
      buildTime: config.buildTime,
      rateProvider: config.rateProvider,
    });
    expect(runtime).toEqual({ dataDir: './data', appVersion: 'unknown', buildSha: 'unknown', buildTime: 'unknown', rateProvider: 'mock' });
  });

  it('agrees with loadConfig for accepted environments (default DATA_DIR follows NODE_ENV, E≡U applies)', () => {
    for (const env of [
      // CFG-X1: production environments carry a compliant (fake) COOKIE_SECRET so loadConfig accepts them.
      { NODE_ENV: 'production', COOKIE_SECRET: 'test-only-not-a-secret-cookie-0123456789abcdef', RATE_PROVIDER: 'manual' },
      {
        NODE_ENV: 'production',
        COOKIE_SECRET: 'test-only-not-a-secret-cookie-0123456789abcdef',
        DATA_DIR: '/var/x',
        APP_VERSION: '1.0.0',
        BUILD_SHA: 'abc1234',
        BUILD_TIME: '2026-09-20T18:00:00Z',
        RATE_PROVIDER: 'manual',
      },
      { NODE_ENV: 'development', DATA_DIR: 'rel', APP_VERSION: '', BUILD_SHA: '', BUILD_TIME: '' },
    ]) {
      const config = loadConfig(env);
      expect(readRuntimeConfig(env)).toEqual({
        dataDir: config.dataDir,
        appVersion: config.appVersion,
        buildSha: config.buildSha,
        buildTime: config.buildTime,
        rateProvider: config.rateProvider,
      });
    }
  });

  it('does not validate: it never throws and returns what the (already validated) environment holds', () => {
    expect(readRuntimeConfig({ APP_VERSION: 'not valid!' }).appVersion).toBe('not valid!');
  });

  it('returns a frozen object and ignores everything but its own five inputs', () => {
    const runtime = readRuntimeConfig({ ADS_ENABLED: 'true', PORT: '1', SOME_SECRET: 'x', RATE_PROVIDER: 'manual' });
    expect(Object.isFrozen(runtime)).toBe(true);
    expect(Object.keys(runtime).sort()).toEqual(['appVersion', 'buildSha', 'buildTime', 'dataDir', 'rateProvider']);
    expect(runtime.rateProvider).toBe('manual');
  });

  it('reads process.env only when no environment is passed', () => {
    const before = process.env['BUILD_SHA'];
    process.env['BUILD_SHA'] = 'deadbee';
    try {
      expect(readRuntimeConfig().buildSha).toBe('deadbee');
    } finally {
      if (before === undefined) delete process.env['BUILD_SHA'];
      else process.env['BUILD_SHA'] = before;
    }
  });
});

describe('one authoritative validation (ARC-CFG-1): static guards', () => {
  it('only the config module and the preflight call loadConfig / loadConfigOrExit; runtime.ts has no parser', () => {
    for (const file of sourceFiles(join(root, 'src'))) {
      const text = code(readFileSync(file, 'utf8'));
      const inConfig = file.includes('/src/server/config/');
      if (!inConfig) expect(text, file).not.toMatch(/loadConfig(OrExit)?\s*\(/);
    }
    const runtime = code(readFileSync(join(root, 'src/server/config/runtime.ts'), 'utf8'));
    expect(runtime).not.toMatch(/loadConfig|RegExp|\.test\(|\.exec\(|\/\^/);
    const preflight = code(readFileSync(join(root, 'src/server/config/preflight.mts'), 'utf8'));
    expect(preflight.match(/loadConfigOrExit\(/g)).toHaveLength(1);
  });

  it('the build-variable rules live only in load-config.ts', () => {
    for (const file of sourceFiles(join(root, 'src')).filter((f) => !f.endsWith('/load-config.ts'))) {
      expect(code(readFileSync(file, 'utf8')), file).not.toMatch(/APP_VERSION_FORMAT|BUILD_SHA_FORMAT|BUILD_TIME_FORMAT|\[0-9a-f\]\{7,40\}/);
    }
  });
});
