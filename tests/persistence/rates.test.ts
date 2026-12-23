/** Author: Roberto Martin — www.getconnection.us */
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import type { CurrencyCode } from '../../src/domain/rates/currencies';
import type { RateSnapshotEntry, RateSnapshotSet } from '../../src/domain/rates/repository';
import { closeDatabase, migrationExecutor, openDatabase, type Database } from '../../src/server/db/connection';
import { runMigrations } from '../../src/server/db/migrate';
import { createRateSnapshotRepository } from '../../src/server/db/rate-repository';

/**
 * `rate_snapshots` persistence (ARC-ENT-5, ARC-RATE-6, ARC-DB-3/5): append-only storage of fetched rate
 * sets, queried by latest and history. The real managed SQLite database is used throughout, exactly like the
 * Identity persistence proof, including a close/reopen restart check.
 */

const dirs: string[] = [];
afterEach(() => {
  closeDatabase();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function dataDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'sacacuenta-rates-'));
  dirs.push(dir);
  return dir;
}

function migratedDb(dir: string): Database {
  const db = openDatabase({ dataDir: dir });
  runMigrations(db);
  return db;
}

function entry(overrides: Partial<RateSnapshotEntry> & { readonly code: CurrencyCode }): RateSnapshotEntry {
  return {
    id: randomUUID(),
    cupPerUnit: '710.00',
    observedAt: '2026-09-21T20:00:00.000Z',
    fetchedAt: '2026-09-21T20:00:00.000Z',
    source: 'mock',
    isMock: true,
    ...overrides,
  };
}

function oneQuoteSet(overrides: Partial<RateSnapshotEntry> & { readonly code: CurrencyCode }): RateSnapshotSet {
  return { setId: randomUUID(), createdAt: overrides.fetchedAt ?? '2026-09-21T20:00:00.000Z', quotes: [entry(overrides)] };
}

