/** Author: Roberto Martin — www.getconnection.us */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as module from '../../src/server/config/secret-redaction';
import { CONFIGURED_SECRET_MARKER, RESERVED_LITERALS, configuredSecretSpans, redactConfiguredSecrets } from '../../src/server/config/secret-redaction';
import { getCookieSecret } from '../../src/server/config/runtime';

/**
 * The configuration-owned configured-secret value-replacement primitive (ARC-OBS-2 protection (A)).
 * Synthetic values only (`test-only-not-a-secret-…`, or deliberately short/odd strings that are not credentials). No real credential is read.
 */
const root = fileURLToPath(new URL('../..', import.meta.url));
const code = (text: string): string => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
const files = (dir: string): string[] => readdirSync(dir).flatMap((name) => (statSync(join(dir, name)).isDirectory() ? files(join(dir, name)) : [join(dir, name)]));

const COOKIE = 'test-only-not-a-secret-cookie-secret-0123456789abcdef-ZZ';
const TOKEN = 'test-only-not-a-secret-eltoque-token-fedcba9876543210-YY';
const M = CONFIGURED_SECRET_MARKER;
const env = (cookie?: string, token?: string): Record<string, string | undefined> => ({ COOKIE_SECRET: cookie, ELTOQUE_API_TOKEN: token });

describe('exact replacement of configured values', () => {
  it('the marker is the fixed `[REDACTED]`', () => {
    expect(M).toBe('[REDACTED]');
  });

  it('replaces each protected value wherever it occurs and keeps the surrounding text byte for byte', () => {
    expect(redactConfiguredSecrets(`a ${COOKIE} b`, env(COOKIE, TOKEN))).toBe(`a ${M} b`);
    expect(redactConfiguredSecrets(`a ${TOKEN} b`, env(COOKIE, TOKEN))).toBe(`a ${M} b`);
    expect(redactConfiguredSecrets(`x=${COOKIE}&y=${TOKEN}`, env(COOKIE, TOKEN))).toBe(`x=${M}&y=${M}`);
    expect(redactConfiguredSecrets('nothing to see', env(COOKIE, TOKEN))).toBe('nothing to see');
    expect(redactConfiguredSecrets('', env(COOKIE, TOKEN))).toBe('');
  });

  it('replaces every repeated occurrence', () => {
    // The two touching copies of the token are ONE merged span and so ONE marker (ARC-OBS-2: spans that overlap or touch are merged). This is the single
    // assertion retained; it was `${M}|${M}|${M}${M}`.
    expect(redactConfiguredSecrets(`${COOKIE}|${COOKIE}|${TOKEN}${TOKEN}`, env(COOKIE, TOKEN))).toBe(`${M}|${M}|${M}`);
  });

  it('a value found as part of a longer token is replaced inside it (substring semantics)', () => {
    expect(redactConfiguredSecrets(`pre${COOKIE}post`, env(COOKIE, TOKEN))).toBe(`pre${M}post`);
  });

  it('the result never contains a configured value', () => {
    const text = `${COOKIE} ${TOKEN} ${JSON.stringify({ a: COOKIE, b: [TOKEN] })}`;
    const out = redactConfiguredSecrets(text, env(COOKIE, TOKEN));
    expect(out).not.toContain(COOKIE);
    expect(out).not.toContain(TOKEN);
  });
});

describe('no length exemption: short, non-empty configured values are replaced', () => {
  it.each(['a', 'ab', 'x1', '7', 'ABC', 'ab1234'])('a configured value of %j is replaced (both variables)', (short) => {
    const text = `<${short}> mid <${short}>`;
    expect(redactConfiguredSecrets(text, env(short, undefined))).toBe(`<${M}> mid <${M}>`);
    expect(redactConfiguredSecrets(text, env(undefined, short))).toBe(`<${M}> mid <${M}>`);
  });

  it('a one-character value replaces every occurrence of that character in the original text and only there', () => {
    expect(redactConfiguredSecrets('banana', env('a', undefined))).toBe(`b${M}n${M}n${M}`);
    expect(redactConfiguredSecrets('xyz', env('a', undefined))).toBe('xyz');
  });

  it('a whitespace-only value is non-empty and is replaced', () => {
    expect(redactConfiguredSecrets('a b', env(' ', undefined))).toBe(`a${M}b`);
  });
});

