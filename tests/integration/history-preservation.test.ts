/** Author: Roberto Martin — www.getconnection.us */
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { handleProductRequest, type ProductAction, type ProductHttpOptions } from '../../src/server/inventory/http';
import { decorateProductResponse } from '../../src/server/inventory/valuation-service';
import { MockRateProvider } from '../../src/server/providers/mock';
import { composeRateService } from '../../src/server/rates/http';
import { FakeClock, T0, fileBytesContain, installMigratedTemplate, newSessionEnv, query, seededIds } from '../identity/support';

/**
 * History preservation (ARC-COST-1/3/4/5/8/9, ARC-ENT-9/11, ARC-RATE-4): read-time valuation over the real
 * Composition and the accepted rate service with the mock provider (DEVELOPMENT TEST DATA). A product bought for
 * 100 USD at 710 keeps its acquisition rows byte-identical while the current USD rate moves to 730; current valuation
 * follows the rate, historical valuation does not; no computed valuation is ever stored.
 */

installMigratedTemplate();

const ORIGIN = 'http://localhost:3000';
const CONFIG = { freshMaxAgeSeconds: 21600, staleMaxAgeSeconds: 172800, refreshMinIntervalSeconds: 300 };
const RATES = { USD: '710.00', EUR: '810.00', MLC: '448.09', CAD: '467.11', MXN: '49.94', ZELLE: '696.83', CLA: '621.90' };
const PRODUCT_TABLES = ['products', 'product_acquisition_versions', 'product_additional_costs'] as const;

