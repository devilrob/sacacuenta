/** Author: Roberto Martin — www.getconnection.us */
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, afterEach, beforeAll, beforeEach, expect } from 'vitest';
import type { Clock, IdGenerator, RandomSource } from '../../src/domain/identity';
import { DATABASE_FILE_NAME, closeDatabase, openDatabase, type Database } from '../../src/server/db';
import { runMigrations } from '../../src/server/db/migrate';
import { createIdentityRepository, type RenewableIdentityRepository } from '../../src/server/db/identity-repository';
import { createRenewableIdentityService, hashSessionToken, type RenewableIdentityService } from '../../src/server/identity/service';

/**
 * Shared support for the tests: a fake Clock, deterministic seeded byte/id streams (never used in production), and a
 * real, fully migrated SQLite database per test that starts from a byte copy of ONE database built once by the real migration
 * runner (the template strategy: applying migrations per test is fsync-bound and made durations proportional to disk latency).
 */

export const T0 = Date.UTC(2030, 0, 15, 12, 0, 0, 0);
export const HOUR = 3_600_000;
export const DAY = 24 * HOUR;
export const LIFETIME_MS = 180 * DAY;
export const iso = (ms: number): string => new Date(ms).toISOString();

export const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
export const TOKEN = /^[A-Za-z0-9_-]{43}$/;

export class FakeClock implements Clock {
  constructor(private ms: number = T0) {}
  now(): Date {
    return new Date(this.ms);
  }
  set(ms: number): void {
    this.ms = ms;
  }
}

export function seededRandom(seed: string): RandomSource {
  let counter = 0;
  return { randomBytes: (length) => new Uint8Array(createHash('sha256').update(`${seed}:bytes:${counter++}`).digest().subarray(0, length)) };
}

export function seededIds(seed: string): IdGenerator {
  let counter = 0;
  return {
    newId() {
      const h = createHash('sha256').update(`${seed}:id:${counter++}`).digest('hex');
      return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-${'89ab'[parseInt(h[16] ?? '0', 16) % 4]}${h.slice(17, 20)}-${h.slice(20, 32)}`;
    },
  };
}

export interface SessionEnv {
  readonly dir: string;
  readonly dbPath: string;
  readonly db: Database;
  readonly clock: FakeClock;
  readonly repo: RenewableIdentityRepository;
  readonly identity: RenewableIdentityService;
}

let templateDir = '';
let templatePath = '';
const temps: string[] = [];

/** Call once at the top level of a test file: builds the migrated template and cleans every database after each test. */
export function installMigratedTemplate(): void {
  beforeAll(() => {
    templateDir = mkdtempSync(join(tmpdir(), 'sacacuenta-session-template-'));
    const db = openDatabase({ dataDir: templateDir });
    expect(runMigrations(db).applied).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20]);
    closeDatabase();
    expect(readdirSync(templateDir)).toEqual([DATABASE_FILE_NAME]); // WAL folded in: this one file is a complete database
    templatePath = join(templateDir, DATABASE_FILE_NAME);
  });
  beforeEach(() => closeDatabase());
  afterEach(() => {
    closeDatabase();
    for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
  });
  afterAll(() => {
    closeDatabase();
    rmSync(templateDir, { recursive: true, force: true });
  });
}

/** A fresh migrated database (byte copy of the template) with the real repository and a renewable service on a fake clock. */
export function newSessionEnv(seed = 'session'): SessionEnv {
  const dir = mkdtempSync(join(tmpdir(), 'sacacuenta-session-'));
  temps.push(dir);
  copyFileSync(templatePath, join(dir, DATABASE_FILE_NAME));
  const db = openDatabase({ dataDir: dir });
  expect(runMigrations(db).applied, 'the template copy is complete and current').toEqual([]);
  const clock = new FakeClock();
  const repo = createIdentityRepository(db);
  const identity = createRenewableIdentityService({ repository: repo, clock, random: seededRandom(seed), ids: seededIds(seed) });
  return { dir, dbPath: join(dir, DATABASE_FILE_NAME), db, clock, repo, identity };
}

/** A migrated database directory only (no open connection), for tests that drive the default wiring through DATA_DIR. */
export function newMigratedDataDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'sacacuenta-session-dir-'));
  temps.push(dir);
  copyFileSync(templatePath, join(dir, DATABASE_FILE_NAME));
  return dir;
}

export function tempDir(prefix = 'sacacuenta-session-tmp-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

/** Test-side inspection through a separate read-only connection. */
export function query<T = Record<string, unknown>>(dbPath: string, sqlText: string, ...params: (string | number)[]): T[] {
  const inspector = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return inspector.prepare(sqlText).all(...params) as T[];
  } finally {
    inspector.close();
  }
}

/** Test-side "operator" write (for example disabling a user), through a separate connection. */
export function operatorSql(dbPath: string, sqlText: string, ...params: (string | number)[]): void {
  const operator = new DatabaseSync(dbPath);
  try {
    operator.prepare(sqlText).run(...params);
  } finally {
    operator.close();
  }
}

export const count = (dbPath: string, table: 'users' | 'sessions'): number => (query<{ n: number }>(dbPath, `SELECT COUNT(*) AS n FROM ${table}`)[0] as { n: number }).n;

export function sessionRow(dbPath: string, token: string): { user_id: string; last_seen_at: string; expires_at: string; revoked_at: string | null } {
  const rows = query<{ user_id: string; last_seen_at: string; expires_at: string; revoked_at: string | null }>(
    dbPath,
    'SELECT user_id, last_seen_at, expires_at, revoked_at FROM sessions WHERE token_hash = ?',
    hashSessionToken(token),
  );
  expect(rows).toHaveLength(1);
  return rows[0] as (typeof rows)[number];
}

/** The token carried by a `Set-Cookie` header value produced by the session integration. */
export function cookieToken(setCookie: string): string {
  const first = setCookie.split(';')[0] as string;
  return first.slice(first.indexOf('=') + 1);
}

export function cookieName(setCookie: string): string {
  const first = setCookie.split(';')[0] as string;
  return first.slice(0, first.indexOf('='));
}

/** True when the plaintext string occurs anywhere in the database or WAL bytes. */
export function fileBytesContain(dbPath: string, needle: string): boolean {
  const haystack = Buffer.concat([dbPath, `${dbPath}-wal`].filter((f) => existsSync(f)).map((f) => readFileSync(f)));
  return haystack.includes(Buffer.from(needle));
}
