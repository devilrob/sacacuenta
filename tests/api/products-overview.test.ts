/** Author: Roberto Martin — www.getconnection.us */
import { describe, expect, it } from 'vitest';
import * as route from '../../src/app/api/products/overview/route';
import type { ExchangeRateProvider } from '../../src/domain/rates/provider';
import { handleProductRequest, type ProductHttpOptions } from '../../src/server/inventory/http';
import { overviewOf } from '../../src/server/inventory/overview';
import { parseOverviewQuery } from '../../src/server/inventory/schemas';
import { decorateProductResponse } from '../../src/server/inventory/valuation-service';
import { MockRateProvider } from '../../src/server/providers/mock';
import { composeRateService } from '../../src/server/rates/http';
import { FakeClock, T0, installMigratedTemplate, newSessionEnv, seededIds } from '../identity/support';

/**
 * `GET /api/products/overview`: the visitor's products that match a search and filters, by pages, with the totals of all of them. The composition is the one
 * of the route (session, CSRF, repository, migrated SQLite, valuation), with an injected clock and rates, which are TEST DATA.
 */

installMigratedTemplate();
const ORIGIN = 'http://localhost:3000';
const CONFIG = { freshMaxAgeSeconds: 21600, staleMaxAgeSeconds: 172800, refreshMinIntervalSeconds: 300 };
const HOUR = 3_600_000;

type Body = { data: { name: string; valuation: { current: { status: string } } }[]; meta: { limit: number; nextCursor: string | null; total: number; summary: Record<string, unknown>; purchaseCurrencies: string[]; rates: { code: string }[] } };