describe('unset, missing and empty configured values trigger no replacement', () => {
  it('unset, undefined and empty strings leave every text untouched (an empty needle never matches everywhere)', () => {
    for (const e of [{}, env(undefined, undefined), env('', ''), env('', undefined), env(undefined, '')]) {
      expect(redactConfiguredSecrets('plain text with words', e)).toBe('plain text with words');
      expect(redactConfiguredSecrets('', e)).toBe('');
    }
  });

  it('one variable set and the other empty: only the set one is replaced', () => {
    expect(redactConfiguredSecrets(`${COOKIE} ${TOKEN}`, env(COOKIE, ''))).toBe(`${M} ${TOKEN}`);
    expect(redactConfiguredSecrets(`${COOKIE} ${TOKEN}`, env('', TOKEN))).toBe(`${COOKIE} ${M}`);
  });

  it('a non-string value (never produced by process.env) is ignored', () => {
    expect(redactConfiguredSecrets('abc', { COOKIE_SECRET: 5 as unknown as string })).toBe('abc');
  });
});

describe('multiple and overlapping values leave no fragment', () => {
  it('a value contained in the other: one marker', () => {
    expect(redactConfiguredSecrets('x abcdef y', env('abcdef', 'cd'))).toBe(`x ${M} y`);
    expect(redactConfiguredSecrets('x abcdef y', env('cd', 'abcdef'))).toBe(`x ${M} y`);
  });

  it('two values that overlap in the text are merged into one marker and no part of either survives', () => {
    const out = redactConfiguredSecrets('<<abcdefghi>>', env('abcdef', 'defghi'));
    expect(out).toBe(`<<${M}>>`);
    for (const piece of ['abc', 'def', 'ghi', 'ab', 'hi']) expect(out).not.toContain(piece);
  });

  it('a value that overlaps itself (aa in aaaa) is one marker', () => {
    expect(redactConfiguredSecrets('xaaaay', env('aa', undefined))).toBe(`x${M}y`);
    expect(redactConfiguredSecrets('aaa', env('aa', undefined))).toBe(M);
  });

  it('adjacent (touching) values merge into ONE marker with no residue (ARC-OBS-2); a chain of three overlapping occurrences is one marker', () => {
    expect(redactConfiguredSecrets('abcd', env('ab', 'cd'))).toBe(M);
    expect(redactConfiguredSecrets('abcdefg', env('abcd', 'cdef'))).toBe(`${M}g`);
    expect(redactConfiguredSecrets('abcdefgh', env('abcd', 'cdefg'))).toBe(`${M}h`);
  });

  it('a value in the middle of the other one in the same text, repeated, replaced independently', () => {
    expect(redactConfiguredSecrets('AAA-BBB-AAA', env('AAA', 'BBB'))).toBe(`${M}-${M}-${M}`);
  });
});

describe('special characters and regular-expression metacharacters are inert', () => {
  const odd = ['a.b*c+d?e', '^$', '(x|y)', '[abc]', '{1,2}', 'back\\slash', '$&', '$1', '$`', "$'", '$$', '\\d+', 'a|b', '.*'];
  it.each(odd)('%j is matched literally and the replacement text is literal', (value) => {
    const text = `pre ${value} mid ${value} post`;
    expect(redactConfiguredSecrets(text, env(value, undefined))).toBe(`pre ${M} mid ${M} post`);
    expect(redactConfiguredSecrets('abc xyz', env(value, undefined))).toBe('abc xyz');
  });

  it('non-ASCII and astral characters are matched', () => {
    expect(redactConfiguredSecrets('é ñ 😀 end', env('ñ 😀', undefined))).toBe(`é ${M} end`);
  });
});

