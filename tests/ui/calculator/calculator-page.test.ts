/** Author: Roberto Martin — www.getconnection.us */
import { join } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CalculatorScreen } from '../../../src/app/calculator/CalculatorScreen';
import { initialForm, type CalculatorForm, type CalculatorRate } from '../../../src/app/calculator/logic';
import CalculatorPage, { metadata } from '../../../src/app/calculator/page';
import Home, { dynamic as homeDynamic, metadata as homeMetadata } from '../../../src/app/page';
import RootLayout from '../../../src/app/layout';
import { CURRENCIES } from '../../../src/domain/rates/currencies';
import { getDictionary } from '../../../src/i18n';
import { count, installMigratedTemplate, newMigratedDataDir, tempDir } from '../../identity/support';

/**
 * `/calculator` (ARC-UX-1/2/3, ARC-ID-7, ARC-RATE-5): the real page over the real rates layer, and the
 * calculator component server-rendered in each state. Server rendering runs no effects, so a result that appears here
 * was derived from the form state during render — the same path every input change takes in the browser.
 */

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: () => undefined }), usePathname: () => '/' }));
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
    createElement(CalculatorScreen, { day: '2030-01-10', currencies: CODES, rates, initialForm: { ...initialForm('USD'), amount: '100', marginPercent: '30', ...patch }, dictionary: d }),
  );
const resultArea = (html: string) => html.slice(html.indexOf('<section class="panel calc-result"'));
/** The written-out sum: label, the engine's value and what the reader sees. */
const sum = (html: string) =>
  [...html.matchAll(/<dt>([^<]+)<\/dt><dd class="number">([\s\S]*?)<\/dd>/g)].map((m) => [m[1], /value="([^"]+)"/.exec(m[2]!)?.[1], m[2]!.replace(/<[^>]*>/g, '')]);
const badges = (html: string) => [...html.matchAll(/<span class="tag tag--[a-z]+" data-status="([A-Z]+)">([^<]+)<\/span>/g)].map((m) => [m[1], m[2]]);

describe('/calculator page (real rates layer)', () => {
  it('mock provider: Spanish form with registry currencies, decimal inputs and defaults; incomplete prompt, no numbers', async () => {
    vi.stubEnv('DATA_DIR', newMigratedDataDir());
    vi.stubEnv('RATE_PROVIDER', 'mock');
    const html = renderToStaticMarkup(await CalculatorPage());
    expect(html).toContain(`<h1 class="page-title">${c.title}</h1>`);
    expect(html).toContain(`aria-label="${c.formLabel}"`);
    const options = (select: string) => [...select.matchAll(/<option value="([^"]+)"/g)].map((m) => m[1]);
    const selects = [...html.matchAll(/<select[^>]*>([\s\S]*?)<\/select>/g)].map((m) => m[1] as string);
    expect(options(selects[0]!)).toEqual(['CUP', 'USD', 'EUR', 'MLC', 'CAD', 'MXN', 'ZELLE', 'CLA']);
    expect(selects[0]).toContain('<option value="USD" selected="">USD</option>');
    const modes = [...html.matchAll(/<label class="choice"><input ([^>]*)\/>([^<]+)<\/label>/g)].map((m) => [/value="([^"]+)"/.exec(m[1]!)?.[1], m[1]!.includes('checked=""'), m[2]]);
    expect(modes).toEqual([['MARKUP_ON_COST', true, d.calculatorMarginMode.MARKUP_ON_COST], ['MARGIN_ON_PRICE', false, d.calculatorMarginMode.MARGIN_ON_PRICE]]);
    expect(options(selects[1]!)).toEqual(['0.01', '1', '5', '10', '50', '100', 'other']);
    expect(selects[1]).toContain('<option value="1" selected="">');
    expect(options(selects[2]!)).toEqual(['HALF_UP', 'HALF_EVEN', 'UP', 'DOWN']);
    expect(selects[2]).toContain(`<option value="HALF_UP" selected="">${d.calculatorRoundingMode.HALF_UP}</option>`);
    expect((html.match(/inputmode="decimal"/gi) ?? []).length).toBe(2);
    expect(html).toMatch(/<input[^>]*inputmode="decimal"[^>]*value="30"/i);
    expect(html).toContain('aria-pressed="true">30 %</button>');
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
    expect(html).toContain(`<p class="notice__message">${d.rates.serviceUnavailable}</p>`);
    expect(html).toContain(`<h1 class="page-title">${c.title}</h1>`);
    expect(html).not.toContain(missing);
    expect(html).not.toMatch(/SERVICE_UNAVAILABLE|INTERNAL_ERROR|sqlite|Error:/);
  });

  it('inside the shell: one shell-owned main with the calculator, and the bottom navigation links to this route', async () => {
    vi.stubEnv('DATA_DIR', newMigratedDataDir());
    vi.stubEnv('RATE_PROVIDER', 'mock');
    const html = renderToStaticMarkup(createElement(RootLayout, null, await CalculatorPage()));
    expect((html.match(/<main[\s>]/g) ?? []).length).toBe(1);
    expect(html).toMatch(/<main id="contenido" class="app-main"><section><h1 class="page-title">/);
    expect(html).toMatch(/<a class="bottom-nav__link" aria-current="page" href="\/">/);
  });

  it('`/` is this same page, read per request like it', () => {
    expect(Home).toBe(CalculatorPage);
    expect(homeMetadata).toBe(metadata);
    expect(homeDynamic).toBe('force-dynamic');
  });
});

