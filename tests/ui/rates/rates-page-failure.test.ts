/** Author: Roberto Martin — www.getconnection.us */
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import RatesPage from '../../../src/app/rates/page';
import { getDictionary } from '../../../src/i18n';
import { handleRatesRequest } from '../../../src/server/rates/http';

/** Even an unexpected failure of the rates read (a rejection or an unreadable body) renders the unavailable state. */

vi.mock('../../../src/server/rates/http', () => ({ handleRatesRequest: vi.fn() }));

const d = getDictionary();
const statuses = (markup: string) => [...markup.matchAll(/data-status="([A-Z]+)"/g)].map((m) => m[1]);

// Each test sets its own read behavior (mockRejectedValue / mockResolvedValue replace the previous one).

describe('/rates never fails because of the rates read', () => {
  it('a rejected read → every code UNAVAILABLE with the explicit message, no error detail', async () => {
    vi.mocked(handleRatesRequest).mockRejectedValue(new Error('CANARY-internal-detail'));
    const markup = renderToStaticMarkup(await RatesPage());
    expect(markup).toContain(d.rates.serviceUnavailable);
    expect(statuses(markup)).toEqual(['UNAVAILABLE', 'UNAVAILABLE', 'UNAVAILABLE', 'UNAVAILABLE', 'UNAVAILABLE', 'UNAVAILABLE', 'UNAVAILABLE']);
    expect(markup).not.toContain('CANARY');
  });

  it('a 200 whose body is not JSON → the same unavailable state', async () => {
    vi.mocked(handleRatesRequest).mockResolvedValue(new Response('not json', { status: 200 }));
    const markup = renderToStaticMarkup(await RatesPage());
    expect(markup).toContain(d.rates.serviceUnavailable);
    expect(statuses(markup)).toHaveLength(7);
  });

  it('a 500 → the unavailable state, and the page is still the rates landing', async () => {
    vi.mocked(handleRatesRequest).mockResolvedValue(new Response('{"error":{"code":"INTERNAL_ERROR"}}', { status: 500 }));
    const markup = renderToStaticMarkup(await RatesPage());
    expect(markup).toContain(`<h1 class="page-title">${d.rates.title}</h1>`);
    expect(markup).toContain(d.rates.serviceUnavailable);
    expect(markup).not.toContain('INTERNAL_ERROR');
  });

  it('a 200 with a well-formed body renders exactly the returned rates and banner (no re-derivation)', async () => {
    const body = {
      data: {
        rates: [
          { code: 'USD', cupPerUnit: '1.00', status: 'EXPIRED', ageSeconds: 5, observedAt: '2030-01-01T00:00:00.000Z', source: 'mock', isMock: true, isFallback: true },
        ],
      },
      meta: { providerStatus: 'DEGRADED', generatedAt: '2030-01-01T00:00:05.000Z', anyMock: true },
    };
    vi.mocked(handleRatesRequest).mockResolvedValue(new Response(JSON.stringify(body), { status: 200 }));
    const markup = renderToStaticMarkup(await RatesPage());
    expect(statuses(markup)).toEqual(['EXPIRED']);
    expect(markup).toContain(d.rates.mockBanner);
    expect(markup).toContain(d.rates.fallback);
    expect(markup).not.toContain(d.rates.serviceUnavailable);
  });
});
