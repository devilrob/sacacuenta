/** Author: Roberto Martin — www.getconnection.us */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { getDictionary } from '../../../src/i18n';
import { formatAge, rateNotices, RatesLanding, rateTag, sourceText, type NamedRate, type RateView } from '../../../src/ui/rates';
import { formatDecimalText } from '../../../src/i18n/number';
import { contrastRatio, themeTokens } from '../css-tokens';

/**
 * Rate screen components (ARC-UX-2, ARC-RATE-4, ARC-RATE-5, ARC-RATE-9): every status, the mock-data banner,
 * source / fallback / manual indication and the "updated N ago" line, over API-shaped rates (ARC-RATE-10).
 */

const d = getDictionary();
const html = (element: Parameters<typeof renderToStaticMarkup>[0]) => renderToStaticMarkup(element);
const landing = (rates: readonly RateView[], anyMock = false, serviceUnavailable = false) =>
  html(createElement(RatesLanding, { rates, anyMock, serviceUnavailable, dictionary: d }));
/** The table row (or the line, without a value) of one rate. */
const card = (rate: RateView) => /<(tr|li) class="rate-card"[\s\S]*?<\/\1>/.exec(landing([rate]))?.[0] ?? '';
const badge = (markup: string) => /<span class="tag tag--([a-z]+)" data-status="([A-Z]+)">([^<]*)<\/span>/.exec(markup)?.slice(1) ?? [];
const MINUTE = 60;
const HOUR = 3600;
const DAY = 86400;

const FRESH: RateView = { code: 'USD', cupPerUnit: '710.00', status: 'FRESH', ageSeconds: 2 * MINUTE + 5, source: 'external', isMock: false, isFallback: false };
const STALE: RateView = { code: 'EUR', cupPerUnit: '810.00', status: 'STALE', ageSeconds: 7 * HOUR + 5, source: 'external', isMock: false, isFallback: true };
const EXPIRED: RateView = { code: 'MLC', cupPerUnit: '448.09', status: 'EXPIRED', ageSeconds: 3 * DAY + 5, source: 'external', isMock: false, isFallback: true };
const UNAVAILABLE: RateView = { code: 'CAD', cupPerUnit: null, status: 'UNAVAILABLE', ageSeconds: null, source: null, isMock: false, isFallback: false };
const MANUAL: RateView = { code: 'MXN', cupPerUnit: '49.94', status: 'FRESH', ageSeconds: 30, source: 'manual', isMock: false, isFallback: false };
const MOCK: RateView = { code: 'ZELLE', cupPerUnit: '696.83', status: 'FRESH', ageSeconds: 0, source: 'mock', isMock: true, isFallback: false };

describe('Rate states (ARC-RATE-4, ARC-RATE-9, ARC-UX-2)', () => {
  it('FRESH: fresh label and styling, the value in CUP, age and source', () => {
    const markup = card(FRESH);
    expect(badge(markup)).toEqual(['ok', 'FRESH', `${d.rateStatus.FRESH}, hace 2 min`]);
    expect(markup).toContain('<th scope="row"><strong>USD</strong></th>');
    expect(markup).toContain(`<data value="710.00">710</data> ${d.rates.unit}`);
    expect(markup).toContain(d.rates.ageMinutes.replace('{0}', '2'));
    expect(markup).toContain(d.rateSource.provider);
    expect(markup).not.toContain(d.rates.fallback);
  });

  it('STALE: its own label, explanation and styling, never presented as fresh; fallback data is marked', () => {
    const markup = card(STALE);
    expect(badge(markup)).toEqual(['warn', 'STALE', `${d.rateStatus.STALE}, hace 7 h`]);
    expect(markup).not.toMatch(/FRESH|tag--ok/);
    expect(markup).not.toContain(d.rateStatus.FRESH);
    expect(markup).toContain('value="810.00"');
    expect(markup).toContain(d.rates.ageHours.replace('{0}', '7'));
    expect(markup).toContain(d.rates.fallback);
  });

  it('EXPIRED: its own label, explanation and styling, never presented as fresh', () => {
    const markup = card(EXPIRED);
    expect(badge(markup)).toEqual(['bad', 'EXPIRED', `${d.rateStatus.EXPIRED}, hace 3 días`]);
    expect(markup).not.toMatch(/FRESH|tag--ok/);
    expect(markup).not.toContain(d.rateStatus.FRESH);
    expect(markup).toContain(d.rates.ageDays.replace('{0}', '3'));
    expect(markup).toContain(d.rateSource.provider);
    expect(markup).toContain(d.rates.fallback);
  });

  it('a manual fallback says it is a manual rate, never the last value of a provider, and shows its age', () => {
    const markup = card({ ...STALE, source: 'manual', ageSeconds: 30 * DAY });
    expect(badge(markup)).toEqual(['warn', 'STALE', `${d.rateStatus.STALE}, hace 30 días`]);
    expect(markup).toContain(d.rateSource.manual);
    expect(markup).toContain(d.rateFallback.manual);
    expect(markup).not.toContain(d.rates.fallback);
    expect(markup).not.toContain('elTOQUE');
    expect(markup).toContain(d.rates.ageDays.replace('{0}', '30'));
  });

  it('UNAVAILABLE: explicit label and explanation, no value, age or source (unavailable is not zero)', () => {
    const markup = card(UNAVAILABLE);
    expect(markup).toBe(`<li class="rate-card" data-code="CAD" data-status="UNAVAILABLE"><span><strong>CAD</strong></span><span class="rate-card__note">${d.rates.noValue}</span></li>`);
  });

  it('the four statuses have four distinct labels; those with a value, three styles', () => {
    const statuses = ['FRESH', 'STALE', 'EXPIRED', 'UNAVAILABLE'] as const;
    expect(new Set(statuses.map((s) => d.rateStatus[s])).size).toBe(4);
    expect(new Set([FRESH, STALE, EXPIRED].map((r) => badge(card(r))[0])).size).toBe(3);
  });
});

