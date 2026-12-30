/** Author: Roberto Martin — www.getconnection.us */
import { handleProductRequest, type ProductAction, type ProductHttpOptions } from '../../../../src/server/inventory/http';
import { decorateProductResponse } from '../../../../src/server/inventory/valuation-service';
import { composeRateService } from '../../../../src/server/rates/http';
import { MockRateProvider } from '../../../../src/server/providers/mock';
import { FakeClock, T0, count, newSessionEnv, seededIds } from '../../../identity/support';

/**
 * Test support: a `fetch` backed by the REAL accepted product API. A request the forms send
 * (`POST /api/products`, `PATCH`/`DELETE`/`GET /api/products/{id}`, `POST /api/products/{id}/corrections`) is routed to
 * the accepted handler (real session cookie, CSRF check, schema validation, repository, migrated SQLite) and
 * the accepted decoration, exactly as the thin route files compose them. So every success and every error
 * body the form code classifies here is what the API really returns. Rates are DEVELOPMENT TEST DATA.
 *
 * The browser sends `Origin` on same-origin mutations; the adapter does the same unless `origin: null` (to prove the
 * CSRF check stays in force), and keeps the session cookie the API sets, like a browser cookie jar.
 */

export const ORIGIN = 'http://localhost:3000';
const CONFIG = { freshMaxAgeSeconds: 21600, staleMaxAgeSeconds: 172800, refreshMinIntervalSeconds: 300 };
export const RATES = { USD: '710.00', EUR: '810.00', MLC: '448.09', CAD: '467.11', MXN: '49.94', ZELLE: '696.83', CLA: '621.90' } as const;

export type Recorded = { method: string; url: string; body: unknown; contentType: string | null; credentials: RequestCredentials | undefined };

function route(method: string, path: string): { action: ProductAction; id: string | null } {
  const correction = /^\/api\/products\/([^/]+)\/corrections$/.exec(path);
  if (correction !== null && method === 'POST') return { action: 'correct', id: decodeURIComponent(correction[1] as string) };
  if (path === '/api/products/overview' && method === 'GET') return { action: 'overview', id: null };
  const one = /^\/api\/products\/([^/]+)$/.exec(path);
  if (one !== null) {
    const id = decodeURIComponent(one[1] as string);
    if (method === 'GET') return { action: 'get', id };
    if (method === 'PATCH') return { action: 'patch', id };
    if (method === 'DELETE') return { action: 'delete', id };
  }
  if (path === '/api/products' && method === 'POST') return { action: 'create', id: null };
  if (path === '/api/products' && method === 'GET') return { action: 'list', id: null };
  throw new Error(`no such product API route in this test: ${method} ${path}`);
}

export function apiRig(seed: string, settings: { origin?: string | null } = {}) {
  const env = newSessionEnv(seed);
  const clock = new FakeClock(T0);
  const service = composeRateService({
    dataDir: env.dir,
    rateProvider: 'mock',
    config: CONFIG,
    clock,
    ids: seededIds(`${seed}:rates`),
    provider: new MockRateProvider({ _meta: { mock: true }, rates: RATES }),
  });
  const options: ProductHttpOptions = { identity: env.identity, clock: env.clock, ids: seededIds(`${seed}:inventory`), dataDir: env.dir, trustProxy: false, databaseHealthy: () => true, log: () => {} };
  const calls: Recorded[] = [];
  let cookie: string | undefined;

  const fetch = async (input: string, init: RequestInit = {}): Promise<Response> => {
    const method = init.method ?? 'GET';
    const url = new URL(input, ORIGIN);
    const given = new Headers(init.headers);
    const body = typeof init.body === 'string' ? init.body : undefined;
    calls.push({ method, url: input, body: body === undefined ? undefined : JSON.parse(body), contentType: given.get('content-type'), credentials: init.credentials });
    const headers: Record<string, string> = { host: 'localhost:3000' };
    const origin = settings.origin === undefined ? ORIGIN : settings.origin;
    if (method !== 'GET' && origin !== null) headers['origin'] = origin;
    const contentType = given.get('content-type');
    if (contentType !== null) headers['content-type'] = contentType;
    if (cookie !== undefined) headers['cookie'] = cookie;
    const { action, id } = route(method, url.pathname);
    // As Next.js hands a mutation to the route: a bodiless POST/PATCH/DELETE from the browser still arrives with an
    // (empty) body stream and, per the Fetch standard, without Content-Length for DELETE and PATCH.
    const request = new Request(url, { method, headers, body: body ?? (method === 'GET' ? undefined : '') });
    const response = await decorateProductResponse(await handleProductRequest(action, request, id, options), { rateService: service, log: () => {} });
    const setCookie = response.headers.get('set-cookie');
    if (setCookie !== null && cookie === undefined) cookie = setCookie.split(';')[0];
    return response;
  };

  return {
    env,
    fetch,
    calls,
    users: () => count(env.dbPath, 'users'),
    /** The product as the real `GET /api/products/{id}` returns it. */
    get: async (id: string): Promise<Record<string, unknown>> => ((await (await fetch(`/api/products/${id}`)).json()) as { data: Record<string, unknown> }).data,
  };
}

/** A deferred `fetch`: the request is recorded and answered only when the test resolves it. */
export function deferredFetch() {
  const pending: { url: string; init: RequestInit; resolve: (response: Response) => void }[] = [];
  const fetch = (url: string, init: RequestInit = {}) => new Promise<Response>((resolve) => pending.push({ url, init, resolve }));
  return { fetch, pending };
}

export const json = (body: unknown, status: number) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

/** Lets queued promise callbacks run. */
export const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
