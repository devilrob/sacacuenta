/** Author: Roberto Martin — www.getconnection.us */
import { join } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Calculator } from '../../../src/app/calculator/Calculator';
import { initialForm, type CalculatorForm, type CalculatorRate } from '../../../src/app/calculator/logic';
import CalculatorPage, { metadata } from '../../../src/app/calculator/page';
import RootLayout from '../../../src/app/layout';
import { CURRENCIES } from '../../../src/domain/rates/currencies';
import { getDictionary } from '../../../src/i18n';
import { count, installMigratedTemplate, newMigratedDataDir, tempDir } from '../../identity/support';

/**
 * `/calculator` (ARC-UX-1/2/3, ARC-ID-7, ARC-RATE-5): the real page over the real rates layer, and the
 * calculator component server-rendered in each state. Server rendering runs no effects, so a result that appears here
 * was derived from the form state during render — the same path every input change takes in the browser.
 */

installMigratedTemplate();
const d = getDictionary();
const c = d.calculator;
const CODES = CURRENCIES.map((currency) => currency.code);
let stderr: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
});
afterEach(() => {
  stderr.mockRestore();
  vi.unstubAllEnvs();
});

const RATES: CalculatorRate[] = [
  { code: 'USD', cupPerUnit: '710.00', status: 'FRESH', ageSeconds: 120, source: 'provider-x', isMock: false, isFallback: false },
  { code: 'EUR', cupPerUnit: '810.00', status: 'STALE', ageSeconds: 120, source: 'provider-x', isMock: false, isFallback: true },
  { code: 'MLC', cupPerUnit: '448.09', status: 'EXPIRED', ageSeconds: 120, source: 'provider-x', isMock: false, isFallback: true },
  { code: 'CAD', cupPerUnit: null, status: 'UNAVAILABLE', ageSeconds: null, source: null, isMock: false, isFallback: false },
  { code: 'MXN', cupPerUnit: '49.94', status: 'FRESH', ageSeconds: 120, source: 'manual', isMock: false, isFallback: false },
  { code: 'ZELLE', cupPerUnit: '696.83', status: 'FRESH', ageSeconds: 120, source: 'mock', isMock: true, isFallback: false },
];
const view = (patch: Partial<CalculatorForm> = {}, rates = RATES) =>
  renderToStaticMarkup(
    createElement(Calculator, { currencies: CODES, rates, initialForm: { ...initialForm('USD'), amount: '100', marginPercent: '30', ...patch }, dictionary: d }),
  );
const resultArea = (html: string) => html.slice(html.indexOf('<section class="calc-result"'));
const badges = (html: string) => [...html.matchAll(/<span class="calc-badge calc-badge--([a-z]+)">([^<]+)<\/span>/g)].map((m) => [m[1], m[2]]);