describe('rate_snapshots persistence', () => {
  it('round-trips a full appended set, preserving decimal strings, source and isMock exactly', () => {
    const repo = createRateSnapshotRepository(migratedDb(dataDir()));
    const setId = randomUUID();
    const createdAt = '2026-09-21T20:00:00.000Z';
    const quotes: RateSnapshotEntry[] = [
      entry({ code: 'USD', cupPerUnit: '710.00' }),
      entry({ code: 'EUR', cupPerUnit: '810.00' }),
      entry({ code: 'MLC', cupPerUnit: '448.09' }),
      entry({ code: 'CAD', cupPerUnit: '467.11', source: 'eltoque', isMock: false, sourceRef: 'eltoque:2026-09-21' }),
    ];
    repo.appendSet({ setId, createdAt, quotes });

    const set = repo.latestSet();
    expect(set).not.toBeNull();
    expect(set!.map((row) => [row.code, row.cupPerUnit, row.source, row.isMock, row.sourceRef])).toEqual([
      ['CAD', '467.11', 'eltoque', false, 'eltoque:2026-09-21'],
      ['EUR', '810.00', 'mock', true, undefined],
      ['MLC', '448.09', 'mock', true, undefined],
      ['USD', '710.00', 'mock', true, undefined],
    ]);
    expect(set!.every((row) => row.setId === setId && row.createdAt === createdAt)).toBe(true);

    const usd = repo.latest('USD');
    expect(usd?.cupPerUnit).toBe('710.00');
    expect(usd?.id).toBe(quotes.find((q) => q.code === 'USD')?.id);
  });

  it('never replaces or upserts: two appended sets both remain', () => {
    const repo = createRateSnapshotRepository(migratedDb(dataDir()));
    repo.appendSet(oneQuoteSet({ code: 'USD', cupPerUnit: '700.00', observedAt: '2026-09-20T00:00:00.000Z', fetchedAt: '2026-09-20T00:00:00.000Z' }));
    repo.appendSet(oneQuoteSet({ code: 'USD', cupPerUnit: '710.00', observedAt: '2026-09-21T00:00:00.000Z', fetchedAt: '2026-09-21T00:00:00.000Z' }));
    expect(repo.history('USD')).toHaveLength(2);
    expect(repo.latest('USD')?.cupPerUnit).toBe('710.00');
  });

  it('latest(code) picks the greatest observed_at, ties broken by the greatest fetched_at', () => {
    const repo = createRateSnapshotRepository(migratedDb(dataDir()));
    repo.appendSet(oneQuoteSet({ code: 'USD', cupPerUnit: '705.00', observedAt: '2026-09-21T10:00:00.000Z', fetchedAt: '2026-09-21T10:00:00.000Z' }));
    repo.appendSet(oneQuoteSet({ code: 'USD', cupPerUnit: '710.00', observedAt: '2026-09-21T12:00:00.000Z', fetchedAt: '2026-09-21T12:00:00.000Z' }));
    // A later re-fetch reporting the SAME observed_at as an earlier one: fetched_at breaks the tie.
    repo.appendSet(oneQuoteSet({ code: 'USD', cupPerUnit: '711.00', observedAt: '2026-09-21T12:00:00.000Z', fetchedAt: '2026-09-21T13:00:00.000Z' }));
    repo.appendSet(oneQuoteSet({ code: 'USD', cupPerUnit: '709.50', observedAt: '2026-09-21T12:00:00.000Z', fetchedAt: '2026-09-21T09:00:00.000Z' }));

    expect(repo.latest('USD')?.cupPerUnit).toBe('711.00');
    expect(repo.latest('EUR')).toBeNull();
  });

  it('latestSet() returns every row of the most recently appended set and nothing else', () => {
    const repo = createRateSnapshotRepository(migratedDb(dataDir()));
    repo.appendSet({
      setId: randomUUID(),
      createdAt: '2026-09-21T10:00:00.000Z',
      quotes: [entry({ code: 'USD', observedAt: '2026-09-21T10:00:00.000Z', fetchedAt: '2026-09-21T10:00:00.000Z' })],
    });
    const secondSetId = randomUUID();
    repo.appendSet({
      setId: secondSetId,
      createdAt: '2026-09-21T20:00:00.000Z',
      quotes: [
        entry({ code: 'USD', cupPerUnit: '710.00', observedAt: '2026-09-21T20:00:00.000Z', fetchedAt: '2026-09-21T20:00:00.000Z' }),
        entry({ code: 'EUR', cupPerUnit: '810.00', observedAt: '2026-09-21T20:00:00.000Z', fetchedAt: '2026-09-21T20:00:00.000Z' }),
      ],
    });

    const set = repo.latestSet();
    expect(set).toHaveLength(2);
    expect(set!.every((row) => row.setId === secondSetId)).toBe(true);
    expect(set!.map((row) => row.code)).toEqual(['EUR', 'USD']);
  });

  it('latestSet() is null for an empty table', () => {
    const repo = createRateSnapshotRepository(migratedDb(dataDir()));
    expect(repo.latestSet()).toBeNull();
  });

  it('history(code) orders newest observed_at first and honors from/to/limit', () => {
    const repo = createRateSnapshotRepository(migratedDb(dataDir()));
    const days = ['2026-09-18', '2026-09-19', '2026-09-20', '2026-09-21'];
    for (const day of days) {
      repo.appendSet(oneQuoteSet({ code: 'USD', cupPerUnit: '700.00', observedAt: `${day}T00:00:00.000Z`, fetchedAt: `${day}T00:00:00.000Z` }));
    }

    expect(repo.history('USD').map((row) => row.observedAt)).toEqual([
      '2026-09-21T00:00:00.000Z', '2026-09-20T00:00:00.000Z', '2026-09-19T00:00:00.000Z', '2026-09-18T00:00:00.000Z',
    ]);
    expect(repo.history('USD', { limit: 2 }).map((row) => row.observedAt)).toEqual([
      '2026-09-21T00:00:00.000Z', '2026-09-20T00:00:00.000Z',
    ]);
    expect(repo.history('USD', { from: '2026-09-19T00:00:00.000Z', to: '2026-09-20T00:00:00.000Z' }).map((row) => row.observedAt)).toEqual([
      '2026-09-20T00:00:00.000Z', '2026-09-19T00:00:00.000Z',
    ]);
    expect(repo.history('EUR')).toEqual([]);
  });

  it('rejects raw UPDATE and DELETE (ARC-RATE-6 append-only), leaving the row untouched', () => {
    const db = migratedDb(dataDir());
    const repo = createRateSnapshotRepository(db);
    repo.appendSet(oneQuoteSet({ code: 'USD', cupPerUnit: '710.00' }));
    const sql = migrationExecutor(db);

    expect(() => sql.run("UPDATE rate_snapshots SET cup_per_unit = '999.99' WHERE code = 'USD'")).toThrow(/append-only/);
    expect(() => sql.run("DELETE FROM rate_snapshots WHERE code = 'USD'")).toThrow(/append-only/);
    expect(repo.latest('USD')?.cupPerUnit).toBe('710.00');
    expect(repo.history('USD')).toHaveLength(1);
  });

  it('declares the required (code, observed_at DESC) index and no seed rows', () => {
    const dir = dataDir();
    migratedDb(dir);
    const raw = new DatabaseSync(join(dir, 'sacacuenta.sqlite'));
    try {
      const indexes = raw.prepare('PRAGMA index_list(rate_snapshots)').all().map((row) => String(row['name']));
      expect(indexes).toContain('rate_snapshots_code_observed_at_idx');
      const columns = raw.prepare("PRAGMA index_info('rate_snapshots_code_observed_at_idx')").all().map((row) => String(row['name']));
      expect(columns).toEqual(['code', 'observed_at']);
      // `desc` = 1 marks a DESC column in the index (ARC-ENT-5's `(code, observed_at DESC)`).
      const xinfo = raw.prepare("PRAGMA index_xinfo('rate_snapshots_code_observed_at_idx')").all().filter((row) => row['key'] === 1);
      expect(xinfo.map((row) => [row['name'], row['desc']])).toEqual([['code', 0], ['observed_at', 1]]);
      expect(raw.prepare('SELECT count(*) AS n FROM rate_snapshots').get()).toEqual({ n: 0 });
    } finally {
      raw.close();
    }
  });

  it('appendSet is atomic: a set with one schema-rejected quote stores none of its quotes', () => {
    const repo = createRateSnapshotRepository(migratedDb(dataDir()));
    const bad: RateSnapshotSet = {
      setId: randomUUID(),
      createdAt: '2026-09-21T20:00:00.000Z',
      quotes: [entry({ code: 'USD', cupPerUnit: '710.00' }), entry({ code: 'EUR', cupPerUnit: '0' })],
    };
    expect(() => repo.appendSet(bad)).toThrow(/CHECK constraint failed/);
    expect(repo.latestSet()).toBeNull();
    expect(repo.history('USD')).toEqual([]);
  });

  it('never replaces a stored row: re-appending an existing id fails and the original row is unchanged', () => {
    const repo = createRateSnapshotRepository(migratedDb(dataDir()));
    const original = oneQuoteSet({ code: 'USD', cupPerUnit: '710.00' });
    repo.appendSet(original);
    const clash: RateSnapshotSet = {
      setId: randomUUID(),
      createdAt: '2026-09-22T20:00:00.000Z',
      quotes: [{ ...original.quotes[0]!, cupPerUnit: '999.00' }],
    };
    expect(() => repo.appendSet(clash)).toThrow(/UNIQUE constraint failed/);
    expect(repo.history('USD').map((row) => [row.id, row.cupPerUnit, row.setId])).toEqual([
      [original.quotes[0]!.id, '710.00', original.setId],
    ]);
  });

  it('survives a restart: the same DATA_DIR reopened and re-migrated keeps every appended row', () => {
    const dir = dataDir();
    const before = createRateSnapshotRepository(migratedDb(dir));
    before.appendSet(oneQuoteSet({ code: 'USD', cupPerUnit: '710.00', observedAt: '2026-09-21T20:00:00.000Z', fetchedAt: '2026-09-21T20:00:00.000Z' }));

    closeDatabase();
    const after = createRateSnapshotRepository(migratedDb(dir));
    expect(after.latest('USD')?.cupPerUnit).toBe('710.00');
    expect(after.history('USD')).toHaveLength(1);
  });
});

