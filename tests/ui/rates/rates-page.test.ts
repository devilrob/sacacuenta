/** Author: Roberto Martin — www.getconnection.us */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import RatesPage from '../../../src/app/rates/page';
import { CURRENCIES } from '../../../src/domain/rates/currencies';
import { getDictionary } from '../../../src/i18n';
import { formatDecimalText } from '../../../src/i18n/number';
import { count, installMigratedTemplate, newMigratedDataDir, tempDir } from '../../identity/support';

/**
 * `/rates`, which was `/` before 1.1.0 (Evidence: "visiting / with unavailable rates renders without error; visiting creates at most the session
 * per ARC-ID-7 rules"). The real page reads the real rates layer through DATA_DIR / RATE_PROVIDER (ARC-RATE-10), exactly
 * as `GET /api/rates` does. ARC-ID-7: `/rates` is public and never creates a user.
 */

installMigratedTemplate();
const d = getDictionary();
const CODES = CURRENCIES.filter((c) => c.quotable).map((c) => c.code);
const fixture = JSON.parse(readFileSync(join(__dirname, '../../../fixtures/rates/mock-rates.dev.json'), 'utf8')) as { rates: Record<string, string> };
const render = async () => renderToStaticMarkup(await RatesPage());
const codes = (markup: string) => [...markup.matchAll(/class="rate-card" data-code="([^"]+)"/g)].map((m) => m[1]);
const statuses = (markup: string) => [...markup.matchAll(/data-status="([A-Z]+)"/g)].map((m) => m[1]);

let stderr: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
});
afterEach(() => {
  stderr.mockRestore();
  vi.unstubAllEnvs();
});

describe('/rates with the mock provider (ARC-RATE-5, ARC-UX-2)', () => {
  it('lists every registered code in registry order with its value, FRESH label and the mock-data banner', async () => {
    vi.stubEnv('DATA_DIR', newMigratedDataDir());
    vi.stubEnv('RATE_PROVIDER', 'mock');
    const markup = await render();
    expect(CODES).toEqual(['USD', 'EUR', 'MLC', 'CAD', 'MXN', 'ZELLE', 'CLA']);
    expect(codes(markup)).toEqual(CODES);
    expect(statuses(markup)).toEqual(CODES.map(() => 'FRESH'));
    for (const code of CODES) expect(markup).toContain(`<data value="${fixture.rates[code]}">${formatDecimalText(fixture.rates[code]!)}</data> CUP`);
    expect(markup).toContain(`<p class="notice__message">${d.rates.mockBanner}</p>`);
    expect((markup.match(new RegExp(d.rateSource.mock, 'g')) ?? []).length).toBe(CODES.length);
    expect(markup).not.toContain(d.rates.serviceUnavailable);
  });

  it('ARC-ID-7: repeated visits create no user and no session', async () => {
    const dataDir = newMigratedDataDir();
    vi.stubEnv('DATA_DIR', dataDir);
    vi.stubEnv('RATE_PROVIDER', 'mock');
    for (let i = 0; i < 3; i += 1) await render();
    const dbPath = join(dataDir, 'sacacuenta.sqlite');
    expect(count(dbPath, 'users')).toBe(0);
    expect(count(dbPath, 'sessions')).toBe(0);
  });
});

describe('/rates with unavailable rates renders without error', () => {
  it('manual provider without entries: every code UNAVAILABLE, no value, no banner, no failure message', async () => {
    const dataDir = newMigratedDataDir();
    vi.stubEnv('DATA_DIR', dataDir);
    vi.stubEnv('RATE_PROVIDER', 'manual');
    const markup = await render();
    expect(codes(markup)).toEqual(CODES);
    expect(statuses(markup)).toEqual(CODES.map(() => 'UNAVAILABLE'));
    expect(markup).not.toMatch(/<data/);
    expect(markup).not.toContain('rates-banner');
    expect(markup).not.toContain(d.rates.serviceUnavailable);
    expect(count(join(dataDir, 'sacacuenta.sqlite'), 'users')).toBe(0);
  });

  it('unusable rate store (503): every code UNAVAILABLE with an explicit message; no path, code or driver detail leaks', async () => {
    const missing = join(tempDir('sacacuenta-home-'), 'does-not-exist');
    vi.stubEnv('DATA_DIR', missing);
    vi.stubEnv('RATE_PROVIDER', 'manual');
    const markup = await render();
    expect(markup).toContain(`<p class="notice__message">${d.rates.serviceUnavailable}</p>`);
    expect(codes(markup)).toEqual(CODES);
    expect(statuses(markup)).toEqual(CODES.map(() => 'UNAVAILABLE'));
    expect(markup).not.toContain(missing);
    expect(markup).not.toMatch(/SERVICE_UNAVAILABLE|INTERNAL_ERROR|sqlite|req_[0-9a-f]/i);
  });

  it('unmigrated database (503): same explicit unavailable state', async () => {
    vi.stubEnv('DATA_DIR', tempDir('sacacuenta-home-unmigrated-'));
    vi.stubEnv('RATE_PROVIDER', 'manual');
    const markup = await render();
    expect(markup).toContain(d.rates.serviceUnavailable);
    expect(statuses(markup)).toEqual(CODES.map(() => 'UNAVAILABLE'));
  });
});

describe('Page boundary (ARC-ID-7, ARC-UX-3, ARC-LAYER-2)', () => {
  it('reads rates only through the public rates layer; no cookie, header, session, identity or config access', () => {
    const source = readFileSync(join(__dirname, '../../../src/app/rates/page.tsx'), 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/^\s*\/\/.*$/gm, '');
    const specifiers = [...source.matchAll(/from\s+'([^']+)'/g)].map((m) => m[1]).sort();
    // The one read of the rates that the pages share.
    const shared = readFileSync(join(__dirname, '../../../src/app/public-rates.ts'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
    expect([...shared.matchAll(/from\s+'([^']+)'/g)].map((m) => m[1])).toEqual(['../server/rates/http', '../i18n/havana-date', '../ui/rates/model']);
    expect(shared).not.toMatch(/next\/headers|\bcookies\s*\(|session|server\/config|process\.env|use client/i);
    expect(specifiers).toEqual(['../../domain/calc', '../../i18n', '../../server/ads/service', '../../server/rates/currencies', '../../ui/ads', '../../ui/rates', '../AdImpression', '../public-rates', 'next']); // the one ad slot and its impression trigger
    expect(source).not.toMatch(/next\/headers|\bcookies\s*\(|session|identity|server\/config|process\.env|use client/i);
    expect(source).toMatch(/export const dynamic = 'force-dynamic';/);
  });
});
