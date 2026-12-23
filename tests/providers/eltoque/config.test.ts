/** Author: Roberto Martin — www.getconnection.us */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { ConfigError, ELTOQUE_DEFAULT_BASE_URL, loadConfig, readEltoqueConfig, type ConfigIssue, type EnvSource } from '../../../src/server/config';
import { CANARY_TOKEN } from './helpers';

const COOKIE = 'test-only-not-a-secret-cookie-0123456789abcdef';
const root = fileURLToPath(new URL('../../..', import.meta.url));

function issuesOf(env: EnvSource): readonly ConfigIssue[] {
  try {
    loadConfig(env);
  } catch (error) {
    expect(error).toBeInstanceOf(ConfigError);
    expect((error as ConfigError).message).not.toContain(CANARY_TOKEN);
    expect(JSON.stringify((error as ConfigError).issues)).not.toContain(CANARY_TOKEN);
    return (error as ConfigError).issues;
  }
  throw new Error('expected loadConfig to throw');
}

describe('ELTOQUE_API_TOKEN (registry row, CFG-X4, ARC-CFG-2/9, ARC-SEC-12)', () => {
  it('RATE_PROVIDER=eltoque requires the token; unset and empty are the same (E≡U)', () => {
    expect(issuesOf({ RATE_PROVIDER: 'eltoque' })).toEqual([{ variable: 'ELTOQUE_API_TOKEN', rule: 'CFG-X4' }]);
    expect(issuesOf({ RATE_PROVIDER: 'eltoque', ELTOQUE_API_TOKEN: '' })).toEqual([{ variable: 'ELTOQUE_API_TOKEN', rule: 'CFG-X4' }]);
    expect(loadConfig({ RATE_PROVIDER: 'eltoque', ELTOQUE_API_TOKEN: CANARY_TOKEN }).rateProvider).toBe('eltoque');
  });

  it('is not required for mock or manual, and an empty value is accepted there', () => {
    expect(loadConfig({ RATE_PROVIDER: 'mock' }).rateProvider).toBe('mock');
    expect(loadConfig({ RATE_PROVIDER: 'manual', ELTOQUE_API_TOKEN: '' }).rateProvider).toBe('manual');
  });

  it.each([
    ['placeholder', `REPLACE_${CANARY_TOKEN}`, 'ELTOQUE_API_TOKEN_PLACEHOLDER'],
    ['space', `${CANARY_TOKEN} x`, 'ELTOQUE_API_TOKEN_CHARS'],
    ['tab', `${CANARY_TOKEN}\tx`, 'ELTOQUE_API_TOKEN_CHARS'],
    ['newline', `${CANARY_TOKEN}\n`, 'ELTOQUE_API_TOKEN_CHARS'],
    ['NUL', `${CANARY_TOKEN}\u0000`, 'ELTOQUE_API_TOKEN_CHARS'],
    ['DEL', `${CANARY_TOKEN}\u007f`, 'ELTOQUE_API_TOKEN_CHARS'],
    ['more than 4096 bytes', `${CANARY_TOKEN}${'a'.repeat(4100)}`, 'ELTOQUE_API_TOKEN_MAX_BYTES'],
    ['4097 bytes through multi-byte characters', `${'é'.repeat(2048)}a`, 'ELTOQUE_API_TOKEN_MAX_BYTES'],
  ])('rejects a %s token by rule id only, in every provider mode, without echoing the value', (_name, token, rule) => {
    for (const provider of ['mock', 'manual', 'eltoque']) {
      expect(issuesOf({ RATE_PROVIDER: provider, ELTOQUE_API_TOKEN: token })).toEqual([{ variable: 'ELTOQUE_API_TOKEN', rule }]);
    }
  });

  it('accepts exactly 4096 bytes', () => {
    expect(loadConfig({ RATE_PROVIDER: 'eltoque', ELTOQUE_API_TOKEN: 'a'.repeat(4096) }).rateProvider).toBe('eltoque');
  });

  it('production accepts eltoque with a token and still needs COOKIE_SECRET first (CFG-X1)', () => {
    expect(issuesOf({ NODE_ENV: 'production', RATE_PROVIDER: 'eltoque', ELTOQUE_API_TOKEN: CANARY_TOKEN })).toEqual([{ variable: 'COOKIE_SECRET', rule: 'CFG-X1' }]);
    expect(loadConfig({ NODE_ENV: 'production', COOKIE_SECRET: COOKIE, RATE_PROVIDER: 'eltoque', ELTOQUE_API_TOKEN: CANARY_TOKEN }).rateProvider).toBe('eltoque');
  });

  it('the Config shape is unchanged: no token or URL is copied into it', () => {
    const config = loadConfig({ RATE_PROVIDER: 'eltoque', ELTOQUE_API_TOKEN: CANARY_TOKEN, ELTOQUE_BASE_URL: 'https://example.test' });
    expect(JSON.stringify(config)).not.toContain(CANARY_TOKEN);
    expect(Object.keys(config).sort()).toEqual(['adsEnabled', 'appVersion', 'buildSha', 'buildTime', 'dataDir', 'logLevel', 'nodeEnv', 'port', 'rateProvider']);
  });
});