describe('the JSON-escaped form of a value is replaced as well', () => {
  const tricky = 'q"uote\\back\nline\ttab\u0001ctl/slash';
  it('a value with quotes, backslashes, newlines, tabs and control characters inside a serialized JSON string', () => {
    const serialized = JSON.stringify({ msg: `leak ${tricky} end` });
    expect(serialized).not.toContain(tricky); // the raw form is not present, only the escaped one
    const out = redactConfiguredSecrets(serialized, env(tricky, undefined));
    expect(out).toBe(`{"msg":"leak ${M} end"}`);
    expect(out).not.toContain('uote');
    expect(JSON.parse(out)).toEqual({ msg: `leak ${M} end` });
  });

  it('both the raw and the escaped form in the same text', () => {
    const out = redactConfiguredSecrets(`${tricky} // ${JSON.stringify(tricky).slice(1, -1)}`, env(undefined, tricky));
    expect(out).toBe(`${M} // ${M}`);
  });

  it('a value that JSON does not change has no separate escaped form (no empty needle, no double work)', () => {
    expect(redactConfiguredSecrets(`x ${COOKIE} x`, env(COOKIE, undefined))).toBe(`x ${M} x`);
  });
});

describe('rotation: the values are read on every call and nothing is cached', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('a changed value is honoured by the next call; the old one is no longer matched', () => {
    const e = env('first-value-0001', undefined);
    expect(redactConfiguredSecrets('first-value-0001 second-value-0002', e)).toBe(`${M} second-value-0002`);
    e['COOKIE_SECRET'] = 'second-value-0002';
    expect(redactConfiguredSecrets('first-value-0001 second-value-0002', e)).toBe(`first-value-0001 ${M}`);
    delete e['COOKIE_SECRET'];
    expect(redactConfiguredSecrets('first-value-0001 second-value-0002', e)).toBe('first-value-0001 second-value-0002');
  });

  it('the default environment is process.env, read at call time', () => {
    vi.stubEnv('COOKIE_SECRET', COOKIE);
    vi.stubEnv('ELTOQUE_API_TOKEN', '');
    expect(redactConfiguredSecrets(`${COOKIE} ${TOKEN}`)).toBe(`${M} ${TOKEN}`);
    vi.stubEnv('ELTOQUE_API_TOKEN', TOKEN);
    expect(redactConfiguredSecrets(`${COOKIE} ${TOKEN}`)).toBe(`${M} ${M}`);
    vi.stubEnv('COOKIE_SECRET', '');
    expect(redactConfiguredSecrets(`${COOKIE} ${TOKEN}`)).toBe(`${COOKIE} ${M}`);
  });
});

describe('no environment enumeration, no unauthorized read', () => {
  it('reads exactly the two protected variables by name; never enumerates, never reads another key, never calls has/descriptor traps', () => {
    const reads: string[] = [];
    let other = 0;
    const proxy = new Proxy(env(COOKIE, TOKEN) as Record<string, string | undefined>, {
      get: (target, key, receiver) => (typeof key === 'string' && reads.push(key), Reflect.get(target, key, receiver)),
      has: () => (other += 1, false),
      ownKeys: () => (other += 1, []),
      getOwnPropertyDescriptor: () => (other += 1, undefined),
    });
    expect(redactConfiguredSecrets(`${COOKIE} ${TOKEN}`, proxy)).toBe(`${M} ${M}`);
    expect(reads.sort()).toEqual(['COOKIE_SECRET', 'ELTOQUE_API_TOKEN']);
    expect(other).toBe(0);
  });

  it('with an environment that holds other secret-looking variables, they are neither read nor replaced', () => {
    const reads: string[] = [];
    const base: Record<string, string | undefined> = { ...env(COOKIE, undefined), ADMIN_PASSWORD_HASH: 'test-only-not-a-secret-other-a', API_KEY: 'test-only-not-a-secret-other-b', SESSION_SECRET: 'test-only-not-a-secret-other-c' };
    const proxy = new Proxy(base, { get: (target, key, receiver) => (typeof key === 'string' && reads.push(key), Reflect.get(target, key, receiver)) });
    expect(redactConfiguredSecrets('test-only-not-a-secret-other-a test-only-not-a-secret-other-b test-only-not-a-secret-other-c', proxy)).toBe('test-only-not-a-secret-other-a test-only-not-a-secret-other-b test-only-not-a-secret-other-c');
    expect(reads).not.toContain('ADMIN_PASSWORD_HASH');
    expect(reads).not.toContain('API_KEY');
    expect(reads).not.toContain('SESSION_SECRET');
  });

  it('does not touch the per-process ephemeral cookie secret: no import of the runtime module, no call to getCookieSecret', () => {
    const source = code(readFileSync(join(root, 'src/server/config/secret-redaction.ts'), 'utf8'));
    expect(source).not.toMatch(/getCookieSecret|from\s+'\.\/runtime'|from\s+'\.\/index'|from\s+'\.'/);
    expect(source).not.toMatch(/randomBytes|crypto/);
  });
});