describe('Result states (ARC-UX-2: the rate used and its status are shown with every price)', () => {
  it('FRESH: CUP cost and suggested price from the engine, the rate used and its status', () => {
    const html = resultArea(view());
    expect(sum(html)).toEqual([
      ['100 USD × 710', '71000', '71.000 CUP'],
      [c.costLabel, '71000', '71.000 CUP'],
      ['Tu ganancia, 30 % del costo', '21300', '+ 21.300 CUP'],
      [c.priceLabel, '92300', '92.300 CUP'],
    ]);
    expect(html).toContain('1 USD = 710 CUP.');
    expect(badges(html)).toEqual([['FRESH', `${d.rateStatus.FRESH}, hace 2 min`]]);
    expect(html).toContain(d.rateSource.provider);
  });

  it('STALE fallback: the price is shown and the rate stays labelled STALE with its fallback note (never fresh)', () => {
    const html = resultArea(view({ currency: 'EUR' }));
    expect(html).toContain('calc-figures');
    expect(badges(html)).toEqual([['STALE', `${d.rateStatus.STALE}, hace 2 min`]]);
    expect(html).not.toMatch(/FRESH|tag--ok/);
    expect(html).toContain(d.rates.fallback);
  });

  it('EXPIRED: an explanation naming the code, the rate with its EXPIRED label, and no numbers', () => {
    const html = resultArea(view({ currency: 'MLC' }));
    expect(html).toContain(c.ratesExpired.replace('{0}', 'MLC'));
    expect(badges(html)).toEqual([['EXPIRED', `${d.rateStatus.EXPIRED}, hace 2 min`]]);
    expect(html).not.toContain('calc-figures');
  });

  it('UNAVAILABLE: an explanation, no rate value and no numbers', () => {
    const html = resultArea(view({ currency: 'CAD' }));
    expect(html).toContain(c.ratesUnavailable.replace('{0}', 'CAD'));
    expect(badges(html)).toEqual([['UNAVAILABLE', d.rateStatus.UNAVAILABLE]]);
    expect(html).toContain(c.ownRateHelp);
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
    expect(html).toContain('<data value="130">130</data>');
    expect(html).toContain(c.noRateNeeded);
  });

  it('a non-positive rounded price: its own explanation and no numbers', () => {
    const html = resultArea(view({ currency: 'CUP', amount: '0,1', marginPercent: '0', roundingMode: 'DOWN' }));
    expect(html).toContain(c.priceNotPositive);
    expect(html).not.toContain('calc-figures');
  });
});