describe('ELTOQUE_BASE_URL (registry row, CFG-X4)', () => {
  it('defaults to the host recorded in the contract and is never required', () => {
    expect(ELTOQUE_DEFAULT_BASE_URL).toBe('https://tasas.eltoque.com');
    expect(readEltoqueConfig({}).baseUrl).toBe('https://tasas.eltoque.com');
    expect(readEltoqueConfig({ ELTOQUE_BASE_URL: '' }).baseUrl).toBe('https://tasas.eltoque.com');
    expect(loadConfig({ RATE_PROVIDER: 'eltoque', ELTOQUE_API_TOKEN: CANARY_TOKEN }).rateProvider).toBe('eltoque');
  });

  it.each(['https://tasas.eltoque.com', 'https://example.test/api', 'https://example.test:8443/', 'https://127.0.0.1:9000'])('accepts %s', (url) => {
    expect(loadConfig({ ELTOQUE_BASE_URL: url }).rateProvider).toBe('mock');
    expect(readEltoqueConfig({ ELTOQUE_BASE_URL: url }).baseUrl).toBe(url);
  });

  it.each([
    'http://tasas.eltoque.com', 'ftp://tasas.eltoque.com', 'tasas.eltoque.com', '/v1', 'https://', 'https://user@example.test', `https://user:${CANARY_TOKEN}@example.test`,
    'https://example.test?x=1', 'https://example.test/?', 'https://example.test#frag', 'https://example.test/#', 'https://exa mple.test', ' https://example.test', 'https://example.test\n',
  ])('rejects %j by rule id only', (url) => {
    expect(issuesOf({ ELTOQUE_BASE_URL: url })).toEqual([{ variable: 'ELTOQUE_BASE_URL', rule: 'ELTOQUE_BASE_URL_FORMAT' }]);
  });

  it('reports both variables when both are invalid, without values', () => {
    expect(issuesOf({ ELTOQUE_API_TOKEN: 'REPLACE_ME', ELTOQUE_BASE_URL: 'http://x.example.test' })).toEqual([
      { variable: 'ELTOQUE_API_TOKEN', rule: 'ELTOQUE_API_TOKEN_PLACEHOLDER' },
      { variable: 'ELTOQUE_BASE_URL', rule: 'ELTOQUE_BASE_URL_FORMAT' },
    ]);
  });
});

describe('Token confinement (ARC-SEC-3/4, E-SEC-5; Evidence: `grep -r ELTOQUE_API_TOKEN src`)', () => {
  const files = (dir: string): string[] => readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? files(path) : [path];
  });

  it('the variable name appears in src only under src/server/config and src/server/providers/eltoque', () => {
    const hits = files(join(root, 'src')).filter((file) => readFileSync(file, 'utf8').includes('ELTOQUE_API_TOKEN')).map((file) => file.slice(root.length));
    expect(hits.length).toBeGreaterThan(0);
    for (const hit of hits) expect(hit.startsWith('src/server/config/') || hit.startsWith('src/server/providers/eltoque/'), hit).toBe(true);
  });

  it('no client-reachable source (src/app, src/ui) mentions elTOQUE configuration, and no NEXT_PUBLIC_ELTOQUE exists', () => {
    for (const dir of ['src/app', 'src/ui']) {
      let list: string[] = [];
      try { list = files(join(root, dir)); } catch { continue; }
      for (const file of list) expect(readFileSync(file, 'utf8')).not.toMatch(/ELTOQUE_API_TOKEN|ELTOQUE_BASE_URL|NEXT_PUBLIC_ELTOQUE/);
    }
  });

  it('the provider is composed in src/server/rates/http.ts, the runtime composition point (crossed its former boundary)', () => {
    expect(readFileSync(join(root, 'src/server/rates/http.ts'), 'utf8')).toMatch(/from '\.\.\/providers\/eltoque'/);
  });
});

/**
 * (ARC-OBS-2 validation V1; ADD-only: no existing assertion above is changed). After the existing placeholder, maximum-byte and
 * forbidden-character rules a token is rejected (V1-a) when it contains a reserved marker literal (`ELTOQUE_API_TOKEN_RESERVED_MARKER`) and (V1-b) when its
 * raw or JSON-escaped form is a substring of a member of the closed reserved set R (`ELTOQUE_API_TOKEN_RESERVED_LITERAL`). Matching is exact and
 * case-sensitive; no minimum length exists; the issue carries the variable and the rule id only. Synthetic values only.
 */