describe('no raw secret leaves the helper: return value, errors, diagnostics', () => {
  it('the return value is only text with the configured values replaced; the exports are exactly the marker, the text function, the span function and the V1 reserved list (replaces the two-export pin)', () => {
    expect(Object.keys(module).sort()).toEqual(['CONFIGURED_SECRET_MARKER', 'RESERVED_LITERALS', 'configuredSecretSpans', 'redactConfiguredSecrets']);
    expect(typeof module.redactConfiguredSecrets('x', env(COOKIE, TOKEN))).toBe('string');
  });

  it('a failure raises a fixed error with no cause, no configured value in message or stack, and no other own data', () => {
    const hostile = new Proxy({} as Record<string, string | undefined>, {
      get: (_target, key) => {
        throw new Error(`boom while reading ${String(key)} ${COOKIE}`);
      },
    });
    let caught: unknown;
    try {
      redactConfiguredSecrets(`${COOKIE}`, hostile);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(Error);
    const error = caught as Error;
    expect(error.message).toBe('SECRET_REDACTION_FAILED');
    expect(error.cause).toBeUndefined();
    expect(Object.getOwnPropertyNames(error).sort()).toEqual(['message', 'stack']);
    expect(String(error.stack)).not.toContain(COOKIE);
  });

  it('no diagnostic output: the helper writes nothing to stdout or stderr, on success or failure', () => {
    const out = vi.spyOn(process.stdout, 'write').mockImplementation((() => true) as never);
    const err = vi.spyOn(process.stderr, 'write').mockImplementation((() => true) as never);
    try {
      redactConfiguredSecrets(`${COOKIE}`, env(COOKIE, TOKEN));
      expect(() => redactConfiguredSecrets('x', { get COOKIE_SECRET(): string { throw new Error('x'); } } as never)).toThrow('SECRET_REDACTION_FAILED');
      expect(out).not.toHaveBeenCalled();
      expect(err).not.toHaveBeenCalled();
    } finally {
      out.mockRestore();
      err.mockRestore();
    }
  });
});

describe('credential confinement of the helper (ARC-SEC-3)', () => {
  const src = join(root, 'src');
  const helper = join(src, 'server/config/secret-redaction.ts');

  it('has no module-level mutable state and no cache; derives its needles inside the call', () => {
    const source = code(readFileSync(helper, 'utf8'));
    expect(source).not.toMatch(/^(let|var)\s/m);
    expect(source).not.toMatch(/\b(new\s+(Map|WeakMap|Set|WeakSet)|cache)\b/i);
    // The ONE read of a secret held in memory (ephemeral cookie secret, elTOQUE key from a file), through a registered symbol and a property descriptor
    expect([...source.matchAll(/\bglobalThis\b/g)]).toHaveLength(1);
    expect([...source.matchAll(/Symbol\.for\(([^)]*)\)/g)].map((m) => m[1])).toEqual(["'sacacuenta.ephemeralCookieSecret'", "'sacacuenta.eltoqueFileToken'"]);
    expect(source).toMatch(/Reflect\.getOwnPropertyDescriptor\(globalThis, key\)/);
    expect(source).toMatch(/processSecret\(EPHEMERAL_SECRET\), processSecret\(FILE_TOKEN\)/);
    expect(source).not.toMatch(/Object\.(entries|keys|values|getOwnPropertyNames)\(|\bfor\s*\(.*\bin\s+env\b/);
    expect(source).not.toMatch(/^\s*import\s/m);
  });

  it('reads exactly the two protected names, and only through the injected object', () => {
    const source = code(readFileSync(helper, 'utf8'));
    expect([...source.matchAll(/env\['(\w+)'\]/g)].map((m) => m[1]).sort()).toEqual(['COOKIE_SECRET', 'ELTOQUE_API_TOKEN']);
    expect([...source.matchAll(/process\.env/g)]).toHaveLength(1); // the defaulted parameter
    expect(source).toMatch(/env: NamedEnv = process\.env/);
  });

  it('the ONLY importers of the helper in src are src/server/log/redact.ts (the span function) and src/server/config/eltoque.ts (the V1 reserved list), by the direct path; the barrel does not re-export it (replaces the single-importer pin)', () => {
    const importers = files(src)
      .filter((file) => /\.(ts|tsx|mts)$/.test(file))
      .filter((file) => /secret-redaction/.test(code(readFileSync(file, 'utf8'))))
      .map((file) => relative(root, file))
      .sort();
    expect(importers).toEqual(['src/server/config/eltoque.ts', 'src/server/log/redact.ts']);
    expect(readFileSync(join(src, 'server/config/eltoque.ts'), 'utf8')).toMatch(/import \{ RESERVED_LITERALS \} from '\.\/secret-redaction'/);
    expect(readFileSync(join(src, 'server/log/redact.ts'), 'utf8')).toMatch(/from '\.\.\/config\/secret-redaction'/);
    expect(readFileSync(join(src, 'server/config/index.ts'), 'utf8')).not.toMatch(/secret-redaction/);
  });

  it('the logging subsystem never names a protected variable and the helper adds no second ownership boundary (variable names stay under src/server/config and src/server/providers/eltoque)', () => {
    for (const file of files(join(src, 'server/log')).filter((f) => f.endsWith('.ts'))) {
      expect(readFileSync(file, 'utf8'), relative(root, file)).not.toMatch(/ELTOQUE_API_TOKEN|COOKIE_SECRET/);
    }
    const hits = files(src).filter((file) => readFileSync(file, 'utf8').includes('ELTOQUE_API_TOKEN')).map((file) => relative(root, file));
    for (const hit of hits) expect(hit.startsWith('src/server/config/') || hit.startsWith('src/server/providers/eltoque/'), hit).toBe(true);
  });
});

/**
 * The span-returning export, the ephemeral-secret descriptor read and the reserved-literal list of validation V1.
 * Synthetic values only; the ephemeral secret is never printed and the global property is deleted after each test.
 */
const src = join(root, 'src');
const helper = join(src, 'server/config/secret-redaction.ts');

describe('configuredSecretSpans: offsets on the original text, a span limit and an overflow indication (ARC-OBS-2 Mechanism)', () => {
  it('returns offsets only (no text, no value), including overlapping and repeated occurrences and the JSON-escaped form', () => {
    expect(configuredSecretSpans('xabcabcx', 1024, env('abc', undefined)).spans).toEqual([[1, 4], [4, 7]]);
    expect(configuredSecretSpans('aaaa', 1024, env('aa', undefined)).spans).toEqual([[0, 2], [1, 3], [2, 4]]);
    expect(configuredSecretSpans('say \\"hi\\"', 1024, env('"hi"', undefined)).spans).toHaveLength(1);
    const result = configuredSecretSpans(`a ${COOKIE} b`, 1024, env(COOKIE, TOKEN));
    expect(Object.keys(result).sort()).toEqual(['overflow', 'spans']);
    expect(JSON.stringify(result)).not.toContain(COOKIE);
    expect(result).toEqual({ spans: [[2, 2 + COOKIE.length]], overflow: false });
  });

  it('nothing is located for unset, empty or absent values, for empty text, or for a text without an occurrence', () => {
    expect(configuredSecretSpans('abc', 1024, env(undefined, undefined))).toEqual({ spans: [], overflow: false });
    expect(configuredSecretSpans('abc', 1024, env('', ''))).toEqual({ spans: [], overflow: false });
    expect(configuredSecretSpans('', 1024, env('a', undefined))).toEqual({ spans: [], overflow: false });
    expect(configuredSecretSpans('abc', 1024, env('zzz', undefined))).toEqual({ spans: [], overflow: false });
  });

  it('the limit is exact: `limit` spans are returned, one more gives overflow with no span exposed, and the search stops at once', () => {
    expect(configuredSecretSpans('a '.repeat(1024), 1024, env('a', undefined))).toMatchObject({ overflow: false });
    expect(configuredSecretSpans('a '.repeat(1024), 1024, env('a', undefined)).spans).toHaveLength(1024);
    expect(configuredSecretSpans('a '.repeat(1025), 1024, env('a', undefined))).toEqual({ spans: [], overflow: true });
    expect(configuredSecretSpans('a '.repeat(3), 2, env('a', undefined))).toEqual({ spans: [], overflow: true });
    expect(configuredSecretSpans('a', 0, env('a', undefined))).toEqual({ spans: [], overflow: true });
  });

  it('the text function merges overlapping AND touching spans in one pass and a helper-level value `RED` redacted from `RED` yields exactly the marker', () => {
    expect(redactConfiguredSecrets('RED', env('RED', undefined))).toBe(M);
    expect(redactConfiguredSecrets('xREDx', env('RED', undefined))).toBe(`x${M}x`);
    expect(redactConfiguredSecrets('abcdef', env('abc', 'def'))).toBe(M);
    expect(redactConfiguredSecrets('abc def', env('abc', 'def'))).toBe(`${M} ${M}`);
    expect(redactConfiguredSecrets('abcdefg', env('abcd', 'cdef'))).toBe(`${M}g`);
  });
});

describe('The ephemeral cookie secret is read through a property descriptor and never generated (ARC-OBS-2, E9)', () => {
  const KEY = Symbol.for('sacacuenta.ephemeralCookieSecret');
  const holder = globalThis as unknown as Record<symbol, unknown>;
  afterEach(() => {
    delete holder[KEY];
    vi.unstubAllEnvs();
  });

  it('a secret created by getCookieSecret outside production is replaced exactly, raw and JSON-escaped, and the helper never creates one', () => {
    const real = { NODE_ENV: 'test' };
    expect(Reflect.getOwnPropertyDescriptor(globalThis, KEY)).toBeUndefined();
    expect(redactConfiguredSecrets('plain', env(undefined, undefined))).toBe('plain');
    expect(configuredSecretSpans('plain', 8, env(undefined, undefined)).spans).toEqual([]);
    expect(Reflect.getOwnPropertyDescriptor(globalThis, KEY)).toBeUndefined();
    const secret = getCookieSecret(real);
    expect(redactConfiguredSecrets(`<${secret}>${secret}`, env(undefined, undefined))).toBe(`<${M}>${M}`);
    expect(configuredSecretSpans(secret, 8, env(undefined, undefined)).spans).toEqual([[0, secret.length]]);
  });

  it('with COOKIE_SECRET configured getCookieSecret creates nothing and the helper still creates nothing', () => {
    expect(getCookieSecret({ COOKIE_SECRET: COOKIE })).toBe(COOKIE);
    redactConfiguredSecrets('x', env(COOKIE, undefined));
    expect(Reflect.getOwnPropertyDescriptor(globalThis, KEY)).toBeUndefined();
  });

  it('an absent property or an empty string adds no needle; an unexpected representation FAILS CLOSED with the fixed error and never calls a getter', () => {
    holder[KEY] = '';
    expect(redactConfiguredSecrets('plain', env(undefined, undefined))).toBe('plain');
    delete holder[KEY];
    let calls = 0;
    Object.defineProperty(globalThis, KEY, { configurable: true, get: () => ((calls += 1), 'accessor-value-never-read') });
    expect(() => configuredSecretSpans('x', 8, env(undefined, undefined))).toThrow('SECRET_REDACTION_FAILED');
    expect(() => redactConfiguredSecrets('x', env(undefined, undefined))).toThrow('SECRET_REDACTION_FAILED');
    expect(calls).toBe(0);
    delete holder[KEY];
    for (const value of [42, {}, ['a'], null, undefined, true]) {
      holder[KEY] = value;
      expect(() => configuredSecretSpans('x', 8, env(undefined, undefined))).toThrow('SECRET_REDACTION_FAILED');
      delete holder[KEY];
    }
    try {
      holder[KEY] = 'a-value';
      configuredSecretSpans('x', 8, new Proxy({}, { get: () => { throw new Error('a-value'); } }));
    } catch (error) {
      expect(String((error as Error).message) + String((error as Error).stack)).not.toContain('a-value');
    }
  });

  it('the key is the one runtime.ts uses (behavioral pin): the value getCookieSecret stores is found through the registered symbol as a data property of globalThis', () => {
    const secret = getCookieSecret({ NODE_ENV: 'test' });
    const descriptor = Reflect.getOwnPropertyDescriptor(globalThis, KEY);
    expect(descriptor !== undefined && 'value' in descriptor && descriptor.value === secret).toBe(true);
    expect(descriptor?.get).toBeUndefined();
    expect(configuredSecretSpans(secret, 8, env(undefined, undefined)).spans).toHaveLength(1);
  });

  it('the secret is read without enumeration: the source never enumerates globalThis, its symbols or the environment, and keeps no module-level value', () => {
    const source = code(readFileSync(helper, 'utf8'));
    expect(source).not.toMatch(/getOwnPropertySymbols|Object\.(keys|entries|values|getOwnPropertyNames)|Reflect\.ownKeys|for\s*\(.*\bin\b/);
    expect(source).not.toMatch(/\bgetCookieSecret\b|randomBytes/);
  });
});

describe('The reserved literal set R of validation V1 (drift tests, E7)', () => {
  const logSource = (name: string): string => code(readFileSync(join(src, 'server/log', name), 'utf8'));
  const quoted = (text: string): string[] => [...text.matchAll(/'([^'\\]*)'/g)].map((m) => m[1] as string);
  const all = RESERVED_LITERALS.all;

  it('R is frozen, its markers are its first members, and its longest member is shorter than 32 bytes (so the 32-byte COOKIE_SECRET minimum exceeds every member)', () => {
    expect(Object.isFrozen(RESERVED_LITERALS) && Object.isFrozen(RESERVED_LITERALS.all) && Object.isFrozen(RESERVED_LITERALS.markers)).toBe(true);
    expect(RESERVED_LITERALS.markers).toEqual(['[REDACTED]', '[OMITTED]', '[Circular]', '[Truncated]', '[Unreadable]', '…[truncated]']);
    expect(all.slice(0, 6)).toEqual([...RESERVED_LITERALS.markers]);
    expect(Math.max(...all.map((literal) => Buffer.byteLength(literal, 'utf8')))).toBeLessThan(32);
    expect(readFileSync(join(src, 'server/config/load-config.ts'), 'utf8')).toMatch(/32/);
  });

  it('R covers every marker literal the logging code can emit', () => {
    const emitted = new Set<string>();
    for (const file of ['redact.ts', 'logger.ts']) {
      for (const match of logSource(file).matchAll(/'(\[[A-Za-z]+\])'/g)) emitted.add(match[1] as string);
    }
    expect(logSource('redact.ts')).toContain('…[truncated]');
    emitted.add('…[truncated]');
    expect(emitted.size).toBeGreaterThanOrEqual(5);
    for (const literal of emitted) expect(RESERVED_LITERALS.markers, literal).toContain(literal);
  });

  it('R covers every allowlisted field name, the schema keys and every closed vocabulary of the code (levels, scopes, outcomes, id sources, methods)', async () => {
    const { ALLOWED_FIELDS, LOG_LEVELS } = await import('../../src/server/log');
    for (const name of [...ALLOWED_FIELDS, 'ts', 'level', 'msg', 'scope', 'requestId']) expect(all, name).toContain(name);
    for (const level of LOG_LEVELS) expect(all, level).toContain(level);
    for (const scope of ['request', 'system']) expect(all).toContain(scope);
    const sets = /(method|outcome|idSource): new Set\(\[([^\]]*)\]\)/g;
    const found: Record<string, string[]> = {};
    for (const match of logSource('logger.ts').matchAll(sets)) found[match[1] as string] = quoted(match[2] as string);
    expect(Object.keys(found).sort()).toEqual(['idSource', 'method', 'outcome']);
    for (const member of Object.values(found).flat()) expect(all, member).toContain(member);
    const idSources = [...logSource('request-id.ts').matchAll(/type IdSource = ([^;]+);/g)].flatMap((m) => quoted(m[1] as string));
    expect(idSources.sort()).toEqual([...(found['idSource'] as string[])].sort());
    for (const literal of ['req_', 'true', 'false', 'null', '{"', '":"', '","', '"}', '":', ',"', '\\u']) expect(all, literal).toContain(literal);
  });
});