describe('/calculator page (real rates layer)', () => {
  it('mock provider: Spanish form with registry currencies, decimal inputs and defaults; incomplete prompt, no numbers', async () => {
    vi.stubEnv('DATA_DIR', newMigratedDataDir());
    vi.stubEnv('RATE_PROVIDER', 'mock');
    const html = renderToStaticMarkup(await CalculatorPage());
    expect(html).toContain(`<h1 class="calc__title">${c.title}</h1>`);
    expect(html).toContain(`aria-label="${c.formLabel}"`);
    const options = (select: string) => [...select.matchAll(/<option value="([^"]+)"/g)].map((m) => m[1]);
    const selects = [...html.matchAll(/<select[^>]*>([\s\S]*?)<\/select>/g)].map((m) => m[1] as string);
    expect(options(selects[0]!)).toEqual(['CUP', 'USD', 'EUR', 'MLC', 'CAD', 'MXN', 'ZELLE', 'CLA']);
    expect(selects[0]).toContain('<option value="USD" selected="">USD</option>');
    expect(options(selects[1]!)).toEqual(['MARKUP_ON_COST', 'MARGIN_ON_PRICE']);
    expect(selects[1]).toContain(`<option value="MARKUP_ON_COST" selected="">${d.calculatorMarginMode.MARKUP_ON_COST}</option>`);
    expect(options(selects[2]!)).toEqual(['HALF_UP', 'HALF_EVEN', 'UP', 'DOWN']);
    expect(selects[2]).toContain(`<option value="HALF_UP" selected="">${d.calculatorRoundingMode.HALF_UP}</option>`);
    expect((html.match(/inputmode="decimal"/gi) ?? []).length).toBe(3);
    expect(html).toMatch(/<input[^>]*inputmode="decimal"[^>]*value="1"/i);
    expect(html).toContain(c.incomplete);
    expect(html).not.toContain('calc-figures');
    expect(html).not.toMatch(/<main[\s>]/);
    expect(metadata.title).toBe(`${c.title} · ${d.app.name}`);
  });

  it('ARC-ID-7: visiting /calculator repeatedly creates no user and no session', async () => {
    const dataDir = newMigratedDataDir();
    vi.stubEnv('DATA_DIR', dataDir);
    vi.stubEnv('RATE_PROVIDER', 'mock');
    for (let i = 0; i < 3; i += 1) renderToStaticMarkup(await CalculatorPage());
    const dbPath = join(dataDir, 'sacacuenta.sqlite');
    expect(count(dbPath, 'users')).toBe(0);
    expect(count(dbPath, 'sessions')).toBe(0);
  });

  it('unusable rate store: the page still renders, with an explicit message and no error detail', async () => {
    const missing = join(tempDir('sacacuenta-calc-'), 'does-not-exist');
    vi.stubEnv('DATA_DIR', missing);
    vi.stubEnv('RATE_PROVIDER', 'manual');
    const html = renderToStaticMarkup(await CalculatorPage());
    expect(html).toContain(`<p class="calc-alert" role="status">${d.rates.serviceUnavailable}</p>`);
    expect(html).toContain(`<h1 class="calc__title">${c.title}</h1>`);
    expect(html).not.toContain(missing);
    expect(html).not.toMatch(/SERVICE_UNAVAILABLE|INTERNAL_ERROR|sqlite|Error:/);
  });

  it('inside the shell: one shell-owned main with the calculator, and the bottom navigation links to this route', async () => {
    vi.stubEnv('DATA_DIR', newMigratedDataDir());
    vi.stubEnv('RATE_PROVIDER', 'mock');
    const html = renderToStaticMarkup(createElement(RootLayout, null, await CalculatorPage()));
    expect((html.match(/<main[\s>]/g) ?? []).length).toBe(1);
    expect(html).toMatch(/<main id="contenido" class="app-main"><section class="calc">/);
    expect(html).toContain(`<a class="bottom-nav__link" href="/calculator">${d.navigation.calculator}</a>`);
  });
});