/**
 * The `cup_per_unit` CHECK itself enforces the ARC-NUM-3 rate row — grammar
 * `^(0|[1-9][0-9]*)(\.[0-9]{1,6})?$`, at most 9 integer digits, at most 6 fractional digits, value > 0 — stored
 * verbatim (ARC-NUM-8). Every insert here is raw SQL on a plain `node:sqlite` handle to the migrated file, so neither
 * domain validation nor the repository adapter stands between the value and the schema.
 */
describe('rate_snapshots.cup_per_unit schema CHECK (ARC-NUM-3)', () => {
  const raws: DatabaseSync[] = [];
  afterEach(() => {
    for (const raw of raws.splice(0)) raw.close();
  });

  function rawInsert(): (cupPerUnit: string) => boolean {
    const dir = dataDir();
    migratedDb(dir);
    closeDatabase();
    const raw = new DatabaseSync(join(dir, 'sacacuenta.sqlite'));
    raws.push(raw);
    const insert = raw.prepare(
      `INSERT INTO rate_snapshots (id, set_id, code, cup_per_unit, observed_at, fetched_at, source, source_ref, is_mock, created_at)
       VALUES (?, ?, 'USD', ?, '2026-09-21T20:00:00.000Z', '2026-09-21T20:00:00.000Z', 'mock', NULL, 1, '2026-09-21T20:00:00.000Z')`,
    );
    const read = raw.prepare('SELECT cup_per_unit FROM rate_snapshots WHERE id = ?');
    return (cupPerUnit) => {
      const id = randomUUID();
      try {
        insert.run(id, randomUUID(), cupPerUnit);
      } catch (error) {
        expect(String(error)).toMatch(/CHECK constraint failed: /);
        expect(read.get(id)).toBeUndefined();
        return false;
      }
      // Accepted values are stored verbatim (ARC-NUM-8).
      expect(read.get(id)).toEqual({ cup_per_unit: cupPerUnit });
      return true;
    };
  }

  const invalid: ReadonlyArray<readonly [string, string]> = [
    // Values found by the review.
    ['0', 'zero'],
    ['00', 'zero with a leading zero'],
    ['000.1', 'leading zeros'],
    ['1.1234567', '7 fractional digits'],
    // Zero in every lexical form.
    ['0.0', 'zero with a fraction'],
    ['0.000000', 'zero at maximum scale'],
    // Negative values and sign characters.
    ['-1', 'negative'],
    ['-0.5', 'negative fraction'],
    ['-0', 'negative zero'],
    ['+1', 'plus sign'],
    // Leading zeros.
    ['01', 'leading zero on an integer'],
    ['00.5', 'double leading zero before a fraction'],
    ['0710.00', 'leading zero on a realistic rate'],
    // Scale above RATE_MAX_SCALE (6).
    ['0.0000001', 'smallest 7-scale value'],
    ['710.0000000', '7 trailing fractional zeros'],
    // Integer digits above 9.
    ['1000000000', '10 integer digits'],
    ['1234567890.5', '10 integer digits with a fraction'],
    // Missing parts and decimal-point shapes.
    ['', 'empty string'],
    ['.5', 'missing integer part'],
    ['.', 'lone decimal point'],
    ['1.', 'missing fractional digits'],
    ['1.2.3', 'two decimal points'],
    ['1..2', 'adjacent decimal points'],
    // Whitespace.
    [' 1', 'leading space'],
    ['1 ', 'trailing space'],
    ['1\t', 'trailing tab'],
    ['\n1', 'leading newline'],
    ['1 000', 'inner space separator'],
    // Exponent, special values, other notations and separators.
    ['1e3', 'exponent'],
    ['1E3', 'upper-case exponent'],
    ['1.5e-2', 'exponent with a fraction'],
    ['NaN', 'NaN'],
    ['Infinity', 'Infinity'],
    ['0x10', 'hex'],
    ['1,5', 'comma decimal separator'],
    ['1_000', 'underscore separator'],
    ['abc', 'letters'],
    ['１', 'full-width digit'],
    ['١', 'Arabic-Indic digit'],
    ['1\u00002', 'embedded NUL hiding trailing characters from GLOB'],
  ];

  const valid: ReadonlyArray<readonly [string, string]> = [
    ['0.000001', 'smallest positive rate (maximum scale)'],
    ['0.5', 'sub-unit rate'],
    ['0.100000', 'sub-unit rate at maximum scale, trailing zeros verbatim'],
    ['1', 'smallest integer-only rate'],
    ['9', 'single non-zero digit'],
    ['10', 'integer with an inner zero'],
    ['710', 'integer-only realistic rate'],
    ['710.00', 'verbatim trailing zeros'],
    ['448.09', 'fractional digit after zero'],
    ['1.0', 'one with a zero fraction'],
    ['1.123456', 'exactly 6 fractional digits'],
    ['100000000', 'exactly 9 integer digits'],
    ['999999999', 'largest integer-only rate'],
    ['999999999.999999', 'largest rate (9 integer + 6 fractional digits)'],
  ];

  it.each(invalid)('rejects %j (%s) at the SQLite level', (value) => {
    expect(rawInsert()(value)).toBe(false);
  });

  it.each(valid)('accepts %j (%s) and stores it verbatim', (value) => {
    expect(rawInsert()(value)).toBe(true);
  });

  it('agrees with the ARC-NUM-3 rate definition for every string over {0,1,.,-,e} up to length 5 and {0,1,.} lengths 6-17', () => {
    const arcNum3Rate = (s: string): boolean => /^(0|[1-9][0-9]{0,8})(\.[0-9]{1,6})?$/.test(s) && /[1-9]/.test(s);
    const insert = rawInsert();
    const mismatches: string[] = [];
    let accepted = 0;
    const probe = (s: string): void => {
      const got = insert(s);
      if (got) accepted += 1;
      if (got !== arcNum3Rate(s)) mismatches.push(s);
    };
    const expand = (alphabet: readonly string[], prefixes: readonly string[]): string[] =>
      prefixes.flatMap((prefix) => alphabet.map((c) => prefix + c));
    let level = [''];
    for (let len = 1; len <= 5; len += 1) {
      level = expand(['0', '1', '.', '-', 'e'], level);
      level.forEach(probe);
    }
    // Length boundaries: 9/10 integer digits and 6/7 fractional digits, around one decimal point.
    const shapes = ['1', '0', '10', '100000000', '1000000000', '999999999', '0000000000'];
    const fractions = ['', '.', '.0', '.000001', '.000000', '.100000', '.1000000', '.0000001', '.0.1'];
    for (const i of shapes) for (const f of fractions) probe(i + f);
    for (let len = 6; len <= 17; len += 1) {
      probe('1'.repeat(len));
      probe(`1.${'1'.repeat(len)}`);
      probe(`${'1'.repeat(len)}.1`);
      probe(`0.${'0'.repeat(len - 1)}1`);
    }
    expect(mismatches).toEqual([]);
    expect(accepted).toBeGreaterThan(100);
  });
});
