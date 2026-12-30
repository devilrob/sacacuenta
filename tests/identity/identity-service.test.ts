/** Author: Roberto Martin — www.getconnection.us */
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  LAST_SEEN_THROTTLE_SECONDS,
  SESSION_LIFETIME_SECONDS,
  SESSION_TOKEN_BYTES,
  SESSION_TOKEN_LENGTH,
  isWellFormedSessionToken,
  type Clock,
  type IdGenerator,
  type IdentityRepository,
  type IdentityService,
  type RandomSource,
} from '../../src/domain/identity';
import { DATABASE_FILE_NAME, closeDatabase, openDatabase, type Database } from '../../src/server/db';
import { runMigrations } from '../../src/server/db/migrate';
import { createIdentityRepository } from '../../src/server/db/identity-repository';
import {
  cryptoIdGenerator,
  cryptoRandomSource,
  createIdentityService,
  encodeSessionToken,
  hashSessionToken,
  systemClock,
} from '../../src/server/identity/service';

/**
 * The anonymous identity service and its SQLite repository, against a real migrated database in a temp
 * directory and fake, injected time and randomness (E-TEST-1). Contract-bearing tests name the rules they verify:
 * ARC-ID-2 (256-bit CSPRNG token, base64url, 43 characters), ARC-ID-3 (only SHA-256 hex stored), ARC-ID-5 (a token
 * that does not resolve is never an error), ARC-ID-11 (lifetime, throttled `last_seen_at`), ARC-ID-12 (format check
 * first, lookup by hash equality, liveness rules), ARC-ID-14 (revocation), ARC-ENT-1/2/3 (ids, timestamps, tables).
 * The verification SQL below is test-side inspection of the database file through a separate read-only connection.
 */

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const TOKEN = /^[A-Za-z0-9_-]{43}$/;
const T0 = Date.UTC(2030, 0, 15, 12, 0, 0, 0);
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const LIFETIME_MS = 180 * DAY;

const temps: string[] = [];

/**
 * Every test needs a real, fully migrated SQLite database. The managed connection is configured exactly as in
 * production (WAL, `synchronous = FULL`), so opening a NEW file and applying migrations costs about ten fsyncs, and
 * doing that in each of ~30 tests made this file's duration proportional to disk latency (on a slow or
 * contended disk the default 5 s test timeout was exceeded). Instead the real migration runner builds ONE database
 * here, once, and every test starts from a byte copy of it; `setup()` still runs `runMigrations` on the copy and
 * asserts that it is a no-op, which proves the copy is complete and current. What is under test (the service and the
 * repository on the real schema) is unchanged; the migration runner itself is tested in tests/db/migrate.test.ts.
 */
let templateDir = '';
let templatePath = '';

beforeAll(() => {
  templateDir = mkdtempSync(join(tmpdir(), 'sacacuenta-identity-template-'));
  const db = openDatabase({ dataDir: templateDir });
  expect(runMigrations(db).applied).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20]);
  closeDatabase();
  // With the last connection closed SQLite folds the WAL into the main file, so copying that one file is a complete database.
  expect(readdirSync(templateDir)).toEqual([DATABASE_FILE_NAME]);
  templatePath = join(templateDir, DATABASE_FILE_NAME);
});

afterAll(() => {
  closeDatabase();
  rmSync(templateDir, { recursive: true, force: true });
});

class FakeClock implements Clock {
  constructor(private ms: number = T0) {}
  now(): Date {
    return new Date(this.ms);
  }
  set(ms: number): void {
    this.ms = ms;
  }
}

/** Deterministic, seeded byte and id streams: SHA-256 of a counter. Never used in production. */
function seededRandom(seed: string): RandomSource & { calls: number[] } {
  let counter = 0;
  const calls: number[] = [];
  return {
    calls,
    randomBytes(length) {
      calls.push(length);
      return new Uint8Array(createHash('sha256').update(`${seed}:bytes:${counter++}`).digest().subarray(0, length));
    },
  };
}