describe('ELTOQUE_API_TOKEN validation V1 (ARC-OBS-2, ARC-CFG-2/9, E7)', () => {
  const V = 'ELTOQUE_API_TOKEN';
  const issue = (rule: string): ConfigIssue[] => [{ variable: V, rule }];
  const parsed = (token: string): readonly ConfigIssue[] => issuesOf({ RATE_PROVIDER: 'eltoque', ELTOQUE_API_TOKEN: token });

  it.each(['RED', 'ED]', '[', ']', 'e', 'id', 'info', '"', '\\', '{', ':'])('the token `%s` is contained in a reserved output literal and is rejected with ELTOQUE_API_TOKEN_RESERVED_LITERAL', (token) => {
    expect(parsed(token)).toEqual(issue('ELTOQUE_API_TOKEN_RESERVED_LITERAL'));
  });

  it('`red` is contained in the reserved output literal `redirect` and is rejected with ELTOQUE_API_TOKEN_RESERVED_LITERAL (ARC-OBS-2 V1-b prevails over the E7 acceptance list for this exact token)', () => {
    expect(parsed('red')).toEqual(issue('ELTOQUE_API_TOKEN_RESERVED_LITERAL'));
    expect(parsed('redirect')).toEqual(issue('ELTOQUE_API_TOKEN_RESERVED_LITERAL'));
    expect(loadConfig({ RATE_PROVIDER: 'eltoque', ELTOQUE_API_TOKEN: 'redirects' }).rateProvider).toBe('eltoque'); // longer than the literal: not contained, accepted
  });

  it.each(['[REDACTED]', '[OMITTED]', '[Circular]', '[Truncated]', '[Unreadable]', '…[truncated]', 'abc[REDACTED]def', '[REDACTED]suffix', 'prefix[Truncated]'])('the token `%s` contains a reserved marker and is rejected with ELTOQUE_API_TOKEN_RESERVED_MARKER', (token) => {
    expect(parsed(token)).toEqual(issue('ELTOQUE_API_TOKEN_RESERVED_MARKER'));
  });

  it.each(['REDIS', 'myerrorkey', '7', 'a1', `${COOKIE}-x`, 'test-only-not-a-secret-abc', 'x"y', 'Red', 'GETX', 'redirects'])('the token `%s` is accepted: it is in no reserved literal and contains no marker', (token) => {
    expect(loadConfig({ RATE_PROVIDER: 'eltoque', ELTOQUE_API_TOKEN: token }).rateProvider).toBe('eltoque');
    expect(readEltoqueConfig({ RATE_PROVIDER: 'eltoque', ELTOQUE_API_TOKEN: token }).apiToken).toBe(token);
  });

  it('there is no minimum length: one-character tokens that are in no reserved literal are accepted', () => {
    for (const token of ['7', 'Z', '9', '#']) expect(loadConfig({ RATE_PROVIDER: 'eltoque', ELTOQUE_API_TOKEN: token }).rateProvider).toBe('eltoque');
  });

  it('the existing rules run first and keep their rule ids; V1 never changes an earlier verdict; unset and empty stay E≡U', () => {
    expect(parsed('REPLACE_[REDACTED]')).toEqual(issue('ELTOQUE_API_TOKEN_PLACEHOLDER'));
    expect(parsed('[REDACTED] x')).toEqual(issue('ELTOQUE_API_TOKEN_CHARS'));
    expect(parsed('é'.repeat(2049))).toEqual(issue('ELTOQUE_API_TOKEN_MAX_BYTES'));
    expect(loadConfig({ RATE_PROVIDER: 'mock', ELTOQUE_API_TOKEN: '' }).rateProvider).toBe('mock');
    expect(issuesOf({ RATE_PROVIDER: 'eltoque', ELTOQUE_API_TOKEN: '' })).toEqual(issue('CFG-X4'));
  });

  it('a V1 issue is exactly { variable, rule }: it never carries the value, its length, a position, a fragment or the matched literal; the token is not exposed by the parsed config', () => {
    for (const token of ['RED', 'abc[REDACTED]def', '"']) {
      const [only, ...rest] = parsed(token);
      expect(rest).toEqual([]);
      expect(Object.keys(only as ConfigIssue).sort()).toEqual(['rule', 'variable']);
      expect(JSON.stringify(only)).toBe(JSON.stringify({ variable: V, rule: (only as ConfigIssue).rule }));
      if (token.length > 1) expect(JSON.stringify(only)).not.toContain(token);
    }
  });
});
