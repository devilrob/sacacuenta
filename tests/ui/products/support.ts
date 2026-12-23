/** Author: Roberto Martin — www.getconnection.us */
import { expect } from 'vitest';
import type { ExchangeRateProvider, GetRatesContext } from '../../../src/domain/rates/provider';
import { handleProductRequest, type ProductAction, type ProductHttpOptions } from '../../../src/server/inventory/http';
import { decorateProductResponse } from '../../../src/server/inventory/valuation-service';
import { MockRateProvider } from '../../../src/server/providers/mock';
import { composeRateService } from '../../../src/server/rates/http';
import { FakeClock, T0, newSessionEnv, seededIds } from '../../identity/support';

/**
 * Test support for REAL API-shaped fixtures. Requests go through the accepted handler
 * (`handleProductRequest`: real session, CSRF, repository, migrated SQLite) and the accepted decoration
 * (`decorateProductResponse`), exactly as the thin `/api/products` routes compose them, over the accepted rate service
 * with an injected provider and clock. The bodies the UI tests read are therefore what the product APIs really return.
 * Rates are DEVELOPMENT TEST DATA, not market data. (Pattern of tests/api/valuation.test.ts.)
 */

export const ORIGIN = 'http://localhost:3000';
export const CONFIG = { freshMaxAgeSeconds: 21600, staleMaxAgeSeconds: 172800, refreshMinIntervalSeconds: 300 };
export const RATES = { USD: '710.00', EUR: '810.00', MLC: '448.09', CAD: '467.11', MXN: '49.94', ZELLE: '696.83', CLA: '621.90' } as const;

/**
 * A non-mock fetched-provider test double (the rate-snapshot schema admits only the fetched sources `mock` and
 * `eltoque`, so it reports `eltoque` with `isMock: false`: TEST DATA ONLY, no real provider is contacted). It can be
 * switched to fail, to produce fresh and last-known (fallback) data.
 */
export class SwitchableProvider implements ExchangeRateProvider {
  readonly id = 'test-provider';
  // A fetched provider kind (the service accepts only fetched providers); its quotes are NOT marked mock.
  readonly kind = 'mock' as const;
  failing = false;
  async getRates({ now }: GetRatesContext) {
    if (this.failing) throw new Error('provider down (test)');
    const at = now.toISOString();
    return { quotes: Object.entries(RATES).map(([code, cupPerUnit]) => ({ code: code as keyof typeof RATES, cupPerUnit, observedAt: at, fetchedAt: at, source: 'eltoque', isMock: false })) };
  }
}

export const mockProvider = () => new MockRateProvider({ _meta: { mock: true }, rates: RATES });

export type Rig = ReturnType<typeof rig>;

export function rig(seed: string, provider: ExchangeRateProvider | null) {
  const env = newSessionEnv(seed);
  const clock = new FakeClock(T0);
  const service = composeRateService({ dataDir: env.dir, rateProvider: 'mock', config: CONFIG, clock, ids: seededIds(`${seed}:rates`), provider });
  const options: ProductHttpOptions = { identity: env.identity, clock: env.clock, ids: seededIds(`${seed}:inventory`), dataDir: env.dir, trustProxy: false, databaseHealthy: () => true, log: () => {} };
  let cookie: string | undefined;

  async function call(action: ProductAction, id: string | null, body?: unknown, path?: string): Promise<Response> {
    const method = action === 'list' || action === 'get' ? 'GET' : 'POST';
    const headers: Record<string, string> = { host: 'localhost:3000' };
    if (method !== 'GET') headers['origin'] = ORIGIN;
    if (body !== undefined) headers['content-type'] = 'application/json';
    if (cookie !== undefined) headers['cookie'] = cookie;
    const url = `${ORIGIN}${path ?? (id === null ? '/api/products' : `/api/products/${id}`)}`;
    const request = new Request(url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const response = await decorateProductResponse(await handleProductRequest(action, request, id, options), { rateService: service, log: () => {} });
    const setCookie = response.headers.get('set-cookie');
    if (setCookie !== null && cookie === undefined) cookie = setCookie.split(';')[0];
    return response;
  }

  return {
    env,
    clock,
    /** Creates a product through the real API and returns its representation. */
    async create(body: Record<string, unknown>) {
      const response = await call('create', null, body);
      expect(response.status, await response.clone().text()).toBe(201);
      return (await response.json()).data as { id: string };
    },
    /** The real `GET /api/products` body. */
    async list(query = ''): Promise<unknown> {
      const response = await call('list', null, undefined, `/api/products${query}`);
      expect(response.status).toBe(200);
      return response.json();
    },
    /** The real `GET /api/products/{id}` response. */
    get: (id: string) => call('get', id),
  };
}

export function productBody(overrides: Record<string, unknown> = {}, acquisition: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    name: 'Arroz',
    quantityOnHand: 5,
    marginPercent: '30',
    acquisition: { purchaseAmount: '100', purchaseCurrency: 'USD', amountBasis: 'PER_LOT', quantityPurchased: 2, purchasedAt: '2030-01-10', rateSnapshot: { cupPerUnit: '700.00' }, ...acquisition },
    ...overrides,
  };
}