function seededIds(seed: string): IdGenerator {
  let counter = 0;
  return {
    newId() {
      const h = createHash('sha256').update(`${seed}:id:${counter++}`).digest('hex');
      return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-${'89ab'[parseInt(h[16] ?? '0', 16) % 4]}${h.slice(17, 20)}-${h.slice(20, 32)}`;
    },
  };
}

interface Env {
  readonly dir: string;
  readonly dbPath: string;
  readonly db: Database;
  readonly clock: FakeClock;
  readonly repo: IdentityRepository;
  readonly repoCalls: string[];
  readonly service: IdentityService;
  readonly random: ReturnType<typeof seededRandom>;
}

/** A migrated database, the real repository behind a call-recording wrapper, and a fully injected service. */
function setup(seed = 'default'): Env {
  const dir = mkdtempSync(join(tmpdir(), 'sacacuenta-identity-'));
  temps.push(dir);
  copyFileSync(templatePath, join(dir, DATABASE_FILE_NAME));
  const db = openDatabase({ dataDir: dir });
  expect(runMigrations(db).applied, 'the template copy is a complete, current database: nothing is left to apply').toEqual([]);
  const real = createIdentityRepository(db);
  const repoCalls: string[] = [];
  const repo: IdentityRepository = {
    createUserWithSession: (i) => (repoCalls.push('create'), real.createUserWithSession(i)),
    findLiveSession: (h, n) => (repoCalls.push('find'), real.findLiveSession(h, n)),
    recordSeen: (s, a, b) => (repoCalls.push('recordSeen'), real.recordSeen(s, a, b)),
    revokeSession: (h, r) => (repoCalls.push('revoke'), real.revokeSession(h, r)),
  };
  const clock = new FakeClock();
  const random = seededRandom(seed);
  const service = createIdentityService({ repository: repo, clock, random, ids: seededIds(seed) });
  return { dir, dbPath: join(dir, DATABASE_FILE_NAME), db, clock, repo, repoCalls, service, random };
}

function query<T = Record<string, unknown>>(env: Env, sqlText: string, ...params: (string | number)[]): T[] {
  const inspector = new DatabaseSync(env.dbPath, { readOnly: true });
  try {
    return inspector.prepare(sqlText).all(...params) as T[];
  } finally {
    inspector.close();
  }
}

function operatorSql(env: Env, sqlText: string, ...params: (string | number)[]): void {
  const operator = new DatabaseSync(env.dbPath);
  try {
    operator.prepare(sqlText).run(...params);
  } finally {
    operator.close();
  }
}

const iso = (ms: number): string => new Date(ms).toISOString();

function sessionRow(env: Env, token: string): { last_seen_at: string; expires_at: string; revoked_at: string | null; user_id: string } {
  const hash = createHash('sha256').update(token).digest('hex');
  const rows = query<{ last_seen_at: string; expires_at: string; revoked_at: string | null; user_id: string }>(
    env,
    'SELECT last_seen_at, expires_at, revoked_at, user_id FROM sessions WHERE token_hash = ?',
    hash,
  );
  expect(rows).toHaveLength(1);
  return rows[0]!;
}

function userRow(env: Env, userId: string): { created_at: string; last_seen_at: string; status: string } {
  const rows = query<{ created_at: string; last_seen_at: string; status: string }>(env, 'SELECT created_at, last_seen_at, status FROM users WHERE id = ?', userId);
  expect(rows).toHaveLength(1);
  return rows[0]!;
}

beforeEach(() => closeDatabase());
afterEach(() => {
  closeDatabase();
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('token format and hashing (ARC-ID-2, ARC-ID-3)', () => {
  it('ARC-ID-2: 32 raw bytes encode to 43 unpadded base64url characters (derived independently)', () => {
    expect(SESSION_TOKEN_BYTES).toBe(32);
    // 256 bits at 6 bits per base64url character, rounded up: ceil(256 / 6) = 43.
    expect(Math.ceil((SESSION_TOKEN_BYTES * 8) / 6)).toBe(43);
    expect(SESSION_TOKEN_LENGTH).toBe(43);
    // Standard base64 of 32 bytes is 44 characters ending in one `=`; unpadded base64url drops it.
    const bytes = new Uint8Array(32).fill(0xfb);
    const standard = Buffer.from(bytes).toString('base64');
    expect(standard).toHaveLength(44);
    expect(standard.endsWith('=')).toBe(true);
    const token = encodeSessionToken(bytes);
    expect(token).toHaveLength(43);
    expect(token).toBe(standard.slice(0, 43).replaceAll('+', '-').replaceAll('/', '_'));
    expect(token).toMatch(TOKEN);
    expect(token).not.toMatch(/[+/=]/);
    expect(Buffer.from(token, 'base64url')).toEqual(Buffer.from(bytes));
  });

  it('ARC-ID-2: the encoder refuses anything but exactly 32 bytes', () => {
    for (const length of [0, 1, 31, 33, 64]) expect(() => encodeSessionToken(new Uint8Array(length))).toThrow(RangeError);
  });

  it('ARC-ID-3: the digest is lowercase hex SHA-256 over the 43 ASCII bytes of the token (independent test vectors)', () => {
    expect(hashSessionToken('A'.repeat(43))).toBe('0f007385b6f9d4b7eeb2748605afe1a984a0a3bfa3f014d09e2a784ce9e5cd1a');
    expect(hashSessionToken('abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQ')).toBe('46a2199782c8827f0ac56f503be9d39efee97f40a736b92cc7d7c5f825cfd851');
    expect(hashSessionToken('A'.repeat(43))).toMatch(/^[0-9a-f]{64}$/);
  });

  it('policy constants match the architecture (ARC-ID-11)', () => {
    expect(SESSION_LIFETIME_SECONDS).toBe(15_552_000);
    expect(SESSION_LIFETIME_SECONDS * 1000).toBe(LIFETIME_MS);
    expect(LAST_SEEN_THROTTLE_SECONDS).toBe(3600);
  });

  it('production providers: real CSPRNG bytes, real UUIDv4 ids, a real clock', () => {
    const a = cryptoRandomSource.randomBytes(32);
    const b = cryptoRandomSource.randomBytes(32);
    expect(a).toHaveLength(32);
    expect(Buffer.from(a).equals(Buffer.from(b))).toBe(false);
    expect(cryptoIdGenerator.newId()).toMatch(UUID_V4);
    expect(systemClock.now()).toBeInstanceOf(Date);
  });
});

describe('createAnonymousUser (ARC-ID-1, ARC-ID-2, ARC-ID-3, ARC-ENT-1/2/3)', () => {
  it('returns exactly {userId, token}; the token is the base64url of the 32 injected bytes; ids are UUIDv4', async () => {
    const env = setup('create');
    const result = await env.service.createAnonymousUser();
    expect(Object.keys(result).sort()).toEqual(['token', 'userId']);
    expect(result.userId).toMatch(UUID_V4);
    expect(result.token).toMatch(TOKEN);
    expect(result.token).toHaveLength(43);
    expect(result.token).not.toMatch(/[+/=]/);
    expect(env.random.calls).toEqual([32]);
    const expected = createHash('sha256').update('create:bytes:0').digest().toString('base64url');
    expect(result.token).toBe(expected);
    expect(isWellFormedSessionToken(result.token)).toBe(true);
  });

  it('persists one ACTIVE user and one linked session holding only the SHA-256 hex; timestamps come from the Clock', async () => {
    const env = setup('persist');
    const { userId, token } = await env.service.createAnonymousUser();
    expect(query(env, 'SELECT COUNT(*) AS n FROM users')).toEqual([{ n: 1 }]);
    expect(query(env, 'SELECT COUNT(*) AS n FROM sessions')).toEqual([{ n: 1 }]);
    expect(userRow(env, userId)).toEqual({ created_at: iso(T0), last_seen_at: iso(T0), status: 'ACTIVE' });
    const sessions = query<Record<string, unknown>>(env, 'SELECT * FROM sessions');
    const independentHash = createHash('sha256').update(token, 'utf8').digest('hex');
    expect(sessions[0]).toMatchObject({
      user_id: userId,
      token_hash: independentHash,
      created_at: iso(T0),
      last_seen_at: iso(T0),
      expires_at: iso(T0 + LIFETIME_MS),
      revoked_at: null,
    });
    expect(String(sessions[0]!['id'])).toMatch(UUID_V4);
    expect(sessions[0]!['id']).not.toBe(userId);
    expect(String(sessions[0]!['token_hash'])).toMatch(/^[0-9a-f]{64}$/);
  });

  it('ARC-ID-15: the plaintext token is in NO database column and NOT in the database or WAL file bytes; the hash is', async () => {
    const env = setup('audit');
    const tokens: string[] = [];
    for (let i = 0; i < 5; i += 1) tokens.push((await env.service.createAnonymousUser()).token);
    await env.service.revoke(tokens[0]!);
    await env.service.resolveSession(tokens[1]!);

    const tables = query<{ name: string }>(env, "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").map((r) => r.name);
    expect(tables.sort()).toEqual(['ad_clicks', 'ad_impressions', 'ad_slots', 'ad_tracking_uses', 'admin_audit', 'admin_sessions', 'advertisers', 'campaign_slots', 'campaigns', 'creatives', 'daily_counters', 'import_parts', 'import_transfers', 'manual_rates', 'product_acquisition_versions', 'product_additional_costs', 'products', 'provider_health', 'provider_instruments', 'provider_rejections', 'provider_sync_state', 'rate_snapshots', 'schema_migrations', 'sessions', 'users']);
    let columnsScanned = 0;
    for (const table of tables) {
      const columns = query<{ name: string }>(env, `SELECT name FROM pragma_table_info('${table}')`).map((r) => r.name);
      for (const column of columns) {
        columnsScanned += 1;
        for (const token of tokens) {
          const hits = query<{ n: number }>(env, `SELECT COUNT(*) AS n FROM "${table}" WHERE instr(CAST("${column}" AS TEXT), ?) > 0`, token)[0]!.n;
          expect(hits, `${table}.${column}`).toBe(0);
        }
      }
    }
    expect(columnsScanned).toBeGreaterThanOrEqual(15);

    // Positive control for the scanner: the hash of each token IS found in sessions.token_hash.
    for (const token of tokens) {
      const hits = query<{ n: number }>(env, 'SELECT COUNT(*) AS n FROM sessions WHERE instr(token_hash, ?) > 0', hashSessionToken(token))[0]!.n;
      expect(hits).toBe(1);
    }

    // The raw bytes of the database file and its WAL, where committed pages may still live.
    const files = [env.dbPath, `${env.dbPath}-wal`].filter((f) => existsSync(f)).map((f) => readFileSync(f));
    expect(files.length).toBeGreaterThan(0);
    const haystack = Buffer.concat(files);
    expect(haystack.includes(Buffer.from(hashSessionToken(tokens[1]!)))).toBe(true);
    for (const token of tokens) {
      expect(haystack.includes(Buffer.from(token))).toBe(false);
      expect(haystack.includes(Buffer.from(token, 'base64url'))).toBe(false);
    }
  });

  it('a random source that returns the wrong number of bytes rejects and leaves nothing behind', async () => {
    const env = setup('wrong-length'); // one database is enough: after every rejection it must still be empty
    for (const length of [0, 31, 33, 64]) {
      const service = createIdentityService({ repository: env.repo, clock: env.clock, random: { randomBytes: () => new Uint8Array(length) }, ids: seededIds('w') });
      await expect(service.createAnonymousUser(), `${length} bytes`).rejects.toThrow(RangeError);
      expect(query(env, 'SELECT COUNT(*) AS n FROM users'), `${length} bytes`).toEqual([{ n: 0 }]);
      expect(query(env, 'SELECT COUNT(*) AS n FROM sessions'), `${length} bytes`).toEqual([{ n: 0 }]);
    }
    expect(env.repoCalls).toEqual([]); // rejected before the repository was reached
  });

  it('is atomic: a colliding token rejects the whole creation, no orphan user is left, and the first session still resolves', async () => {
    const env = setup('atomic');
    const fixedBytes = { randomBytes: () => new Uint8Array(32).fill(7) };
    const first = createIdentityService({ repository: env.repo, clock: env.clock, random: fixedBytes, ids: seededIds('a') });
    const second = createIdentityService({ repository: env.repo, clock: env.clock, random: fixedBytes, ids: seededIds('b') });
    const created = await first.createAnonymousUser();
    await expect(second.createAnonymousUser()).rejects.toThrow();
    expect(query(env, 'SELECT COUNT(*) AS n FROM users')).toEqual([{ n: 1 }]);
    expect(query(env, 'SELECT COUNT(*) AS n FROM sessions')).toEqual([{ n: 1 }]);
    expect(await env.service.resolveSession(created.token)).toEqual({ userId: created.userId });
  });
});

describe('resolveSession (ARC-ID-5, ARC-ID-12)', () => {
  it('resolves a live token to exactly {userId}', async () => {
    const env = setup('resolve');
    const { userId, token } = await env.service.createAnonymousUser();
    const other = await env.service.createAnonymousUser();
    const resolved = await env.service.resolveSession(token);
    expect(resolved).toEqual({ userId });
    expect(Object.keys(resolved!)).toEqual(['userId']);
    expect(await env.service.resolveSession(other.token)).toEqual({ userId: other.userId });
  });

  it('a well-formed token that was never issued is unknown: null, after a lookup (distinct from malformed)', async () => {
    const env = setup('unknown');
    await env.service.createAnonymousUser();
    env.repoCalls.length = 0;
    const neverIssued = 'Z'.repeat(43);
    expect(isWellFormedSessionToken(neverIssued)).toBe(true);
    expect(await env.service.resolveSession(neverIssued)).toBeNull();
    expect(env.repoCalls).toEqual(['find']);
  });

  it('ARC-ID-12: malformed values yield null without throwing and never reach the clock, the hash or the database', async () => {
    const env = setup('malformed');
    const { token } = await env.service.createAnonymousUser();
    let clockReads = 0;
    const counting: Clock = { now: () => (clockReads += 1, env.clock.now()) };
    const service = createIdentityService({ repository: env.repo, clock: counting, random: env.random, ids: seededIds('m') });
    env.repoCalls.length = 0;

    const cases: Record<string, unknown> = {
      empty: '',
      space: ' ',
      'whitespace only, 43 chars': ' '.repeat(43),
      'valid token with a leading space (43 chars)': ` ${token.slice(1)}`,
      'valid token plus trailing newline': `${token}\n`,
      'valid token plus CRLF': `${token}\r\n`,
      'padded base64 (42 chars + =)': `${token.slice(0, 42)}=`,
      'standard base64 alphabet (+)': `${token.slice(0, 42)}+`,
      'standard base64 alphabet (/)': `${token.slice(0, 42)}/`,
      'wrong charset (.)': `${token.slice(0, 42)}.`,
      'wrong charset (space inside)': `${token.slice(0, 20)} ${token.slice(21)}`,
      'NUL byte': `${token.slice(0, 42)}\0`,
      'too short (42)': token.slice(0, 42),
      'too short (1)': 'A',
      'too long (44)': `${token}A`,
      'too long (86, two tokens)': token + token,
      'non-ASCII, 43 code units': `${token.slice(0, 42)}é`,
      'non-ASCII CJK, 43 code units': '令'.repeat(43),
      'astral emoji, 43 code units': `${'😀'.repeat(21)}A`,
      '10 KB': 'A'.repeat(10 * 1024),
      '10 MB': 'A'.repeat(10 * 1024 * 1024),
      undefined: undefined,
      null: null,
      number: 42,
      object: { toString: () => token },
      array: [token],
    };
    for (const [name, value] of Object.entries(cases)) {
      await expect(service.resolveSession(value as string), name).resolves.toBeNull();
      await expect(service.touch(value as string), name).resolves.toBeUndefined();
      await expect(service.revoke(value as string), name).resolves.toBeUndefined();
    }

    // 300 seeded pseudo-random malformed strings over a mixed alphabet, never exactly 43 well-formed characters.
    const rng = seededRandom('fuzz');
    const alphabet = 'ABCabc019-_+/=. \t\n\0é令😀!@#$%^&*()';
    for (let i = 0; i < 300; i += 1) {
      const bytes = rng.randomBytes(32);
      const length = 1 + (bytes[0]! % 90);
      let value = '';
      for (let j = 0; j < length; j += 1) value += [...alphabet][bytes[1 + (j % 31)]! % [...alphabet].length];
      if (isWellFormedSessionToken(value)) continue;
      await expect(service.resolveSession(value), JSON.stringify(value)).resolves.toBeNull();
    }

    expect(env.repoCalls).toEqual([]);
    expect(clockReads).toBe(0);
    expect(await service.resolveSession(token)).not.toBeNull();
    expect(env.repoCalls).toEqual(['find']);
  });

  it('a 10 MB value is rejected by the length check in bounded time', async () => {
    const env = setup('huge');
    const huge = 'A'.repeat(10 * 1024 * 1024);
    const started = performance.now();
    for (let i = 0; i < 50; i += 1) expect(await env.service.resolveSession(huge)).toBeNull();
    expect(performance.now() - started).toBeLessThan(1000);
    expect(env.repoCalls).toEqual([]);
  });

  it('ARC-ID-12: a DISABLED user\'s session does not resolve or get touched; re-enabling restores it', async () => {
    const env = setup('disabled');
    const { userId, token } = await env.service.createAnonymousUser();
    operatorSql(env, "UPDATE users SET status = 'DISABLED' WHERE id = ?", userId);
    env.clock.set(T0 + 5 * HOUR);
    expect(await env.service.resolveSession(token)).toBeNull();
    await env.service.touch(token);
    expect(userRow(env, userId).last_seen_at).toBe(iso(T0));
    expect(sessionRow(env, token).last_seen_at).toBe(iso(T0));
    operatorSql(env, "UPDATE users SET status = 'ACTIVE' WHERE id = ?", userId);
    expect(await env.service.resolveSession(token)).toEqual({ userId });
  });
});

describe('expiry with an injected Clock (ARC-ID-11, ARC-ID-12)', () => {
  it('expires_at = creation + 15 552 000 s; live one millisecond before, dead at the boundary and after', async () => {
    const env = setup('expiry');
    const { userId, token } = await env.service.createAnonymousUser();
    expect(sessionRow(env, token).expires_at).toBe(iso(T0 + LIFETIME_MS));
    env.clock.set(T0 + LIFETIME_MS - 1);
    expect(await env.service.resolveSession(token)).toEqual({ userId });
    env.clock.set(T0 + LIFETIME_MS); // `expires_at > now` is strict
    expect(await env.service.resolveSession(token)).toBeNull();
    env.clock.set(T0 + LIFETIME_MS + 1);
    expect(await env.service.resolveSession(token)).toBeNull();
    env.clock.set(T0 + 181 * DAY);
    expect(await env.service.resolveSession(token)).toBeNull();
  });

  it('nothing revives an expired session: touch and repeated resolves change no timestamp', async () => {
    const env = setup('no-revive');
    const { userId, token } = await env.service.createAnonymousUser();
    const before = { session: sessionRow(env, token), user: userRow(env, userId) };
    env.clock.set(T0 + 200 * DAY);
    await env.service.touch(token);
    expect(await env.service.resolveSession(token)).toBeNull();
    expect(await env.service.resolveSession(token)).toBeNull();
    expect(sessionRow(env, token)).toEqual(before.session);
    expect(userRow(env, userId)).toEqual(before.user);
    env.clock.set(T0 + 1000); // even a clock that runs back inside the window cannot un-expire a stored row, but here it is simply live again
    expect(await env.service.resolveSession(token)).toEqual({ userId });
  });

  it('never extends a session: touching and resolving at +25 h, +100 d leave expires_at alone (renewal is a separate step)', async () => {
    const env = setup('no-renewal');
    const { token } = await env.service.createAnonymousUser();
    for (const offset of [23 * HOUR, 25 * HOUR, 100 * DAY]) {
      env.clock.set(T0 + offset);
      await env.service.resolveSession(token);
      await env.service.touch(token);
      expect(sessionRow(env, token).expires_at).toBe(iso(T0 + LIFETIME_MS));
    }
  });
});

describe('touch throttling (ARC-ID-11: last_seen_at written at most once per 3 600 s)', () => {
  it('writes nothing inside the window, writes at exactly 3 600 s (boundary >=), then throttles again from the new value', async () => {
    const env = setup('throttle');
    const { userId, token } = await env.service.createAnonymousUser();
    const seen = (): string[] => [sessionRow(env, token).last_seen_at, userRow(env, userId).last_seen_at];
    expect(seen()).toEqual([iso(T0), iso(T0)]);

    env.repoCalls.length = 0;
    env.clock.set(T0 + 1);
    expect(await env.service.resolveSession(token)).toEqual({ userId });
    env.clock.set(T0 + 30 * 60_000);
    expect(await env.service.resolveSession(token)).toEqual({ userId });
    await env.service.touch(token);
    env.clock.set(T0 + HOUR - 1);
    expect(await env.service.resolveSession(token)).toEqual({ userId });
    expect(seen()).toEqual([iso(T0), iso(T0)]);
    expect(env.repoCalls.filter((c) => c === 'recordSeen')).toEqual([]); // no write was even attempted

    env.clock.set(T0 + HOUR);
    expect(await env.service.resolveSession(token)).toEqual({ userId });
    expect(seen()).toEqual([iso(T0 + HOUR), iso(T0 + HOUR)]);
    expect(env.repoCalls.filter((c) => c === 'recordSeen')).toHaveLength(1);

    env.clock.set(T0 + HOUR + 59 * 60_000);
    await env.service.resolveSession(token);
    expect(seen()).toEqual([iso(T0 + HOUR), iso(T0 + HOUR)]);
    env.clock.set(T0 + 2 * HOUR);
    expect(await env.service.resolveSession(token)).toEqual({ userId });
    expect(seen()).toEqual([iso(T0 + 2 * HOUR), iso(T0 + 2 * HOUR)]);
    expect(sessionRow(env, token).expires_at).toBe(iso(T0 + LIFETIME_MS));
    expect(userRow(env, userId).created_at).toBe(iso(T0));
  });

  it('touch(token) throttles the same way and only for live sessions; unknown, revoked and expired ones write nothing', async () => {
    const env = setup('touch');
    const a = await env.service.createAnonymousUser();
    const b = await env.service.createAnonymousUser();
    env.clock.set(T0 + 2 * HOUR);
    await env.service.touch(a.token);
    expect(sessionRow(env, a.token).last_seen_at).toBe(iso(T0 + 2 * HOUR));
    expect(userRow(env, a.userId).last_seen_at).toBe(iso(T0 + 2 * HOUR));
    // b was not touched
    expect(userRow(env, b.userId).last_seen_at).toBe(iso(T0));
    await env.service.revoke(b.token);
    env.clock.set(T0 + 4 * HOUR);
    await env.service.touch(b.token);
    await env.service.touch('Q'.repeat(43));
    expect(userRow(env, b.userId).last_seen_at).toBe(iso(T0));
    expect(sessionRow(env, b.token).last_seen_at).toBe(iso(T0));
  });

  it('the repository guard is atomic: recordSeen never writes over a value newer than the cutoff', async () => {
    const env = setup('atomic-touch');
    const { userId, token } = await env.service.createAnonymousUser();
    const live = env.repo.findLiveSession(hashSessionToken(token), iso(T0))!;
    env.repo.recordSeen(live, iso(T0 + 10 * HOUR), iso(T0 - 1)); // stored value T0 is newer than the cutoff: no write
    expect(userRow(env, userId).last_seen_at).toBe(iso(T0));
    env.repo.recordSeen(live, iso(T0 + 10 * HOUR), iso(T0)); // stored value <= cutoff: written
    expect(userRow(env, userId).last_seen_at).toBe(iso(T0 + 10 * HOUR));
    expect(sessionRow(env, token).last_seen_at).toBe(iso(T0 + 10 * HOUR));
  });

  it('a clock that runs backwards writes nothing', async () => {
    const env = setup('backwards');
    const { userId, token } = await env.service.createAnonymousUser();
    env.clock.set(T0 + 3 * HOUR);
    await env.service.resolveSession(token);
    env.clock.set(T0 + HOUR);
    await env.service.resolveSession(token);
    expect(userRow(env, userId).last_seen_at).toBe(iso(T0 + 3 * HOUR));
  });
});

describe('revoke (ARC-ID-14)', () => {
  it('sets revoked_at once from the Clock, keeps the row, and the token never resolves again', async () => {
    const env = setup('revoke');
    const { userId, token } = await env.service.createAnonymousUser();
    const other = await env.service.createAnonymousUser();
    env.clock.set(T0 + 10_000);
    expect(await env.service.resolveSession(token)).toEqual({ userId });
    await env.service.revoke(token);
    expect(await env.service.resolveSession(token)).toBeNull();
    const row = sessionRow(env, token);
    expect(row.revoked_at).toBe(iso(T0 + 10_000));
    expect(query(env, 'SELECT COUNT(*) AS n FROM sessions')).toEqual([{ n: 2 }]);
    expect(query(env, 'SELECT COUNT(*) AS n FROM users')).toEqual([{ n: 2 }]);
    expect(userRow(env, userId).status).toBe('ACTIVE');
    // isolated: another user's session is unaffected
    expect(await env.service.resolveSession(other.token)).toEqual({ userId: other.userId });
    expect(sessionRow(env, other.token).revoked_at).toBeNull();
    // even at a later time and after the throttle window, a revoked token stays dead and is not touched
    env.clock.set(T0 + 5 * HOUR);
    expect(await env.service.resolveSession(token)).toBeNull();
    expect(sessionRow(env, token).last_seen_at).toBe(iso(T0));
  });

  it('is idempotent and SET-ONCE: a second revoke keeps the first revoked_at; unknown tokens are ignored without error', async () => {
    const env = setup('revoke-twice');
    const { token } = await env.service.createAnonymousUser();
    env.clock.set(T0 + 1000);
    await env.service.revoke(token);
    env.clock.set(T0 + 9000);
    await env.service.revoke(token);
    expect(sessionRow(env, token).revoked_at).toBe(iso(T0 + 1000));
    await expect(env.service.revoke('Z'.repeat(43))).resolves.toBeUndefined();
    expect(query(env, 'SELECT COUNT(*) AS n FROM sessions WHERE revoked_at IS NOT NULL')).toEqual([{ n: 1 }]);
  });
});

/**
 * Each creation is one real durable commit (`synchronous = FULL`, ~1.1 fsync measured per creation), so these two tests are
 * bounded by disk latency: about 2 s of CPU plus 1 100 fsyncs each (measured: 2 s at 0 ms per fsync, 44 s at 40 ms per
 * fsync). The default 5 s cannot hold on a contended disk and the earlier 120 s ran out at ~100 ms per fsync; this local
 * limit (these two tests only) still ends a hang deterministically after five minutes. The 1 000 count is not reduced.
 */
const UNIQUENESS_TIMEOUT_MS = 300_000;

describe('uniqueness of 1 000 creations (ARC-ID-2, ARC-ENT-1a)', () => {
  it('seeded sources: 1 000 distinct tokens, user ids, session ids and hashes in the database; every token resolves to its own user', async () => {
    const env = setup('uniq-seeded');
    const created: { userId: string; token: string }[] = [];
    for (let i = 0; i < 1000; i += 1) created.push(await env.service.createAnonymousUser());
    expect(new Set(created.map((c) => c.token)).size).toBe(1000);
    expect(new Set(created.map((c) => c.userId)).size).toBe(1000);
    expect(created.every((c) => TOKEN.test(c.token) && UUID_V4.test(c.userId))).toBe(true);
    expect(query(env, 'SELECT COUNT(*) AS n, COUNT(DISTINCT token_hash) AS h, COUNT(DISTINCT id) AS s, COUNT(DISTINCT user_id) AS u FROM sessions')).toEqual([{ n: 1000, h: 1000, s: 1000, u: 1000 }]);
    expect(query(env, 'SELECT COUNT(*) AS n, COUNT(DISTINCT id) AS d FROM users')).toEqual([{ n: 1000, d: 1000 }]);
    const users = new Set(query<{ id: string }>(env, 'SELECT id FROM users').map((r) => r.id));
    expect(created.every((c) => users.has(c.userId))).toBe(true);
    for (const c of created) expect(await env.service.resolveSession(c.token)).toEqual({ userId: c.userId });
  }, UNIQUENESS_TIMEOUT_MS);

  it('real CSPRNG and real UUIDs (production providers): 1 000 distinct tokens and ids, all resolvable', async () => {
    const env = setup('uniq-real');
    const service = createIdentityService({ repository: env.repo, clock: env.clock });
    const created: { userId: string; token: string }[] = [];
    for (let i = 0; i < 1000; i += 1) created.push(await service.createAnonymousUser());
    expect(new Set(created.map((c) => c.token)).size).toBe(1000);
    expect(new Set(created.map((c) => c.userId)).size).toBe(1000);
    expect(created.every((c) => TOKEN.test(c.token) && UUID_V4.test(c.userId))).toBe(true);
    expect(query(env, 'SELECT COUNT(DISTINCT id) AS s FROM sessions')).toEqual([{ s: 1000 }]);
    expect(await service.resolveSession(created[0]!.token)).toEqual({ userId: created[0]!.userId });
    expect(await service.resolveSession(created[999]!.token)).toEqual({ userId: created[999]!.userId });
  }, UNIQUENESS_TIMEOUT_MS);
});

describe('error boundary: infrastructure failures are not "unknown session" (ARC-ID-5 vs ARC-API-6 503)', () => {
  it('a closed database rejects every store-touching call, never resolves to null, and never leaks the token; malformed input is still null', async () => {
    const env = setup('closed');
    const { token } = await env.service.createAnonymousUser();
    env.db.close();
    for (const call of [
      () => env.service.resolveSession(token),
      () => env.service.touch(token),
      () => env.service.revoke(token),
      () => env.service.createAnonymousUser(),
    ]) {
      const failure = await call().then(
        () => null,
        (error: unknown) => error,
      );
      expect(failure).toBeInstanceOf(Error);
      const text = `${(failure as Error).name} ${(failure as Error).message} ${String((failure as Error).stack)}`;
      expect(text).not.toContain(token);
      expect(text).not.toContain(hashSessionToken(token));
    }
    await expect(env.service.resolveSession('not a token')).resolves.toBeNull();
  });
});

describe('repository surface (ARC-DB-4)', () => {
  it('exposes exactly the four port methods plus the renewal method, and no driver handle', () => {
    const env = setup('surface');
    expect(Object.keys(createIdentityRepository(env.db)).sort()).toEqual(['createUserWithSession', 'findLiveSession', 'recordSeen', 'renewSession', 'revokeSession']);
  });
});
