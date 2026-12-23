/** Author: Roberto Martin — www.getconnection.us */
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ManualRateError,
  createManualRateService,
  type CreateManualRateInput,
  type ManualRate,
  type ManualRateErrorCode,
  type ManualRateService,
} from '../../src/domain/rates/manual';
import { closeDatabase, openDatabase, type Database } from '../../src/server/db/connection';
import { createManualRateRepository } from '../../src/server/db/manual-rate-repository';
import { runMigrations } from '../../src/server/db/migrate';
import { ManualRateProvider } from '../../src/server/providers/manual';
import { selectExchangeRateProvider } from '../../src/server/providers/registry';

/**
 * Manual rates (ARC-RATE-11, ARC-ENT-7, ARC-ENT-1, ARC-NUM-3): OVERRIDE and FALLBACK entries with
 * provenance, expiry and one-time revocation, stored append-only in `manual_rates` on the real managed SQLite
 * database, and exposed per mode by `ManualRateProvider`. Time is an injected fake clock; resolution order is tested separately.
 */

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const T0 = '2026-09-22T10:00:00.000Z';

const dirs: string[] = [];
const raws: DatabaseSync[] = [];
afterEach(() => {
  for (const raw of raws.splice(0)) raw.close();
  closeDatabase();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function dataDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'sacacuenta-manual-'));
  dirs.push(dir);
  return dir;
}

function migratedDb(dir: string): Database {
  const db = openDatabase({ dataDir: dir });
  runMigrations(db);
  return db;
}

/** A plain `node:sqlite` handle on the migrated file, so the schema itself (not the domain) is under test. */
function rawDb(dir: string): DatabaseSync {
  const raw = new DatabaseSync(join(dir, 'sacacuenta.sqlite'));
  raws.push(raw);
  return raw;
}

interface Harness {
  readonly dir: string;
  readonly service: ManualRateService;
  setNow(iso: string): void;
}

function harness(dir = dataDir()): Harness {
  let now = new Date(T0);
  const service = createManualRateService({
    repository: createManualRateRepository(migratedDb(dir)),
    clock: { now: () => new Date(now.getTime()) },
    ids: { newId: () => randomUUID() },
  });
  return { dir, service, setNow: (iso) => { now = new Date(iso); } };
}

function input(overrides: Partial<Record<keyof CreateManualRateInput, unknown>> = {}): CreateManualRateInput {
  return { code: 'USD', cupPerUnit: '710.00', mode: 'OVERRIDE', reason: 'Street rate check', createdBy: 'admin:owner', ...overrides };
}

function errorCode(work: () => unknown): ManualRateErrorCode | 'NO_ERROR' {
  try {
    work();
  } catch (error) {
    expect(error).toBeInstanceOf(ManualRateError);
    return (error as ManualRateError).code;
  }
  return 'NO_ERROR';
}