function rig(seed: string, rates: Record<string, string> = { USD: '500.00', EUR: '600.00' }) {
  const env = newSessionEnv(seed);
  const clock = new FakeClock(T0);
  const working = new MockRateProvider({ _meta: { mock: true }, rates });
  let failing = false;
  const provider: ExchangeRateProvider = { id: working.id, kind: working.kind, getRates: (context) => (failing ? Promise.reject(new Error('down (test)')) : working.getRates(context)) };
  const rateService = composeRateService({ dataDir: env.dir, rateProvider: 'mock', config: CONFIG, clock, ids: seededIds(`${seed}:rates`), provider });
  const options: ProductHttpOptions = { identity: env.identity, clock: env.clock, ids: seededIds(`${seed}:inventory`), dataDir: env.dir, trustProxy: false, databaseHealthy: () => true, log: () => {} };
  const visitor = () => {
    let cookie: string | undefined;
    const send = async (action: 'create' | 'overview' | 'delete', path: string, id: string | null, body?: unknown) => {
      const request = new Request(`${ORIGIN}${path}`, {
        method: action === 'create' ? 'POST' : action === 'delete' ? 'DELETE' : 'GET',
        headers: { host: 'localhost:3000', origin: ORIGIN, ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...(cookie === undefined ? {} : { cookie }) },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const query = parseOverviewQuery(new URL(request.url).searchParams);
      const response = await decorateProductResponse(await handleProductRequest(action, request, id, options), { rateService, log: () => {}, withPublicRates: true, ...(action === 'overview' && query.ok ? { arrange: overviewOf(query.value) } : {}) });
      cookie ??= response.headers.get('set-cookie')?.split(';')[0];
      return response;
    };
    return {
      async add(name: string, { quantity = 1, currency = 'CUP', amount = '100', snapshot = null as string | null } = {}) {
        const body = {
          name,
          quantityOnHand: quantity,
          marginPercent: '30',
          roundingMode: 'UP',
          acquisition: { purchaseAmount: amount, purchaseCurrency: currency, amountBasis: 'PER_UNIT', quantityPurchased: 1, purchasedAt: '2030-01-10', ...(snapshot === null ? {} : { rateSnapshot: { cupPerUnit: snapshot } }) },
        };
        const response = await send('create', '/api/products', null, body);
        expect(response.status, await response.clone().text()).toBe(201);
        env.clock.set(new Date(env.clock.now()).getTime() + 1000);
        return ((await response.json()) as { data: { id: string } }).data.id;
      },
      remove: (id: string) => send('delete', `/api/products/${id}`, id, {}),
      raw: (query = '') => send('overview', `/api/products/overview${query}`, null),
      async see(query = ''): Promise<Body> {
        const response = await send('overview', `/api/products/overview${query}`, null);
        expect(response.status, await response.clone().text()).toBe(200);
        return (await response.json()) as Body;
      },
    };
  };
  /** The provider stops answering and its last rates grow old. */
  const outage = (hours: number) => {
    failing = true;
    clock.set(T0 + hours * HOUR);
  };
  return { outage, visitor };
}
const names = ({ data }: Body) => data.map(({ name }) => name);

describe('search and filters', () => {
  it('finds every word of the search anywhere in the name, without accents or capitals, and nothing special in it', async () => {
    const me = rig('overview-search').visitor();
    for (const name of ['Jabón de baño', 'Café 100% puro', 'Baño María', 'CAFE_molido']) await me.add(name);
    const found = async (q: string) => names(await me.see(`?q=${encodeURIComponent(q)}`));
    expect(await found('jabon')).toEqual(['Jabón de baño']);
    expect(await found('BANO')).toEqual(['Baño María', 'Jabón de baño']);
    expect(await found('baño jab')).toEqual(['Jabón de baño']);
    expect(await found('café')).toEqual(['CAFE_molido', 'Café 100% puro']);
    expect(await found('%')).toEqual(['Café 100% puro']);
    expect(await found('_')).toEqual(['CAFE_molido']);
    expect(await found('.*')).toEqual([]);
    expect(await found('  ')).toHaveLength(4);
  });

  it('by stock, by missing price, by a cost that rose and by currency, alone and together', async () => {
    const me = rig('overview-filters').visitor();
    await me.add('Sube', { currency: 'USD', amount: '1', snapshot: '400', quantity: 2 });
    await me.add('Casi igual', { currency: 'USD', amount: '1', snapshot: '498', quantity: 0 });
    await me.add('Baja', { currency: 'EUR', amount: '1', snapshot: '700' });
    await me.add('Sin tasa', { currency: 'MXN', amount: '1', snapshot: '25' });
    await me.add('En pesos', { quantity: 0 });
    expect(names(await me.see('?show=IN_STOCK'))).toEqual(['Sin tasa', 'Baja', 'Sube']);
    expect(names(await me.see('?show=OUT_OF_STOCK'))).toEqual(['En pesos', 'Casi igual']);
    expect(names(await me.see('?show=NO_PRICE'))).toEqual(['Sin tasa']);
    expect(names(await me.see('?show=COST_UP'))).toEqual(['Sube']); // 498 → 500 is told as "Igual"
    expect(names(await me.see('?currency=USD'))).toEqual(['Casi igual', 'Sube']);
    expect(names(await me.see('?currency=USD&show=IN_STOCK&q=su'))).toEqual(['Sube']);
    expect((await me.see('?q=nada')).meta).toMatchObject({ total: 5, summary: { products: 0, units: 0, costCup: '0', excluded: 0 }, purchaseCurrencies: ['CUP', 'EUR', 'MXN', 'USD'] });
  });

  it('refuses a query it does not understand, and ignores nothing silently', async () => {
    const me = rig('overview-bad').visitor();
    for (const query of ['?show=OTHER', '?currency=us', '?currency=U', '?limit=0', '?limit=101', '?cursor=xx', `?q=${'a'.repeat(201)}`, '?show=ALL&show=ALL', `?cursor=${Buffer.from('a|b').toString('base64url')}`]) {
      const response = await me.raw(query);
      expect(response.status, query).toBe(400);
      expect(((await response.json()) as { error: { code: string } }).error.code).toBe('VALIDATION_FAILED');
    }
  });
});

describe('totals', () => {
  it('add up every product that matches, not only the ones of the page, from unrounded costs and final prices', async () => {
    const me = rig('overview-totals', { USD: '333.33' }).visitor();
    for (let index = 0; index < 25; index += 1) await me.add(`Producto ${index}`, { currency: 'USD', amount: '0.01', quantity: 3 });
    const { data, meta } = await me.see('?limit=20');
    expect(data).toHaveLength(20);
    // Unit cost 3.3333, price up to the next peso: 5. 75 units.
    expect(meta).toMatchObject({ limit: 20, total: 25, summary: { products: 25, units: 75, costCup: '249.9975', saleCup: '375', profitCup: '125.0025', excluded: 0, missingRates: [] } });
    const second = await me.see(`?limit=20&cursor=${meta.nextCursor}`);
    expect(second.data).toHaveLength(5);
    expect(second.meta).toMatchObject({ nextCursor: null, summary: meta.summary });
  });

  it('leave out what has no price, count it and name its rate; without units nothing is missing', async () => {
    const me = rig('overview-missing').visitor();
    await me.add('Peso', { quantity: 2 });
    await me.add('Mexicano', { currency: 'MXN', quantity: 4, snapshot: '25' });
    await me.add('Agotado', { currency: 'CAD', quantity: 0, snapshot: '300' });
    expect((await me.see()).meta.summary).toEqual({ products: 3, units: 6, costCup: '200', saleCup: '260', profitCup: '60', excluded: 1, missingRates: ['MXN'] });
    // Not one could be counted: there is no total, which is not zero.
    expect((await me.see('?q=mexicano')).meta.summary).toEqual({ products: 1, units: 4, costCup: null, saleCup: null, profitCup: null, excluded: 1, missingRates: ['MXN'] });
    expect((await me.see('?q=agotado')).meta.summary).toMatchObject({ costCup: '0', excluded: 0 });
  });

  it('a rate that expires takes its product out of the totals', async () => {
    const r = rig('overview-expired');
    const me = r.visitor();
    await me.add('Dólar', { currency: 'USD', amount: '1' });
    await me.add('Peso');
    expect((await me.see()).meta.summary).toMatchObject({ costCup: '600', excluded: 0 });
    r.outage(10);
    expect((await me.see()).meta.summary).toMatchObject({ costCup: '600', excluded: 0 }); // old, still used
    r.outage(60);
    expect((await me.see()).meta.summary).toMatchObject({ products: 2, costCup: '100', saleCup: '130', excluded: 1, missingRates: ['USD'] });
  });
});

describe('pages and isolation', () => {
  it('goes through every match once, also when one is removed in between', async () => {
    const me = rig('overview-pages').visitor();
    const ids: string[] = [];
    for (let index = 0; index < 7; index += 1) ids.push(await me.add(index % 2 === 0 ? `Par ${index}` : `Impar ${index}`));
    const first = await me.see('?q=par&limit=3');
    expect(names(first)).toEqual(['Par 6', 'Impar 5', 'Par 4']);
    await me.remove(ids[4] as string);
    const second = await me.see(`?q=par&limit=3&cursor=${first.meta.nextCursor}`);
    expect(names(second)).toEqual(['Impar 3', 'Par 2', 'Impar 1']);
    expect(names(await me.see(`?q=par&limit=3&cursor=${second.meta.nextCursor}`))).toEqual(['Par 0']);
  });

  it('a visitor sees and adds up only their own', async () => {
    const r = rig('overview-isolation');
    const [ana, eva] = [r.visitor(), r.visitor()];
    await ana.add('De Ana', { quantity: 5 });
    await eva.add('De Eva');
    expect(names(await ana.see())).toEqual(['De Ana']);
    expect((await eva.see()).meta).toMatchObject({ total: 1, summary: { units: 1 } });
    const cursor = Buffer.from(`2999-01-01T00:00:00.000Z|00000000-0000-4000-8000-000000000000`).toString('base64url');
    expect(names(await eva.see(`?cursor=${cursor}`))).toEqual(['De Eva']);
    expect(JSON.stringify(await ana.see())).not.toMatch(/userId|tokenHash/);
  });

  it('brings the rates of the site, and only GET exists', async () => {
    const me = rig('overview-route').visitor();
    expect((await me.see()).meta.rates.map(({ code }) => code)).toEqual(expect.arrayContaining(['USD', 'EUR']));
    for (const method of ['HEAD', 'OPTIONS', 'POST', 'PUT', 'PATCH', 'DELETE'] as const) {
      const response = await route[method]();
      expect([response.status, response.headers.get('allow')], method).toEqual([405, 'GET']);
    }
  });
});
