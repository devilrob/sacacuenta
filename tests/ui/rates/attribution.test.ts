/** Author: Roberto Martin — www.getconnection.us */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { getDictionary } from '../../../src/i18n';
import { formatAge, rateAttribution, RateCard, RatesLanding, type RateView } from '../../../src/ui/rates';

/**
 * Canonical attribution on the home rate screen (`/`), and the rule that decides it:
 * exactly `Fuente: elTOQUE · Tasas referenciales`, only `elTOQUE` a link to https://eltoque.com/tasas-de-cambio-cuba,
 * only for a rate whose RECORDED source is `eltoque`; never for `mock`, `manual` or `user`; kept while the rate is STALE or
 * EXPIRED; no sponsorship claim. Positive and negative controls over API-shaped rates (ARC-RATE-10).
 */

const d = getDictionary();
const html = (element: Parameters<typeof renderToStaticMarkup>[0]) => renderToStaticMarkup(element);
const card = (rate: RateView) => html(createElement('ul', null, createElement(RateCard, { rate, dictionary: d })));
const landing = (rates: readonly RateView[]) => html(createElement(RatesLanding, { rates, anyMock: false, dictionary: d }));
const text = (markup: string) => markup.replace(/<[^>]*>/g, '');

const CANONICAL_TEXT = 'Fuente: elTOQUE · Tasas referenciales';
const CANONICAL_URL = 'https://eltoque.com/tasas-de-cambio-cuba';
const ATTRIBUTION_HTML = `<p class="rate-card__meta rate-card__meta--attribution">Fuente: <a class="rate-card__source-link" href="${CANONICAL_URL}" rel="noreferrer">elTOQUE</a> · Tasas referenciales</p>`;

const HOUR = 3600;
const DAY = 86400;
const make = (patch: Partial<RateView>): RateView => ({ code: 'USD', cupPerUnit: '710.00', status: 'FRESH', ageSeconds: 120, source: 'eltoque', isMock: false, isFallback: false, ...patch });

describe('The canonical wording and link are the recorded ones (6.1)', () => {
  it('the dictionary yields exactly the canonical text, the canonical link and nothing else', () => {
    const attribution = rateAttribution('eltoque', false, d);
    expect(attribution).toEqual({ before: 'Fuente: ', name: 'elTOQUE', url: CANONICAL_URL, after: ' · Tasas referenciales' });
    expect(`${attribution?.before}${attribution?.name}${attribution?.after}`).toBe(CANONICAL_TEXT);
    expect(attribution?.url).not.toMatch(/[?#]/); // no tracking parameter
    expect(new URL(attribution?.url ?? '').hostname).toBe('eltoque.com'); // no URL shortener
  });

});

describe('The decision depends only on the recorded source (rateAttribution)', () => {
  it('eltoque (not mock) is attributed', () => {
    expect(rateAttribution('eltoque', false, d)).not.toBeNull();
  });

  it.each([
    ['no source (UNAVAILABLE)', null, false],
    ['mock data (isMock)', 'mock', true],
    ['a manual rate', 'manual', false],
    ['a user-typed value', 'user', false],
    ['an unknown provider id', 'provider-x', false],
    ['the id in another case', 'ELTOQUE', false],
    ['the id with spaces', ' eltoque ', false],
    ['an inherited object key', 'constructor', false],
    ['__proto__', '__proto__', false],
    ['eltoque flagged mock', 'eltoque', true],
  ] as const)('is not attributed: %s', (_name, source, isMock) => {
    expect(rateAttribution(source, isMock, d)).toBeNull();
  });

  it('is not inferred from the value, the status or the text shown: same value and status, different source', () => {
    for (const status of ['FRESH', 'STALE', 'EXPIRED'] as const) {
      expect(card(make({ status, source: 'eltoque' }))).toContain(ATTRIBUTION_HTML);
      expect(card(make({ status, source: 'manual' }))).not.toContain('elTOQUE');
      expect(card(make({ status, source: 'user' }))).not.toContain('elTOQUE');
    }
  });
});

describe('Home `/`: the attribution beside every provider rate, with state and age', () => {
  it('FRESH eltoque rate: attribution present once, only the name is a link, no generic provider label', () => {
    const markup = card(make({}));
    expect(markup).toContain(ATTRIBUTION_HTML);
    expect(text(markup)).toContain(CANONICAL_TEXT);
    expect(markup.match(/<a /g)).toHaveLength(1);
    expect(markup.match(/<a [^>]*>([^<]*)<\/a>/)?.[1]).toBe('elTOQUE');
    expect(markup).not.toContain(d.rateSource.provider);
    expect(markup).not.toMatch(/patrocin|oficial|aval|respald/i); // no sponsorship or endorsement claim
    expect(markup).toContain(formatAge(120, d.rates));
  });

  it('STALE eltoque rate: still attributed, with its state, help text and age', () => {
    const markup = card(make({ status: 'STALE', ageSeconds: 7 * HOUR + 5, isFallback: true }));
    expect(markup).toContain(ATTRIBUTION_HTML);
    expect(markup).toContain(`<span class="rate-badge rate-badge--stale">${d.rateStatus.STALE}</span>`);
    expect(markup).toContain(d.rateStatusHelp.STALE);
    expect(markup).toContain(formatAge(7 * HOUR + 5, d.rates));
    expect(markup).toContain(d.rates.fallback);
  });

  it('EXPIRED eltoque rate: still attributed, with its state, help text and age', () => {
    const markup = card(make({ status: 'EXPIRED', ageSeconds: 3 * DAY + 5, isFallback: true }));
    expect(markup).toContain(ATTRIBUTION_HTML);
    expect(markup).toContain(`<span class="rate-badge rate-badge--expired">${d.rateStatus.EXPIRED}</span>`);
    expect(markup).toContain(d.rateStatusHelp.EXPIRED);
    expect(markup).toContain(formatAge(3 * DAY + 5, d.rates));
  });

  it('negative controls: mock, manual, user, an unknown provider and UNAVAILABLE carry no elTOQUE attribution and no link', () => {
    const cases: RateView[] = [
      make({ source: 'mock', isMock: true }),
      make({ source: 'manual' }),
      make({ source: 'user' }),
      make({ source: 'provider-x' }),
      make({ status: 'UNAVAILABLE', cupPerUnit: null, ageSeconds: null, source: null }),
    ];
    for (const rate of cases) {
      const markup = card(rate);
      expect(markup, `${rate.source}`).not.toContain('elTOQUE');
      expect(markup, `${rate.source}`).not.toContain(CANONICAL_URL);
      expect(markup, `${rate.source}`).not.toContain('<a ');
      expect(markup, `${rate.source}`).not.toContain('Tasas referenciales');
    }
    expect(card(make({ source: 'mock', isMock: true }))).toContain(d.rateSource.mock);
    expect(card(make({ source: 'manual' }))).toContain(d.rateSource.manual);
    expect(card(make({ source: 'provider-x' }))).toContain(d.rateSource.provider); // the generic label stays for other providers
  });

  it('the landing attributes only the eltoque cards of a mixed list', () => {
    const markup = landing([make({ code: 'USD' }), make({ code: 'EUR', source: 'manual' }), make({ code: 'MLC', source: 'mock', isMock: true }), make({ code: 'CAD', status: 'EXPIRED', ageSeconds: 3 * DAY })]);
    expect(markup.match(/Tasas referenciales/g)).toHaveLength(2);
    expect(markup.match(/<a /g)).toHaveLength(2);
    expect(markup.match(/href="https:\/\/eltoque\.com\/tasas-de-cambio-cuba"/g)).toHaveLength(2);
  });
});