function rawInsert(raw: DatabaseSync, overrides: Record<string, string | null> = {}): void {
  const row: Record<string, string | null> = {
    id: randomUUID(),
    code: 'USD',
    cup_per_unit: '710.00',
    mode: 'OVERRIDE',
    reason: 'raw probe',
    created_by: 'admin:owner',
    created_at: T0,
    expires_at: null,
    revoked_at: null,
    ...overrides,
  };
  raw.prepare(
    `INSERT INTO manual_rates (id, code, cup_per_unit, mode, reason, created_by, created_at, expires_at, revoked_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(row.id, row.code, row.cup_per_unit, row.mode, row.reason, row.created_by, row.created_at, row.expires_at, row.revoked_at);
}

describe('manual_rates schema (ARC-ENT-7, ARC-ENT-1, ARC-NUM-3, migration 0003)', () => {
  it('creates the ARC-ENT-7 columns as a STRICT table with the (code, mode, created_at DESC) index', () => {
    const dir = dataDir();
    migratedDb(dir);
    closeDatabase();
    const raw = rawDb(dir);
    const columns = raw.prepare('PRAGMA table_info(manual_rates)').all().map((c) => [c['name'], c['type'], c['notnull']]);
    expect(columns).toEqual([
      ['id', 'TEXT', 1],
      ['code', 'TEXT', 1],
      ['cup_per_unit', 'TEXT', 1],
      ['mode', 'TEXT', 1],
      ['reason', 'TEXT', 1],
      ['created_by', 'TEXT', 1],
      ['created_at', 'TEXT', 1],
      ['expires_at', 'TEXT', 0],
      ['revoked_at', 'TEXT', 0],
    ]);
    expect(raw.prepare("SELECT strict FROM pragma_table_list WHERE name = 'manual_rates'").get()).toEqual({ strict: 1 });
    const indexed = raw.prepare("PRAGMA index_xinfo('manual_rates_code_mode_created_at_idx')").all().filter((c) => c['key'] === 1);
    expect(indexed.map((c) => [c['name'], c['desc']])).toEqual([['code', 0], ['mode', 0], ['created_at', 1]]);
  });

  it('accepts a valid row and rejects each column outside its contract at the storage layer', () => {
    const dir = dataDir();
    migratedDb(dir);
    closeDatabase();
    const raw = rawDb(dir);
    rawInsert(raw);
    rawInsert(raw, { cup_per_unit: '0.000001', expires_at: '2026-09-22T10:00:00.001Z', mode: 'FALLBACK' });
    rawInsert(raw, { cup_per_unit: '999999999.999999', reason: 'x'.repeat(500), created_by: `admin:${'a'.repeat(64)}` });

    const rejected: Record<string, string | null>[] = [
      { id: 'not-a-uuid' },
      { id: randomUUID().toUpperCase() },
      { code: 'CUP' },
      { code: 'usd' },
      { cup_per_unit: '0' },
      { cup_per_unit: '0.0' },
      { cup_per_unit: '00.5' },
      { cup_per_unit: '01' },
      { cup_per_unit: '1.1234567' },
      { cup_per_unit: '1000000000' },
      { cup_per_unit: '1e3' },
      { cup_per_unit: '-1' },
      { cup_per_unit: ' 1' },
      { cup_per_unit: '1.' },
      { cup_per_unit: '.5' },
      { mode: 'override' },
      { mode: 'BOTH' },
      { reason: '' },
      { reason: ' padded' },
      { reason: 'padded\n' },
      { reason: 'x'.repeat(501) },
      { created_by: 'owner' },
      { created_by: 'admin:ab' },
      { created_by: 'user:alice' },
      { created_by: 'admin:bad name' },
      { created_by: `admin:${'a'.repeat(65)}` },
      { created_at: '2026-09-22T10:00:00Z' },
      { expires_at: T0 },
      { expires_at: '2026-09-22T09:59:59.999Z' },
      { expires_at: 'tomorrow' },
      { revoked_at: '2026-09-22 10:00:00' },
    ];
    for (const overrides of rejected) expect(() => rawInsert(raw, overrides), JSON.stringify(overrides)).toThrow(/CHECK constraint failed/);
    expect(raw.prepare('SELECT count(*) AS n FROM manual_rates').get()).toEqual({ n: 3 });
  });

  it('is append-only: DELETE and every UPDATE fail except the single NULL -> timestamp revocation (ARC-RATE-11)', () => {
    const dir = dataDir();
    migratedDb(dir);
    closeDatabase();
    const raw = rawDb(dir);
    const id = randomUUID();
    rawInsert(raw, { id });
    const row = () => raw.prepare('SELECT * FROM manual_rates WHERE id = ?').get(id);
    const before = row();

    expect(() => raw.prepare('DELETE FROM manual_rates WHERE id = ?').run(id)).toThrow(/append-only: DELETE is not allowed/);
    for (const assignment of [
      "cup_per_unit = '720.00'",
      "mode = 'FALLBACK'",
      "reason = 'edited'",
      "created_by = 'admin:other'",
      "created_at = '2026-09-22T11:00:00.000Z'",
      "expires_at = '2026-09-23T10:00:00.000Z'",
      "code = 'EUR'",
      "revoked_at = '2026-09-22T12:00:00.000Z', reason = 'edited'",
    ]) {
      expect(() => raw.prepare(`UPDATE manual_rates SET ${assignment} WHERE id = ?`).run(id), assignment).toThrow(/immutable/);
    }
    expect(row()).toEqual(before);

    raw.prepare('UPDATE manual_rates SET revoked_at = ? WHERE id = ?').run('2026-09-22T12:00:00.000Z', id);
    expect(row()).toEqual({ ...before, revoked_at: '2026-09-22T12:00:00.000Z' });
    expect(() => raw.prepare('UPDATE manual_rates SET revoked_at = ? WHERE id = ?').run('2026-09-22T13:00:00.000Z', id)).toThrow(/immutable/);
    expect(() => raw.prepare('UPDATE manual_rates SET revoked_at = NULL WHERE id = ?').run(id)).toThrow(/immutable/);
    expect(() => raw.prepare('DELETE FROM manual_rates').run()).toThrow(/append-only/);
    expect(row()).toEqual({ ...before, revoked_at: '2026-09-22T12:00:00.000Z' });
  });
});

describe('ManualRateService.create (ARC-RATE-11, ARC-NUM-3, ARC-ENT-1)', () => {
  it('stores an immutable entry with injected id/time, verbatim decimal, trimmed reason and admin provenance', () => {
    const { service } = harness();
    const created = service.create(input({ reason: '  Market check at the counter \n', expiresAt: '2026-09-23T10:00:00.000Z' }));
    expect(created).toEqual({
      id: created.id,
      code: 'USD',
      cupPerUnit: '710.00',
      mode: 'OVERRIDE',
      reason: 'Market check at the counter',
      createdBy: 'admin:owner',
      createdAt: T0,
      expiresAt: '2026-09-23T10:00:00.000Z',
      revokedAt: null,
    });
    expect(created.id).toMatch(UUID_V4);
    expect(service.history('USD')).toEqual([created]);
  });

  it('accepts ARC-NUM-3 boundary rates verbatim and rejects every invalid decimal without coercion', () => {
    const { service } = harness();
    for (const rate of ['0.000001', '1', '0.5', '710.00', '999999999.999999']) {
      expect(service.create(input({ cupPerUnit: rate })).cupPerUnit).toBe(rate);
    }
    const invalid: unknown[] = ['0', '0.0', '0.000000', '00', '01', '00.5', '1e3', 'NaN', 'Infinity', '0x10', '1,5', ' 1', '1 ',
      '+1', '-1', '-0', '.5', '1.', '1.1234567', '1000000000', '', 710, 710.5, null, undefined];
    for (const rate of invalid) expect(errorCode(() => service.create(input({ cupPerUnit: rate }))), String(rate)).toBe('INVALID_RATE');
    expect(service.history('USD')).toHaveLength(5);
  });

  it('requires a reason of 1–500 characters after trimming', () => {
    const { service } = harness();
    for (const reason of [undefined, null, 42, '', '   ', '\t\n', 'x'.repeat(501), ` ${'x'.repeat(501)} `]) {
      expect(errorCode(() => service.create(input({ reason }))), JSON.stringify(reason)).toBe('INVALID_REASON');
    }
    expect(service.create(input({ reason: 'x' })).reason).toBe('x');
    expect(service.create(input({ reason: ` ${'x'.repeat(500)} ` })).reason).toBe('x'.repeat(500));
    // Characters, not UTF-16 units: 500 accented letters and 500 astral-plane symbols are both exactly 500.
    expect(service.create(input({ reason: 'é'.repeat(500) })).reason).toHaveLength(500);
    expect([...service.create(input({ reason: '💵'.repeat(500) })).reason]).toHaveLength(500);
    expect(errorCode(() => service.create(input({ reason: '💵'.repeat(501) })))).toBe('INVALID_REASON');
  });

  it('requires createdBy = admin:<ADMIN_USERNAME>, a quotable registry code and an explicit mode', () => {
    const { service } = harness();
    for (const createdBy of [undefined, '', 'owner', 'admin:', 'admin:ab', 'user:alice', 'admin:bad name', `admin:${'a'.repeat(65)}`, 'ADMIN:owner']) {
      expect(errorCode(() => service.create(input({ createdBy }))), String(createdBy)).toBe('INVALID_CREATED_BY');
    }
    expect(service.create(input({ createdBy: 'admin:ops.team-1_x' })).createdBy).toBe('admin:ops.team-1_x');
    for (const code of ['CUP', 'usd', 'XYZ', '', undefined]) expect(errorCode(() => service.create(input({ code }))), String(code)).toBe('INVALID_CODE');
    for (const mode of ['override', 'fallback', 'BOTH', '', undefined]) expect(errorCode(() => service.create(input({ mode }))), String(mode)).toBe('INVALID_MODE');
  });

  it('rejects expiresAt at or before createdAt, and any non-ISO-UTC-millisecond value', () => {
    const { service } = harness();
    for (const expiresAt of [T0, '2026-09-22T09:59:59.999Z', '2026-09-21T10:00:00.000Z', '2026-09-23T10:00:00Z', '2026-09-23', 'tomorrow', 1790000000000, '']) {
      expect(errorCode(() => service.create(input({ expiresAt }))), String(expiresAt)).toBe('INVALID_EXPIRES_AT');
    }
    expect(service.create(input({ expiresAt: '2026-09-22T10:00:00.001Z' })).expiresAt).toBe('2026-09-22T10:00:00.001Z');
    expect(service.create(input({ expiresAt: null })).expiresAt).toBeNull();
    expect(service.create(input()).expiresAt).toBeNull();
  });
});

describe('ManualRateService.activeFor / revoke / history (ARC-RATE-11)', () => {
  it('expiry: an entry is active while expiresAt > now and inactive from expiresAt onward', () => {
    const { service } = harness();
    const entry = service.create(input({ expiresAt: '2026-09-22T12:00:00.000Z' }));
    expect(service.activeFor('USD', new Date('2026-09-22T11:59:59.999Z')).OVERRIDE).toEqual(entry);
    expect(service.activeFor('USD', new Date('2026-09-22T12:00:00.000Z')).OVERRIDE).toBeNull();
    expect(service.activeFor('USD', new Date('2026-09-23T00:00:00.000Z')).OVERRIDE).toBeNull();
    expect(service.history('USD')).toEqual([entry]);
  });

  it('multiple entries: the newest active wins per (code, mode); older ones return when newer are revoked or expired', () => {
    const h = harness();
    const { service } = h;
    const oldOverride = service.create(input({ cupPerUnit: '700.00' }));
    h.setNow('2026-09-22T10:05:00.000Z');
    const oldFallback = service.create(input({ cupPerUnit: '690.00', mode: 'FALLBACK' }));
    h.setNow('2026-09-22T10:10:00.000Z');
    const newOverride = service.create(input({ cupPerUnit: '720.00', expiresAt: '2026-09-22T11:00:00.000Z' }));
    const eur = service.create(input({ code: 'EUR', cupPerUnit: '810.00' }));
    h.setNow('2026-09-22T10:20:00.000Z');
    const newFallback = service.create(input({ cupPerUnit: '695.00', mode: 'FALLBACK' }));

    const at = new Date('2026-09-22T10:30:00.000Z');
    expect(service.activeFor('USD', at)).toEqual({ OVERRIDE: newOverride, FALLBACK: newFallback });
    expect(service.activeFor('EUR', at)).toEqual({ OVERRIDE: eur, FALLBACK: null });
    expect(service.activeFor('MLC', at)).toEqual({ OVERRIDE: null, FALLBACK: null });

    // The newer OVERRIDE expires: the older OVERRIDE is active again; FALLBACK is independent.
    expect(service.activeFor('USD', new Date('2026-09-22T11:00:00.000Z'))).toEqual({ OVERRIDE: oldOverride, FALLBACK: newFallback });
    // Revoking the newer FALLBACK exposes the older FALLBACK.
    service.revoke(newFallback.id);
    expect(service.activeFor('USD', at)).toEqual({ OVERRIDE: newOverride, FALLBACK: oldFallback });
  });

  it('equal createdAt: the tie is broken deterministically by the greater id', () => {
    const dir = dataDir();
    let next = 0;
    const ids = ['11111111-1111-4111-8111-111111111111', 'ffffffff-ffff-4fff-bfff-ffffffffffff', '88888888-8888-4888-8888-888888888888'];
    const service = createManualRateService({
      repository: createManualRateRepository(migratedDb(dir)),
      clock: { now: () => new Date(T0) },
      ids: { newId: () => ids[next++]! },
    });
    for (const rate of ['700.00', '710.00', '720.00']) service.create(input({ cupPerUnit: rate }));
    const winner = service.activeFor('USD', new Date(T0)).OVERRIDE;
    expect(winner?.id).toBe('ffffffff-ffff-4fff-bfff-ffffffffffff');
    expect(winner?.cupPerUnit).toBe('710.00');
    expect(service.history('USD').map((entry) => entry.id)).toEqual([ids[1], ids[2], ids[0]]);
  });

  it('revocation sets revokedAt once from the clock, excludes the entry from activeFor, and keeps it in history', () => {
    const h = harness();
    const entry = h.service.create(input());
    h.setNow('2026-09-22T10:30:00.000Z');
    const revoked = h.service.revoke(entry.id);
    expect(revoked).toEqual({ ...entry, revokedAt: '2026-09-22T10:30:00.000Z' });
    expect(h.service.activeFor('USD', new Date('2026-09-22T10:31:00.000Z')).OVERRIDE).toBeNull();
    // Revocation is not time-scoped: the entry is inactive for any `now`.
    expect(h.service.activeFor('USD', new Date(T0)).OVERRIDE).toBeNull();
    expect(h.service.history('USD')).toEqual([revoked]);

    h.setNow('2026-09-22T11:00:00.000Z');
    expect(errorCode(() => h.service.revoke(entry.id))).toBe('ALREADY_REVOKED');
    expect(h.service.history('USD')).toEqual([revoked]);
    expect(errorCode(() => h.service.revoke(randomUUID()))).toBe('NOT_FOUND');
  });

  it('entries are never deleted: history keeps active, expired and revoked entries, newest first', () => {
    const h = harness();
    const first = h.service.create(input({ expiresAt: '2026-09-22T10:01:00.000Z' }));
    h.setNow('2026-09-22T10:02:00.000Z');
    const second = h.service.create(input({ mode: 'FALLBACK' }));
    h.setNow('2026-09-22T10:03:00.000Z');
    const third = h.service.create(input({ cupPerUnit: '730.00' }));
    const revokedSecond = h.service.revoke(second.id);
    expect(h.service.history('USD')).toEqual([third, revokedSecond, first]);
    closeDatabase();
    expect(rawDb(h.dir).prepare('SELECT count(*) AS n FROM manual_rates').get()).toEqual({ n: 3 });
  });

  it('entries and revocations survive a restart (close and reopen of the database file)', () => {
    const dir = dataDir();
    const h = harness(dir);
    const kept = h.service.create(input());
    const revoked = h.service.revoke(h.service.create(input({ mode: 'FALLBACK' })).id);
    closeDatabase();
    const reopened = createManualRateService({
      repository: createManualRateRepository(migratedDb(dir)),
      clock: { now: () => new Date(T0) },
      ids: { newId: () => randomUUID() },
    });
    expect(reopened.history('USD')).toEqual(expect.arrayContaining([kept, revoked]));
    expect(reopened.activeFor('USD', new Date(T0))).toEqual({ OVERRIDE: kept, FALLBACK: null });
  });

  it('rejects a non-quotable code and an invalid now', () => {
    const { service } = harness();
    expect(errorCode(() => service.activeFor('CUP' as never, new Date(T0)))).toBe('INVALID_CODE');
    expect(errorCode(() => service.history('XYZ' as never))).toBe('INVALID_CODE');
    expect(errorCode(() => service.activeFor('USD', new Date('invalid')))).toBe('INVALID_NOW');
  });
});

describe('ManualRateProvider (ARC-RATE-3, ARC-RATE-2, ARC-RATE-11)', () => {
  const context = (iso: string) => ({ now: new Date(iso), signal: new AbortController().signal });

  function seeded(): { h: Harness; entries: Record<string, ManualRate> } {
    const h = harness();
    const entries: Record<string, ManualRate> = {};
    entries.usdOld = h.service.create(input({ cupPerUnit: '700.00', reason: 'older override' }));
    h.setNow('2026-09-22T10:10:00.000Z');
    entries.usd = h.service.create(input({ cupPerUnit: '715.50', reason: 'newest override', createdBy: 'admin:ops' }));
    entries.usdFallback = h.service.create(input({ cupPerUnit: '690.00', mode: 'FALLBACK', reason: 'fallback floor' }));
    entries.eur = h.service.create(input({ code: 'EUR', cupPerUnit: '810.00', expiresAt: '2026-09-22T12:00:00.000Z' }));
    entries.mlcRevoked = h.service.create(input({ code: 'MLC', cupPerUnit: '448.09' }));
    h.service.revoke(entries.mlcRevoked.id);
    return { h, entries };
  }

  it('returns the newest active entry of its mode per code as a RateSet with source "manual", isMock false and provenance', async () => {
    const { h, entries } = seeded();
    const provider = new ManualRateProvider(h.service, 'OVERRIDE');
    expect([provider.kind, provider.id, provider.mode]).toEqual(['manual', 'manual-rate-provider:override', 'OVERRIDE']);
    const set = await provider.getRates(context('2026-09-22T11:00:00.000Z'));
    expect(set.quotes).toEqual([
      {
        code: 'USD', cupPerUnit: '715.50', observedAt: '2026-09-22T10:10:00.000Z', fetchedAt: '2026-09-22T10:10:00.000Z',
        source: 'manual', sourceRef: entries.usd!.id, isMock: false,
        manualRateId: entries.usd!.id, mode: 'OVERRIDE', createdBy: 'admin:ops', reason: 'newest override', expiresAt: null,
      },
      {
        code: 'EUR', cupPerUnit: '810.00', observedAt: '2026-09-22T10:10:00.000Z', fetchedAt: '2026-09-22T10:10:00.000Z',
        source: 'manual', sourceRef: entries.eur!.id, isMock: false,
        manualRateId: entries.eur!.id, mode: 'OVERRIDE', createdBy: 'admin:owner', reason: 'Street rate check', expiresAt: '2026-09-22T12:00:00.000Z',
      },
    ]);
    // Every manual quote carries createdBy/reason provenance.
    expect(set.quotes.every((quote) => quote.source === 'manual' && quote.isMock === false && quote.createdBy.startsWith('admin:') && quote.reason.length > 0)).toBe(true);
  });

  it('a FALLBACK provider serves only FALLBACK entries; expired and revoked entries are never served', async () => {
    const { h, entries } = seeded();
    const fallback = new ManualRateProvider(h.service, 'FALLBACK');
    expect(fallback.id).toBe('manual-rate-provider:fallback');
    expect((await fallback.getRates(context('2026-09-22T11:00:00.000Z'))).quotes.map((q) => [q.code, q.cupPerUnit, q.mode, q.manualRateId]))
      .toEqual([['USD', '690.00', 'FALLBACK', entries.usdFallback!.id]]);
    const later = await new ManualRateProvider(h.service, 'OVERRIDE').getRates(context('2026-09-22T12:00:00.000Z'));
    expect(later.quotes.map((q) => q.code)).toEqual(['USD']);
  });

  it('returns an empty RateSet when nothing is active, and passes the accepted RateSet validation boundary (ARC-RATE-1)', async () => {
    const h = harness();
    expect(await new ManualRateProvider(h.service, 'OVERRIDE').getRates(context(T0))).toEqual({ quotes: [] });
    closeDatabase(); // one managed connection at a time
    const { h: seededHarness } = seeded();
    const selected = selectExchangeRateProvider('manual', [new ManualRateProvider(seededHarness.service, 'OVERRIDE')]);
    const result = await selected.getRates(context('2026-09-22T11:00:00.000Z'));
    expect(result.quotes.map((q) => [q.code, q.source, q.isMock])).toEqual([['USD', 'manual', false], ['EUR', 'manual', false]]);
  });

  it('requires an explicit mode', () => {
    const h = harness();
    expect(() => new ManualRateProvider(h.service, 'override' as never)).toThrow('ManualRateProvider mode must be OVERRIDE or FALLBACK');
    expect(() => new ManualRateProvider(h.service, undefined as never)).toThrow('ManualRateProvider mode must be OVERRIDE or FALLBACK');
  });
});
