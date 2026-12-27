/** Author: Roberto Martin — www.getconnection.us */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { MODE, fallbackLabel, freshnessLabel, originLabel, providerLabel, requestedCode, validityLabel } from '../../src/app/admin/rates/logic';
import { manualRateUrl } from '../../src/app/admin/eltoque/logic';
import { RatesAdmin } from '../../src/app/admin/rates/RatesAdmin';
import { es } from '../../src/i18n/es';
import { shownStatus } from '../../src/ui/rates/model';
import { resolveRate, type RateResolutionInput } from '../../src/domain/rates/resolver';

/** F1 to F3: each fact of a rate is said apart, in Spanish. */

const NOW = new Date('2026-12-26T12:00:00.000Z');
const ago = (seconds: number): string => new Date(NOW.getTime() - seconds * 1000).toISOString();
const manual = (mode: 'OVERRIDE' | 'FALLBACK', seconds: number) => ({ id: 'x', code: 'USD' as const, cupPerUnit: '555', mode, reason: 'r', createdBy: 'admin:abc', createdAt: ago(seconds), expiresAt: null, revokedAt: null });
const automatic = (seconds: number) => ({ code: 'USD' as const, cupPerUnit: '500', observedAt: ago(seconds), fetchedAt: ago(seconds), source: 'eltoque', isMock: false });
const DAY = 86_400;
const words = (input: Partial<RateResolutionInput>) => {
  const rate = resolveRate({ code: 'USD', now: NOW, thresholds: { freshMaxAgeSeconds: 21_600, staleMaxAgeSeconds: 172_800 }, override: null, providerQuote: null, lastKnown: null, fallback: null, ...input });
  return [freshnessLabel(rate), validityLabel({ ...rate, eligible: true }), originLabel(rate), fallbackLabel(rate), shownStatus(rate, es)];
};

describe('four separate facts (F1)', () => {
  it.each([
    ['a backup entered a minute ago', { fallback: manual('FALLBACK', 60) }, ['Reciente', 'Vigente', 'Manual', 'Respaldo manual', 'FRESH']],
    ['a permanent backup of 60 days', { fallback: manual('FALLBACK', 60 * DAY) }, ['No reciente', 'Vigente', 'Manual', 'Respaldo manual', 'STALE']],
    ['a permanent override of 60 days', { override: manual('OVERRIDE', 60 * DAY) }, ['No reciente', 'Vigente', 'Manual', 'No', 'STALE']],
    ['a current automatic rate', { providerQuote: automatic(60), lastKnown: automatic(60) }, ['Reciente', 'Vigente', 'elTOQUE', 'No', 'FRESH']],
    ['the last known automatic rate after a failure', { lastKnown: automatic(60) }, ['Reciente', 'Vigente', 'elTOQUE', 'Último dato conocido', 'STALE']],
    ['an expired automatic rate', { lastKnown: automatic(3 * DAY) }, ['No reciente', 'Vencida', 'elTOQUE', 'Último dato conocido', 'EXPIRED']],
    ['nothing', {}, ['—', 'Sin tasa', '—', 'No', 'UNAVAILABLE']],
  ])('%s', (_name, input, expected) => expect(words(input)).toEqual(expected));

  it('the 1.0.2 status of a backup did not change: only the label on the page does', () => {
    expect(resolveRate({ code: 'USD', now: NOW, thresholds: { freshMaxAgeSeconds: 21_600, staleMaxAgeSeconds: 172_800 }, override: null, providerQuote: null, lastKnown: null, fallback: manual('FALLBACK', 60) })).toMatchObject({ status: 'STALE', freshness: 'FRESH', isFallback: true });
  });
});

describe('Spanish labels and preselection (F2, F3)', () => {
  it('names providers, simulated data, modes and an instrument that lost its type', () => {
    expect([null, { id: 'eltoque-v2', kind: 'eltoque' }, { id: 'x', kind: 'mock' }].map(providerLabel)).toEqual(['ninguno (solo tasas manuales)', 'elTOQUE', 'datos de prueba']);
    expect(originLabel({ source: 'eltoque', isMock: true })).toBe('Datos simulados');
    expect(validityLabel({ status: 'UNAVAILABLE', eligible: false })).toContain('No se usa');
    expect(Object.keys(MODE)).toEqual(['OVERRIDE', 'FALLBACK']);
    const text = renderToStaticMarkup(createElement(RatesAdmin)).replace(/<[^>]+>/g, ' ');
    expect(text).not.toMatch(/OVERRIDE|FALLBACK|FRESH|STALE|EXPIRED/);
  });

  it('a link preselects its currency, and only one that can have a manual rate', () => {
    const rates = [{ code: 'MLC', eligible: true }, { code: 'GBP', eligible: false }];
    expect(requestedCode(new URL(manualRateUrl('MLC'), 'http://x').search, rates)).toBe('MLC');
    for (const search of ['', '?code=', '?code=GBP', '?code=mlc', '?code=%3Cscript%3E', '?other=MLC']) expect(requestedCode(search, rates)).toBeNull();
  });
});