function setup(seed: string) {
  const env = newSessionEnv(seed);
  const rateClock = new FakeClock(T0);
  const provider = new MockRateProvider({ _meta: { mock: true }, rates: RATES });
  const rateService = composeRateService({ dataDir: env.dir, rateProvider: 'mock', config: CONFIG, clock: rateClock, ids: seededIds(`${seed}:rates`), provider });
  const options: ProductHttpOptions = { identity: env.identity, clock: env.clock, ids: seededIds(`${seed}:inventory`), dataDir: env.dir, trustProxy: false, databaseHealthy: () => true, log: () => {} };
  const call = async (action: ProductAction, id: string | null, body?: unknown, cookie?: string): Promise<Response> => {
    const method = { list: 'GET', overview: 'GET', create: 'POST', get: 'GET', patch: 'PATCH', delete: 'DELETE', correct: 'POST', purchases: 'GET', purchase: 'POST', purchasePreview: 'POST' }[action];
    const path = action === 'list' || action === 'create' ? '/api/products' : action === 'correct' ? `/api/products/${id}/corrections` : `/api/products/${id}`;
    const headers: Record<string, string> = { host: 'localhost:3000' };
    if (method !== 'GET') headers['origin'] = ORIGIN;
    if (body !== undefined) headers['content-type'] = 'application/json';
    if (cookie !== undefined) headers['cookie'] = cookie;
    const request = new Request(`${ORIGIN}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    return decorateProductResponse(await handleProductRequest(action, request, id, options), { rateService });
  };
  /** SHA-256 of every row of a table (all columns, in id order): the authoritative persisted state. */
  const tableHash = (table: string): string => createHash('sha256').update(JSON.stringify(query(env.dbPath, `SELECT * FROM ${table} ORDER BY id`))).digest('hex');
  const schema = (): unknown => query(env.dbPath, "SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY name");
  const count = (table: string): number => (query<{ n: number }>(env.dbPath, `SELECT COUNT(*) AS n FROM ${table}`)[0] as { n: number }).n;
  return { env, provider, rateClock, call, tableHash, schema, count };
}

/** ARC-COST-4: no table or column for valuation, prices, replacement cost or comparison deltas (unchanged). */
const STORED_VALUATION_SCHEMA = /valuation|suggested|replacement|unit_cost|total_cost|raw_price|delta|comparison|historical_basis/i;

/**
 * `daily_counters.metric` is restricted by the exact clause below; its contractual name `valuations_served` merely CONTAINS
 * the word "valuation", although the table stores only an integer count of deliveries, never a computed valuation. The scan
 * therefore sets aside THIS clause, and only in the SQL of the table `daily_counters`, exactly once, exactly as written: any other
 * occurrence of the word anywhere (another column, another table, another metric name, a changed clause) still matches.
 */
const DAILY_COUNTERS_METRIC_CHECK = "CHECK (metric IN ('valuations_served', 'rate_refresh_success', 'rate_refresh_failure'))";

function withoutContractualCounterCheck(rows: unknown): unknown {
  return (rows as { type: string; name: string; sql: string | null }[]).map((row) => {
    const isCounters = row.type === 'table' && row.name === 'daily_counters' && typeof row.sql === 'string';
    if (!isCounters) return row;
    const parts = (row.sql as string).split(DAILY_COUNTERS_METRIC_CHECK);
    return parts.length === 2 ? { ...row, sql: parts.join('') } : row; // not exactly one occurrence: nothing is set aside
  });
}

const acquisition = { purchaseAmount: '100', purchaseCurrency: 'USD', amountBasis: 'PER_LOT', quantityPurchased: 1, purchasedAt: '2030-01-10', rateSnapshot: { cupPerUnit: '710.00' } };

describe('History preservation (ARC-COST-1/3/4/9, ARC-ENT-11)', () => {
  it('100 USD @710 → current USD 730: current follows 730; historical block and acquisition rows (hash) stay unchanged', async () => {
    const s = setup('history');
    const created = await s.call('create', null, { name: 'Arroz', quantityOnHand: 5, marginPercent: '30', acquisition, additionalCosts: [{ label: 'Flete', amount: '5', currency: 'CUP', basis: 'PER_LOT' }] });
    expect(created.status).toBe(201);
    const cookie = (created.headers.get('set-cookie') as string).split(';')[0] as string;
    const product = (await created.json()).data;
    expect(product.valuation.historical).toMatchObject({ purchaseAmount: '100', rateSnapshot: { cupPerUnit: '710.00' }, historicalBasisCup: '71000', version: 1, corrected: false });
    expect(product.valuation.current).toMatchObject({ status: 'OK', totalCostCup: '71005' });

    const before = Object.fromEntries(PRODUCT_TABLES.map((table) => [table, s.tableHash(table)]));
    const schemaBefore = s.schema();
    const snapshotsBefore = s.count('rate_snapshots');

    s.provider.changeRates({ USD: '730.00' }); // the provider scenario moves the current rate
    s.rateClock.set(T0 + 3_600_000);
    const read = (await (await s.call('get', product.id, undefined, cookie)).json()).data;
    const listed = (await (await s.call('list', null, undefined, cookie)).json()).data[0];
    for (const view of [read, listed]) {
      expect(view.valuation.current).toMatchObject({ status: 'OK', rateStatus: 'FRESH', totalCostCup: '73005', unitCostCup: '73005' });
      expect(view.valuation.current.rates).toEqual([{ code: 'USD', cupPerUnit: '730.00', status: 'FRESH', ageSeconds: 0, freshness: 'FRESH', source: 'mock', isMock: true, isFallback: false }]);
      expect(view.valuation.current.comparison).toEqual({ status: 'OK', deltaCup: '2000', deltaPercent: '2.8169' }); // purchase-only (ARC-COST-9)
      expect(view.valuation.historical).toEqual(product.valuation.historical);
      expect(view.acquisition).toEqual(product.acquisition);
    }

    // Reads never write product state: every product table is byte-identical; only the rate subsystem appended a snapshot set.
    for (const table of PRODUCT_TABLES) expect(s.tableHash(table), table).toBe(before[table]);
    expect(s.schema()).toEqual(schemaBefore);
    expect(s.count('rate_snapshots')).toBeGreaterThan(snapshotsBefore); // ARC-RATE-6 append-only rate history, not product valuation
  });

  it('a correction appends version 2; version 1 stays byte-identical and later reads value version 2 without writing', async () => {
    const s = setup('history-correction');
    const created = await s.call('create', null, { name: 'Aceite', quantityOnHand: 1, marginPercent: '20', acquisition });
    const cookie = (created.headers.get('set-cookie') as string).split(';')[0] as string;
    const product = (await created.json()).data;
    const v1 = query(s.env.dbPath, 'SELECT * FROM product_acquisition_versions WHERE version = 1');
    const corrected = (await (await s.call('correct', product.id, { reason: 'invoice', acquisition: { ...acquisition, purchaseAmount: '110', rateSnapshot: { cupPerUnit: '720.00' } } }, cookie)).json()).data;
    expect(corrected.valuation.historical).toMatchObject({ version: 2, corrected: true, historicalBasisCup: '79200' });
    expect(query(s.env.dbPath, 'SELECT * FROM product_acquisition_versions WHERE version = 1')).toEqual(v1);
    const hash = s.tableHash('product_acquisition_versions');
    s.rateClock.set(T0 + 3_600_000);
    await s.call('get', product.id, undefined, cookie);
    await s.call('list', null, undefined, cookie);
    expect(s.tableHash('product_acquisition_versions')).toBe(hash);
    expect(s.count('product_acquisition_versions')).toBe(2);
  });

  it('recomputing twice gives identical valuations; no table, column or row stores a computed valuation (ARC-COST-4)', async () => {
    const s = setup('history-persistence');
    const created = await s.call('create', null, { name: 'Frijol', quantityOnHand: 3, marginPercent: '33.33', acquisition: { ...acquisition, purchaseAmount: '12.34' } });
    const cookie = (created.headers.get('set-cookie') as string).split(';')[0] as string;
    const product = (await created.json()).data;
    const first = await (await s.call('get', product.id, undefined, cookie)).text();
    const second = await (await s.call('get', product.id, undefined, cookie)).text();
    expect(second).toBe(first);

    const { current } = JSON.parse(first).data.valuation;
    // Grep of the schema: no table or column for valuation, prices, replacement cost or comparison deltas.
    // Only the one contractual aggregate-counter clause is set aside; see below.
    const ddl = JSON.stringify(withoutContractualCounterCheck(s.schema()));
    expect(ddl).not.toMatch(STORED_VALUATION_SCHEMA);
    // Grep of the stored bytes: the computed current numbers appear in no product row and nowhere in the database file.
    // Only non-trivial decimals (no stored input contains them); a bare rounded integer could collide with unrelated bytes.
    const computed = [current.totalCostCup, current.suggestedPrice.rawPrice, current.suggestedPrice.price, current.suggestedPrice.marginCup].filter((value: string) => value.includes('.'));
    expect(computed.length).toBeGreaterThanOrEqual(3);
    for (const value of computed) {
      for (const table of PRODUCT_TABLES) expect(JSON.stringify(query(s.env.dbPath, `SELECT * FROM ${table}`)), `${table} ${value}`).not.toContain(value);
      expect(fileBytesContain(s.env.dbPath, value), value).toBe(false);
    }
  });
});

describe('ARC-COST-4 schema scan and the aggregate counter daily_counters', () => {
  const realSchema = (seed: string): { type: string; name: string; sql: string }[] => setup(seed).schema() as { type: string; name: string; sql: string }[];
  const scan = (rows: unknown): boolean => STORED_VALUATION_SCHEMA.test(JSON.stringify(withoutContractualCounterCheck(rows)));
  const withCounters = (rows: { type: string; name: string; sql: string }[], edit: (sql: string) => string): unknown =>
    rows.map((row) => (row.name === 'daily_counters' && row.type === 'table' ? { ...row, sql: edit(row.sql) } : row));

  it('positive: the real daily_counters schema (metric restricted to the three contractual names) does not violate ARC-COST-4', () => {
    const env = setup('arc-cost-4-positive');
    const rows = env.schema() as { type: string; name: string; sql: string }[];
    const counters = rows.find((row) => row.name === 'daily_counters' && row.type === 'table');
    expect(counters, 'migration 0010 created daily_counters').toBeDefined();
    expect(counters?.sql).toContain(DAILY_COUNTERS_METRIC_CHECK); // the CHECK that enforces exactly the three names stays in the schema
    expect(STORED_VALUATION_SCHEMA.test(JSON.stringify(rows)), 'the raw scan matches only because of the metric name').toBe(true);
    expect(scan(rows)).toBe(false);
    // what is left of the table is an integer counter: exactly day, metric, value
    expect(query(env.env.dbPath, "SELECT name FROM pragma_table_info('daily_counters') ORDER BY cid").map((column) => column['name'])).toEqual(['day', 'metric', 'value']);
  });

  it('control: a column that would store a computed valuation is still detected, whatever its name', () => {
    const rows = realSchema('arc-cost-4-columns-control');
    for (const column of ['valuation', 'valuation_amount', 'stored_valuation', 'suggested_price', 'unit_cost', 'replacement_cost', 'total_cost', 'raw_price', 'comparison', 'historical_basis', 'delta']) {
      expect(scan(withCounters(rows, (sql) => sql.replace('value  INTEGER', `${column} TEXT, value  INTEGER`))), column).toBe(true);
    }
  });

  it('control: a new table for valuations is still detected', () => {
    const rows = realSchema('arc-cost-4-table-control');
    const extra = [...rows, { type: 'table', name: 'stored_valuations', sql: 'CREATE TABLE stored_valuations (id TEXT, amount TEXT) STRICT' }];
    expect(scan(extra)).toBe(true);
    expect(scan([...rows, { type: 'table', name: 'price_quotes', sql: 'CREATE TABLE price_quotes (id TEXT, suggested_price TEXT) STRICT' }])).toBe(true);
  });

  it('control: the exception is not a broad immunity — an unauthorized metric name, a changed clause or the literal elsewhere is still detected', () => {
    const rows = realSchema('arc-cost-4-immunity-control');
    // an extra, unauthorized metric name that contains the word
    expect(scan(withCounters(rows, (sql) => sql.replace("'rate_refresh_failure'))", "'rate_refresh_failure', 'valuation_total'))")))).toBe(true);
    // the same clause with a different spelling is not the exact contractual clause
    expect(scan(withCounters(rows, (sql) => sql.replace(DAILY_COUNTERS_METRIC_CHECK, "CHECK (metric IN ('valuations_served', 'rate_refresh_success'))")))).toBe(true);
    // the contractual literal in a second position of the same table (a default) is not set aside
    expect(scan(withCounters(rows, (sql) => sql.replace('value  INTEGER', "note TEXT DEFAULT 'valuations_served', value  INTEGER")))).toBe(true);
    // the clause is set aside only once: a duplicated clause leaves the literal in view
    expect(scan(withCounters(rows, (sql) => sql.replace(DAILY_COUNTERS_METRIC_CHECK, `${DAILY_COUNTERS_METRIC_CHECK} ${DAILY_COUNTERS_METRIC_CHECK}`)))).toBe(true);
    // the same clause in another table does not get the exception
    const other = [...rows, { type: 'table', name: 'other_counters', sql: `CREATE TABLE other_counters (metric TEXT ${DAILY_COUNTERS_METRIC_CHECK}) STRICT` }];
    expect(scan(other)).toBe(true);
    // and an index or trigger that mentions the word is still detected
    expect(scan([...rows, { type: 'trigger', name: 'daily_counters_guard', sql: "CREATE TRIGGER daily_counters_guard BEFORE INSERT ON daily_counters WHEN NEW.metric = 'valuations_served' BEGIN SELECT 1; END" }])).toBe(true);
  });
});