describe('Mock-data banner (ARC-RATE-5)', () => {
  it('is shown, persistent and non-interactive whenever the response says any quote is mock', () => {
    const markup = landing([MOCK, FRESH], true);
    expect(d.rates.mockBanner).toContain('datos de prueba');
    expect(markup).toContain(`<div class="notice notice--warn rates-banner" role="note" aria-label="${d.rates.mockBannerLabel}"><p class="notice__message">${d.rates.mockBanner}</p></div>`);
    expect(markup).not.toMatch(/<(button|form|input|script)[\s>]/);
    expect(markup).toContain(d.rateSource.mock);
  });

  it('is shown even if meta.anyMock were false while a listed quote is mock (defensive)', () => {
    expect(landing([MOCK], false)).toContain('rates-banner');
  });

  it('is absent when no quote is mock', () => {
    const markup = landing([FRESH, STALE, EXPIRED, UNAVAILABLE, MANUAL], false);
    expect(markup).not.toContain('rates-banner');
    expect(markup).not.toContain(d.rates.mockBanner);
  });
});

describe('Source, fallback and manual indication', () => {
  it('maps the source identifiers to dictionary copy: mock, manual, any other provider; none when unavailable', () => {
    expect(sourceText(MOCK, d.rateSource)).toBe(d.rateSource.mock);
    expect(sourceText(MANUAL, d.rateSource)).toBe(d.rateSource.manual);
    expect(sourceText(FRESH, d.rateSource)).toBe(d.rateSource.provider);
    expect(sourceText({ ...FRESH, source: 'constructor' }, d.rateSource)).toBe(d.rateSource.provider);
    expect(sourceText(UNAVAILABLE, d.rateSource)).toBeNull();
  });

  it('a manual override is shown as a manual source and is not marked as fallback', () => {
    const markup = card(MANUAL);
    expect(markup).toContain(d.rateSource.manual);
    expect(markup).not.toContain(d.rates.fallback);
  });
});

describe('"updated N ago" (display only; the status is never re-derived from the age)', () => {
  it('formats whole minutes, hours and days (truncated)', () => {
    expect(formatAge(0, d.rates)).toBe(d.rates.ageJustNow);
    expect(formatAge(59, d.rates)).toBe(d.rates.ageJustNow);
    expect(formatAge(60, d.rates)).toBe(d.rates.ageMinutes.replace('{0}', '1'));
    expect(formatAge(59 * MINUTE + 59, d.rates)).toBe(d.rates.ageMinutes.replace('{0}', '59'));
    expect(formatAge(HOUR, d.rates)).toBe(d.rates.ageHours.replace('{0}', '1'));
    expect(formatAge(47 * HOUR + 59 * MINUTE, d.rates)).toBe(d.rates.ageHours.replace('{0}', '47'));
    expect(formatAge(2 * DAY, d.rates)).toBe(d.rates.ageDays.replace('{0}', '2'));
    expect(formatAge(400 * DAY, d.rates)).toBe(d.rates.ageDays.replace('{0}', '400'));
  });

  it('a young EXPIRED value keeps its EXPIRED label (the service status wins over the age)', () => {
    expect(badge(card({ ...EXPIRED, ageSeconds: 10 }))).toEqual(['bad', 'EXPIRED', `${d.rateStatus.EXPIRED}, ${d.rates.ageJustNow}`]);
  });
});