describe('What the sum shows', () => {
  it('a percentage of the sale is told as such, and the profit is what the final price leaves', () => {
    expect(sum(resultArea(view({ currency: 'CUP', amount: '1000', marginMode: 'MARGIN_ON_PRICE', marginPercent: '25' })))).toEqual([
      [c.purchaseLine, '1000', '1.000 CUP'],
      [c.costLabel, '1000', '1.000 CUP'],
      ['Tu ganancia, 25 % de la venta', '333', '+ 333 CUP'],
      [c.priceLabel, '1333', '1.333 CUP'],
    ]);
  });

  it('extras in several currencies are one line; an empty one costs nothing and asks for no rate', () => {
    const extra = (amount: string, currency: string) => ({ label: 'x', amount, currency, basis: 'PER_UNIT' as const });
    const html = resultArea(view({ amount: '1', extras: [extra('10', 'CUP'), extra('2', 'EUR'), extra('', 'CAD')] }));
    expect(sum(html)[1]).toEqual([c.extrasLine, '1630', '+ 1.630 CUP']);
    expect([...html.matchAll(/<li class="calc-rate" data-code="([A-Z]+)"/g)].map((m) => m[1])).toEqual(['USD', 'EUR']);
    expect(resultArea(view({ extras: [extra('5', 'CAD')] }))).toContain(c.extraRateMissing.replace('{0}', 'CAD'));
  });

  it('a price below the cost, because of the rounding, shows a loss and not a gain', () => {
    const line = sum(resultArea(view({ currency: 'CUP', amount: '104', marginPercent: '0', roundingStep: '10' })))[2];
    expect(line?.slice(1)).toEqual(['-4', '-4 CUP']);
  });

  it('the reader can write their own rate only where the site has none to use', () => {
    for (const currency of ['CAD', 'MLC']) expect(view({ currency })).toContain(c.ownRateLabel.replace('{0}', currency));
    for (const currency of ['USD', 'EUR', 'MXN', 'CUP']) expect(view({ currency })).not.toContain(c.ownRateHint);
  });
});

describe('Converter', () => {
  const convert = (currency: string) =>
    resultArea(renderToStaticMarkup(createElement(CalculatorScreen, { day: '2030-01-10', currencies: CODES, rates: RATES, initialMode: 'convert', initialForm: initialForm(currency), dictionary: d })));

  it('starts with an example that already shows an answer, with its rate and state', () => {
    const html = convert('USD');
    expect(sum(html)).toEqual([['100 USD son', '71000', '71.000 CUP']]);
    expect(badges(html)).toEqual([['FRESH', `${d.rateStatus.FRESH}, hace 2 min`]]);
  });

  it.each([['CAD', d.converter.ratesUnavailable], ['MLC', d.converter.ratesExpired]])('%s gives no figure and says why', (code, message) => {
    const html = convert(code);
    expect(html).toContain(message.replace('{0}', code));
    expect(html).not.toMatch(/calc-figures|<data/);
  });
});

describe('Invalid input: inline, associated errors and no result', () => {
  it('the invalid control is marked, described by its message, and the result area shows no numbers', () => {
    const html = view({ amount: '12,3,4' });
    const input = /<input id="([^"]+)-amount"[^>]*>/.exec(html)!;
    expect(input[0]).toContain('aria-invalid="true"');
    const describedBy = /aria-describedby="([^"]+)"/.exec(input[0])![1]!.split(' ');
    const errorId = describedBy.find((id) => id.endsWith('-amount-error'))!;
    expect(html).toContain(`<p id="${errorId}" class="field__error">${d.calculatorError.number}</p>`);
    expect(resultArea(html)).toContain(c.invalid);
    expect(resultArea(html)).not.toMatch(/calc-figures|<data/);
  });

  it('valid controls are not marked invalid, and every description points at text that exists', () => {
    const html = view({ currency: 'CAD' });
    expect(html).not.toContain('aria-invalid');
    const described = [...html.matchAll(/aria-describedby="([^"]+)"/g)].map((m) => m[1]);
    expect(described.length).toBe(2);
    for (const id of described) expect(html).toContain(`<p id="${id}" class="field__hint">`);
  });

  it('every control has a name; decimal fields use inputmode decimal; nothing submits', () => {
    const html = view({ extras: [{ label: 'x', amount: '2', currency: 'CUP', basis: 'PER_UNIT' }] });
    const controls = [...html.matchAll(/<(?:input|select) (?:class="[^"]+" )?id="([^"]+)"[^>]*>/g)];
    expect(controls.length).toBe(9);
    for (const [tag, id] of controls) expect(tag.includes('aria-label="') || tag.includes('type="radio"') || html.includes(`<label class="field__label" for="${id}">`), tag).toBe(true);
    expect((html.match(/inputmode="decimal"/gi) ?? []).length).toBe(3);
    expect(html).toContain(`aria-label="${c.removeExtraLabel.replace('{0}', '1')}">${c.removeExtra}</button>`);
    expect(html).toContain(`>${c.addExtra}</button>`);
    expect(html).not.toMatch(/type="submit"/);
  });

  it('the result region is announced politely as it recalculates', () => {
    expect(view()).toContain(`<section class="panel calc-result" aria-live="polite" aria-label="${c.resultTitle}">`);
  });
});