describe('Result states (ARC-UX-2: the rate used and its status are shown with every price)', () => {
  it('FRESH: CUP cost and suggested price from the engine, the rate used and its status', () => {
    const html = resultArea(view());
    expect(html).toContain(`<dt class="calc-figures__label">${c.costLabel}</dt><dd class="calc-figures__value"><data value="71000">71.000,00</data> CUP</dd>`);
    expect(html).toContain(`<dt class="calc-figures__label">${c.priceLabel}</dt><dd class="calc-figures__value"><data value="92300">92.300,00</data> CUP</dd>`);
    expect(html).toContain('<li class="calc-rate calc-rate--fresh"><span class="calc-rate__code">USD</span> <span class="calc-rate__value"><data value="710.00">710.00</data> CUP</span>');
    expect(badges(html)).toEqual([['fresh', d.rateStatus.FRESH]]);
    expect(html).toContain(d.rateSource.provider);
  });

  it('STALE fallback: the price is shown and the rate stays labelled STALE with its fallback note (never fresh)', () => {
    const html = resultArea(view({ currency: 'EUR' }));
    expect(html).toContain('calc-figures');
    expect(badges(html)).toEqual([['stale', d.rateStatus.STALE]]);
    expect(html).not.toMatch(/--fresh/);
    expect(html).toContain(d.rateStatusHelp.STALE);
    expect(html).toContain(d.rates.fallback);
  });

  it('EXPIRED: an explanation naming the code, the rate with its EXPIRED label, and no numbers', () => {
    const html = resultArea(view({ currency: 'MLC' }));
    expect(html).toContain(c.ratesExpired.replace('{0}', 'MLC'));
    expect(badges(html)).toEqual([['expired', d.rateStatus.EXPIRED]]);
    expect(html).not.toContain('calc-figures');
  });

  it('UNAVAILABLE: an explanation, no rate value and no numbers', () => {
    const html = resultArea(view({ currency: 'CAD' }));
    expect(html).toContain(c.ratesUnavailable.replace('{0}', 'CAD'));
    expect(badges(html)).toEqual([['unavailable', d.rateStatus.UNAVAILABLE]]);
    expect(html).toContain(d.rates.noValue);
    expect(html).not.toMatch(/calc-figures|<data/);
  });

  it('mock rate: the result carries the test-data note and source (ARC-RATE-5)', () => {
    const html = resultArea(view({ currency: 'ZELLE' }));
    expect(html).toContain(c.mockNote);
    expect(html).toContain(d.rateSource.mock);
  });

  it('manual rate: shown as a manual source', () => {
    expect(resultArea(view({ currency: 'MXN' }))).toContain(d.rateSource.manual);
  });

  it('CUP only: no rate needed, and it says so', () => {
    const html = resultArea(view({ currency: 'CUP' }));
    expect(html).toContain('<data value="130">130,00</data>');
    expect(html).toContain(c.noRateNeeded);
  });

  it('a non-positive rounded price: its own explanation and no numbers', () => {
    const html = resultArea(view({ currency: 'CUP', amount: '0,1', marginPercent: '0', roundingMode: 'DOWN' }));
    expect(html).toContain(c.priceNotPositive);
    expect(html).not.toContain('calc-figures');
  });
});

describe('Invalid input: inline, associated errors and no result', () => {
  it('the invalid control is marked, described by its message, and the result area shows no numbers', () => {
    const html = view({ amount: '12,3,4' });
    const input = /<input id="([^"]+)-amount"[^>]*>/.exec(html)!;
    expect(input[0]).toContain('aria-invalid="true"');
    const describedBy = /aria-describedby="([^"]+)"/.exec(input[0])![1]!.split(' ');
    const errorId = describedBy.find((id) => id.endsWith('-amount-error'))!;
    expect(html).toContain(`<p id="${errorId}" class="calc-field__error">${d.calculatorError.number}</p>`);
    expect(resultArea(html)).toContain(c.invalid);
    expect(resultArea(html)).not.toMatch(/calc-figures|<data/);
  });

  it('valid controls are not marked invalid and point only at the decimal hint', () => {
    const html = view();
    expect(html).not.toContain('aria-invalid');
    const hint = /<p id="([^"]+)" class="calc__hint">/.exec(html)![1];
    for (const m of html.matchAll(/aria-describedby="([^"]+)"/g)) expect(m[1]).toBe(hint);
  });

  it('every control has a visible associated label; decimal fields use inputmode decimal', () => {
    const html = view({ extras: [{ label: c.extraName, amount: '2', currency: 'CUP', basis: 'PER_UNIT' }] });
    const ids = [...html.matchAll(/<(?:input|select) id="([^"]+)"/g)].map((m) => m[1]);
    expect(ids.length).toBe(8);
    for (const id of ids) expect(html).toContain(`<label class="calc-field__label" for="${id}">`);
    expect((html.match(/inputmode="decimal"/gi) ?? []).length).toBe(4);
    expect(html).toContain(`<button type="button" class="calc-button calc-button--secondary">${c.removeExtra}</button>`);
    expect(html).toContain(`<button type="button" class="calc-button">${c.addExtra}</button>`);
    expect(html).not.toMatch(/type="submit"/);
  });

  it('the result region is announced politely as it recalculates', () => {
    expect(view()).toContain(`<section class="calc-result" aria-live="polite" aria-label="${c.resultTitle}">`);
  });
});
