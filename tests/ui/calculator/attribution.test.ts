/** Author: Roberto Martin — www.getconnection.us */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { CalculatorScreen } from '../../../src/app/calculator/CalculatorScreen';
import { initialForm, type CalculatorRate } from '../../../src/app/calculator/logic';
import { CURRENCIES } from '../../../src/domain/rates/currencies';
import { getDictionary } from '../../../src/i18n';

/**
 * Canonical attribution in the calculator and the converter: in the "rates used" rows, exactly
 * `Fuente: elTOQUE · Tasas referenciales` with only `elTOQUE` linked to https://eltoque.com/tasas-de-cambio-cuba, for a rate
 * whose recorded source is `eltoque` (kept while STALE or EXPIRED); never for `mock`, `manual`, `user` or any other source.
 * The decision reads the rate's `source` only: nothing is inferred from the value, status or note text.
 */

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: () => undefined }), usePathname: () => '/' }));
const d = getDictionary();
const CODES = CURRENCIES.map((currency) => currency.code);
const CANONICAL_TEXT = 'Fuente: elTOQUE · Tasas referenciales';
const CANONICAL_URL = 'https://eltoque.com/tasas-de-cambio-cuba';
const ATTRIBUTION_HTML = `<span class="rate-source">Fuente: <a href="${CANONICAL_URL}" rel="noreferrer">elTOQUE</a> · Tasas referenciales`;

const rate = (patch: Partial<CalculatorRate> & { code: string }): CalculatorRate => ({ cupPerUnit: '710.00', status: 'FRESH', ageSeconds: 120, source: 'eltoque', isMock: false, isFallback: false, ...patch });

/** The calculator server-rendered for a purchase in `code` (so that rate is the row shown). */
const view = (code: string, rates: readonly CalculatorRate[], initialMode: 'price' | 'convert' = 'price') =>
  renderToStaticMarkup(createElement(CalculatorScreen, { day: '2030-01-10', currencies: CODES, rates, initialMode, initialForm: { ...initialForm(code), amount: '100', marginPercent: '30' }, dictionary: d }));
const rowOf = (markup: string, code: string) => new RegExp(`<li class="calc-rate" data-code="${code}">[\\s\\S]*?</li>`).exec(markup)?.[0] ?? '';
const text = (markup: string) => markup.replace(/<[^>]*>/g, '');

describe('/calculator: attribution for rates whose recorded source is eltoque', () => {
  it('FRESH: exact markup, exact text, one link on the name only, no generic provider note', () => {
    const row = rowOf(view('USD', [rate({ code: 'USD' })]), 'USD');
    expect(row).toContain(ATTRIBUTION_HTML);
    expect(text(row)).toContain(CANONICAL_TEXT);
    expect(row.match(/<a /g)).toHaveLength(1);
    expect(row.match(/<a [^>]*>([^<]*)<\/a>/)?.[1]).toBe('elTOQUE');
    expect(row).not.toContain(d.rateSource.provider);
    expect(row).toContain(`<span class="tag tag--ok" data-status="FRESH">${d.rateStatus.FRESH}, hace 2 min</span>`);
  });

  it('the converter attributes the same rate in the same words', () => {
    const rates = [rate({ code: 'USD' })];
    expect(rowOf(view('USD', rates, 'convert'), 'USD')).toBe(rowOf(view('USD', rates), 'USD'));
  });

  it('STALE (fallback): still attributed, with the stale label, its age and the fallback note', () => {
    const row = rowOf(view('EUR', [rate({ code: 'EUR', status: 'STALE', isFallback: true })]), 'EUR');
    expect(row).toContain(ATTRIBUTION_HTML);
    expect(row).toContain(`<span class="tag tag--warn" data-status="STALE">${d.rateStatus.STALE}, hace 2 min</span>`);
    expect(row).toContain(d.rates.fallback);
  });

  it('EXPIRED: no price is given (the calculator says the rate expired) but the rate shown keeps its provenance', () => {
    const markup = view('MLC', [rate({ code: 'MLC', status: 'EXPIRED', isFallback: true })]);
    expect(markup).toContain(d.calculator.ratesExpired.replace('{0}', 'MLC'));
    expect(markup).not.toContain('class="calc-figures"');
    const row = rowOf(markup, 'MLC');
    expect(row).toContain(ATTRIBUTION_HTML);
    expect(row).toContain(`<span class="tag tag--bad" data-status="EXPIRED">${d.rateStatus.EXPIRED}, hace 2 min</span>`);
  });

  it('every attributed row of a multi-rate calculation carries it once', () => {
    const rates = [rate({ code: 'USD' }), rate({ code: 'EUR', status: 'STALE' })];
    const markup = renderToStaticMarkup(
      createElement(CalculatorScreen, {
        day: '2030-01-10', currencies: CODES,
        rates,
        initialForm: { ...initialForm('USD'), amount: '100', marginPercent: '30', extras: [{ label: 'x', amount: '5', currency: 'EUR', basis: 'PER_UNIT' }] },
        dictionary: d,
      }),
    );
    expect(markup.match(/<a href=/g)).toHaveLength(2);
    expect(markup.match(/Tasas referenciales/g)).toHaveLength(2);
  });
});

describe('/calculator negative controls: no elTOQUE attribution for any other source', () => {
  it.each([
    ['mock', { source: 'mock', isMock: true }, d.rateSource.mock],
    ['manual', { source: 'manual' }, d.rateSource.manual],
    ['user', { source: 'user' }, d.rateSource.user],
    ['another provider', { source: 'provider-x' }, d.rateSource.provider],
    ['an inherited object key', { source: 'constructor' }, d.rateSource.provider],
    ['eltoque flagged mock', { source: 'eltoque', isMock: true }, d.rateSource.mock],
  ] as const)('%s, in the calculator and in the converter', (_name, patch, label) => {
   for (const mode of ['price', 'convert'] as const) {
    const row = rowOf(view('USD', [rate({ code: 'USD', ...patch })], mode), 'USD');
    expect(row).not.toBe('');
    expect(row).not.toContain('elTOQUE');
    expect(row).not.toContain('Tasas referenciales');
    expect(row).not.toContain(CANONICAL_URL);
    expect(row).not.toContain('<a ');
    if (label !== null) expect(row).toContain(label);
   }
  });

  it('UNAVAILABLE (no source) shows no attribution', () => {
    const markup = view('CAD', [rate({ code: 'CAD', status: 'UNAVAILABLE', cupPerUnit: null, source: null })]);
    expect(markup).not.toContain('elTOQUE');
    expect(markup).not.toContain('Tasas referenciales');
  });

  it('identical value and status, different source: only the eltoque row is attributed (nothing inferred from the value)', () => {
    const eltoque = rowOf(view('USD', [rate({ code: 'USD' })]), 'USD');
    const manual = rowOf(view('USD', [rate({ code: 'USD', source: 'manual' })]), 'USD');
    expect(text(eltoque)).toContain('1 USD = 710 CUP.');
    expect(text(manual)).toContain('1 USD = 710 CUP.');
    expect(eltoque).toContain('elTOQUE');
    expect(manual).not.toContain('elTOQUE');
  });

  it('a CUP-only calculation uses no rate and shows no attribution even when eltoque rates exist', () => {
    const markup = view('CUP', [rate({ code: 'USD' })]);
    expect(markup).toContain(d.calculator.noRateNeeded);
    expect(markup).not.toContain('Tasas referenciales');
  });
});