describe('Landing structure (ARC-UX-1/2/3)', () => {
  it('one h1, one table with a row per rate with a value in the given order, then the ones without, and every visible text from the dictionary or the data', () => {
    const rates = [FRESH, STALE, EXPIRED, UNAVAILABLE, MANUAL, MOCK];
    const markup = landing(rates, true);
    expect((markup.match(/<h1[\s>]/g) ?? []).length).toBe(1);
    expect(markup).toContain(`<h1 class="page-title">${d.rates.title}</h1>`);
    expect(markup).toContain(`<table class="table" aria-label="${d.rates.listLabel}">`);
    expect(markup.match(/<th scope="col"/g)).toHaveLength(5);
    // The currencies without a value go after the table, apart.
    expect([...markup.matchAll(/class="rate-card" data-code="([^"]+)"/g)].map((m) => m[1])).toEqual(['USD', 'EUR', 'MLC', 'MXN', 'ZELLE', 'CAD']);
    expect(markup).not.toMatch(/<main[\s>]/);
    const copy = new Set([...Object.values(d.rates), ...Object.values(d.rateStatus), ...Object.values(d.rateSource), ...rateNotices(rates, d)]);
    const data = new Set(rates.flatMap((r) => [r.code, formatDecimalText(r.cupPerUnit ?? '')]));
    const ages = new Set(rates.flatMap((r) => (r.ageSeconds === null ? [] : [rateTag(r, d).text])));
    for (const text of markup.split(/<[^>]*>/).map((s) => s.trim()).filter(Boolean)) {
      expect(copy.has(text) || data.has(text) || ages.has(text), text).toBe(true);
    }
  });

  it('service unavailable: an explicit status message and every code UNAVAILABLE, no error detail', () => {
    const markup = landing([UNAVAILABLE, { ...UNAVAILABLE, code: 'USD' }], false, true);
    expect(markup).toContain(`<div class="notice notice--warn rates-notice" role="status"><p class="notice__message">${d.rates.serviceUnavailable}</p></div>`);
    expect((markup.match(/data-status="UNAVAILABLE"/g) ?? []).length).toBe(2);
    expect(markup).not.toMatch(/SERVICE_UNAVAILABLE|INTERNAL_ERROR|Error|stack/);
  });

  it('the name and the kind of each currency, and without any value an invitation to calculate with a rate of one\'s own', () => {
    const named: NamedRate = { ...FRESH, name: 'Dólar estadounidense', kind: d.currencyKind.CURRENCY };
    expect(landing([named])).toContain('<strong>USD</strong><span class="rate-card__name"> Dólar estadounidense</span>');
    expect(landing([named])).toContain(`<span class="table__value">${d.currencyKind.CURRENCY}</span>`);
    const empty = landing([UNAVAILABLE]);
    expect(empty).toContain(d.rates.emptyTitle);
    expect(empty).toContain('href="/"');
    expect(empty).not.toContain('<table');
  });

  it('snapshot (reviewed): every status, manual and mock sources, fallback marker and the banner', () => {
    const markup = landing([FRESH, STALE, EXPIRED, UNAVAILABLE, MANUAL, MOCK], true);
    expect(markup.replace(/></g, '>\n<')).toMatchSnapshot();
  });

  it('snapshot (reviewed): service unavailable, no banner', () => {
    expect(landing([UNAVAILABLE], false, true).replace(/></g, '>\n<')).toMatchSnapshot();
  });
});

describe('Rate styles (ARC-UX-1, WCAG 2.1 AA): only tokens, tested text contrast in both themes', () => {
  const ratesCss = readFileSync(join(__dirname, '../../../src/ui/rates/rates.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  /** Text pairs the rate styles use: foreground token on the background it sits on. */
  const TEXT_PAIRS: ReadonlyArray<readonly [string, string]> = [
    ['--color-text', '--color-surface'],
    ['--color-text-muted', '--color-bg'],
    ['--color-text-muted', '--color-surface'],
    ['--color-accent', '--color-surface'],
    ['--color-danger', '--color-surface'],
    ['--color-info-text', '--color-info-bg'],
  ];
  it('uses no literal colors and no fixed width that could force horizontal scrolling', () => {
    expect(ratesCss).not.toMatch(/#[0-9a-f]{3,8}\b|rgba?\(|hsla?\(/i);
    expect(ratesCss).not.toMatch(/(?<![-a-z])(min-)?width:\s*[1-9]/);
    expect(ratesCss).not.toMatch(/overflow-x:\s*hidden|white-space:\s*nowrap/);
  });

  it('every text color and background it uses is in the tested pair list', () => {
    const fgs = new Set(TEXT_PAIRS.map(([fg]) => fg));
    const bgs = new Set(TEXT_PAIRS.map(([, bg]) => bg));
    for (const m of ratesCss.matchAll(/(?<![-a-z])color:\s*var\((--[a-z0-9-]+)\)/g)) expect(fgs, m[1]).toContain(m[1]);
    for (const m of ratesCss.matchAll(/background-color:\s*var\((--[a-z0-9-]+)\)/g)) expect(bgs, m[1]).toContain(m[1]);
  });

  for (const theme of ['light', 'dark'] as const) {
    it(`${theme}: text pairs >= 4.5:1`, () => {
      const tokens = themeTokens(theme);
      const v = (name: string) => tokens.get(name) as string;
      for (const [fg, bg] of TEXT_PAIRS) expect(contrastRatio(v(fg), v(bg)), `${fg} on ${bg}`).toBeGreaterThanOrEqual(4.5);
    });
  }
});
