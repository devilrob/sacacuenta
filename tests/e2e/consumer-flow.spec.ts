/** Author: Roberto Martin — www.getconnection.us */
import { expect, test, type BrowserContext, type Page, type Response } from '@playwright/test';
import { getDictionary } from '../../src/i18n';
import { TestServer, evidence } from './support/harness';

/**
 * End-to-end consumer flow, in real Chromium against the built application with the mock provider (project
 * test-harness ruling). The plan's order: `/` (a public route: no session cookie, no user, ARC-ID-7) → the first
 * identity-requiring request `GET /api/session` (ARC-ID-7 UI bootstrap) → the session cookie (ARC-ID-10) → add a
 * product through the UI (same cookie) → reload → it persists → change the mock rate → the suggested price changes
 * while the historical block does not (ARC-COST-1) → the stale scenario (the existing per-rate "Desactualizada" state,
 * project ruling; ARC-RATE-4/5, ARC-UX-2) → delete.
 */

const d = getDictionary();
const f = d.productForm;
const p = d.products;
const SESSION_COOKIE = /^(__Host-sc_session|sc_session)=/;

test.describe.configure({ mode: 'serial' });

let server: TestServer;
/** One browser context (one cookie jar) for the whole journey, as a single consumer would have. */
let context: BrowserContext;
let page: Page;
let productPath = '';
let historicalBefore = '';
let priceBefore = '';

test.beforeAll(async ({ browser }) => {
  server = await TestServer.create();
  expect(server.validateConfig(), 'the harness environment passes the real configuration gate (as NODE_ENV=test)').toBe(0);
  await server.start();
  context = await browser.newContext();
  page = await context.newPage();
});

test.afterAll(async () => {
  await context?.close();
  await server?.dispose();
});

/** The session `Set-Cookie` headers of one response. */
type Headed = { headersArray(): { name: string; value: string }[] | Promise<{ name: string; value: string }[]> };
const sessionSetCookies = async (response: Headed): Promise<string[]> =>
  (await response.headersArray()).filter((h) => h.name.toLowerCase() === 'set-cookie' && SESSION_COOKIE.test(h.value)).map((h) => h.value);

/** Collects every session `Set-Cookie` the page receives while `action` runs. */
async function sessionCookiesDuring(page: Page, action: () => Promise<unknown>): Promise<string[]> {
  const seen: string[] = [];
  const listener = async (response: Response) => seen.push(...(await sessionSetCookies(response)));
  page.on('response', listener);
  await action();
  await page.waitForLoadState('networkidle');
  page.off('response', listener);
  return seen;
}

test('session A and B (ARC-ID-7/10): public / sets no cookie and creates no user; GET /api/session sets exactly one cookie', async () => {
  // (A) First visit to `/`: no session cookie on the document or any request it triggers; no user row.
  let first: Response | null = null;
  const duringHome = await sessionCookiesDuring(page, async () => {
    first = await page.goto(`${server.baseURL}/`);
  });
  expect(first).not.toBeNull();
  expect((first as unknown as Response).status()).toBe(200);
  expect(await sessionSetCookies(first as unknown as Response)).toEqual([]);
  expect(duringHome).toEqual([]);
  expect(await context.cookies()).toEqual([]);
  expect(server.users()).toBe(0);
  evidence('sessionA', { status: 200, sessionSetCookie: duringHome.length, users: server.users() });

  // (B) The first identity-requiring request.
  const response = await page.request.get(`${server.baseURL}/api/session`);
  expect(response.status()).toBe(200);
  const cookies = await sessionSetCookies(response);
  expect(cookies).toHaveLength(1);
  const header = cookies[0] as string;
  const [pair, ...attributes] = header.split(';').map((part) => part.trim());
  const [name, value] = (pair as string).split('=') as [string, string];
  expect(name).toBe('sc_session'); // plain HTTP to 127.0.0.1: not Secure, so not the __Host- name (ARC-ID-10)
  expect(value).toMatch(/^[A-Za-z0-9_-]{43}$/);
  const lower = attributes.map((attribute) => attribute.toLowerCase());
  expect(lower).toContain('httponly');
  expect(lower).toContain('samesite=lax');
  expect(lower).toContain('path=/');
  expect(lower).toContain('max-age=15552000');
  expect(lower.some((attribute) => attribute.startsWith('domain'))).toBe(false);
  const jar = await context.cookies();
  expect(jar).toHaveLength(1);
  expect(jar[0]).toMatchObject({ name: 'sc_session', value, httpOnly: true, sameSite: 'Lax', path: '/' });
  expect(server.users()).toBe(1);
  evidence('sessionB', { setCookieCount: cookies.length, name, valueLength: value.length, attributes: lower.map((a) => a.replace(/^expires=.*/, 'expires=…')), users: server.users() });

  // The next requests reuse the same cookie value without a new Set-Cookie.
  const again = await page.request.get(`${server.baseURL}/api/session`);
  expect(await sessionSetCookies(again)).toEqual([]);
  const duringProducts = await sessionCookiesDuring(page, () => page.goto(`${server.baseURL}/products`));
  expect(duringProducts).toEqual([]);
  expect((await context.cookies())[0]?.value).toBe(value);
  expect(server.users()).toBe(1);
  evidence('sessionReuse', { secondSessionSetCookie: 0, productsSetCookie: duringProducts.length, users: server.users() });
});

test('add a product through the UI (existing POST /api/products), reload, it persists', async () => {
  await page.goto(`${server.baseURL}/products`);
  await expect(page.getByText(p.empty)).toBeVisible();
  await page.getByRole('link', { name: f.addLink }).click();
  await expect(page).toHaveURL(`${server.baseURL}/products/new`);
  await expect(page.getByRole('heading', { level: 1, name: f.createTitle })).toBeVisible();
  // ARC-COST-7 / no amount basis preselected in the real browser.
  await expect(page.getByLabel(f.basisPerUnit)).not.toBeChecked();
  await expect(page.getByLabel(f.basisPerLot)).not.toBeChecked();

  await page.getByLabel(f.nameLabel).fill('Arroz e2e');
  await page.getByLabel(f.quantityOnHandLabel).fill('5');
  await page.getByLabel(f.purchaseAmountLabel).fill('100');
  await page.getByLabel(f.purchaseCurrencyLabel).selectOption('USD');
  await page.getByLabel(f.basisPerLot).check();
  await page.getByLabel(f.quantityPurchasedLabel).fill('2');
  await page.getByLabel(f.purchasedAtLabel).fill('2026-01-15');
  await page.getByLabel(f.snapshotLabel).fill('700,00');
  await page.getByLabel(f.marginPercentLabel).fill('30');
  const created = page.waitForResponse((r) => r.url().endsWith('/api/products') && r.request().method() === 'POST');
  await page.getByRole('button', { name: f.submitCreate }).click();
  expect((await created).status()).toBe(201);
  await page.waitForURL(/\/products\/[0-9a-f-]{36}$/);
  productPath = new URL(page.url()).pathname;
  await expect(page.getByRole('heading', { level: 1, name: 'Arroz e2e' })).toBeVisible();

  await page.reload();
  await expect(page.getByRole('heading', { level: 1, name: 'Arroz e2e' })).toBeVisible();
  await page.goto(`${server.baseURL}/products`);
  await expect(page.getByRole('link', { name: 'Arroz e2e' })).toBeVisible();
  await page.reload();
  await expect(page.getByRole('link', { name: 'Arroz e2e' })).toBeVisible();
  evidence('persisted', { productPath, listedAfterReload: true });
});

test('change the mock rate (temporary fixture + restart): the suggested price changes, the historical block does not', async () => {
  await page.goto(`${server.baseURL}${productPath}`);
  const historical = page.locator('section.product-block--historical');
  const current = page.locator('section.product-block--current');
  await expect(historical).toBeVisible();
  historicalBefore = await historical.innerText();
  priceBefore = (await current.locator('.product-facts data').first().getAttribute('value')) as string;
  const usdBefore = await current.locator('.product-rate', { hasText: 'USD' }).innerText();
  expect(usdBefore).toContain(server.mockRate('USD'));
  // The mock state stays visible: chip on the product, source note on the rate, banner on the landing page.
  await expect(page.locator('.product-chip--mock').first()).toHaveText(p.mock);
  await expect(current.locator('.product-rate', { hasText: 'USD' })).toContainText(d.rateSource.mock);

  const oldRate = server.mockRate('USD');
  server.setMockRate('USD', '800.00');
  await server.restart();

  await page.reload();
  await expect(historical).toBeVisible();
  const priceAfter = (await current.locator('.product-facts data').first().getAttribute('value')) as string;
  const usdAfter = await current.locator('.product-rate', { hasText: 'USD' }).innerText();
  expect(usdAfter).toContain('800.00');
  expect(priceAfter).not.toBe(priceBefore);
  expect(await historical.innerText()).toBe(historicalBefore);
  // The API agrees with what is shown (the UI computes nothing, ARC-CALC-6).
  const api = await (await page.request.get(`${server.baseURL}/api${productPath}`)).json();
  expect(api.data.valuation.current.suggestedPrice.price).toBe(priceAfter);
  expect(api.data.valuation.historical.rateSnapshot).toMatchObject({ cupPerUnit: '700.00', source: 'user' });
  await page.goto(`${server.baseURL}/`);
  await expect(page.locator('.rates-banner')).toContainText(d.rates.mockBanner);
  evidence('rateChange', { usdBefore: oldRate, usdAfter: '800.00', priceBefore, priceAfter, historicalUnchanged: true, historicalSnapshot: api.data.valuation.historical.rateSnapshot, mockBanner: true });
});

test('stale scenario: the existing "Desactualizada" state appears only once the rate is older than the fresh window', async () => {
  test.setTimeout(180_000);
  // RATES_FRESH_MAX_AGE_SECONDS=60 is the registry minimum; a long refresh interval keeps the fetched snapshot.
  const rates = { RATES_FRESH_MAX_AGE_SECONDS: '60', RATES_STALE_MAX_AGE_SECONDS: '172800', RATES_REFRESH_MIN_INTERVAL_SECONDS: '3600' };
  expect(server.validateConfig(rates)).toBe(0);
  await server.restart(rates);
  const started = Date.now();
  // Both readers of the rates (the landing page and the product API) fetch once now; after that nothing refetches
  // for an hour, so the fetched rates simply age past the 60 s fresh window.
  await page.goto(`${server.baseURL}/`);
  await expect(page.locator('.rate-card', { hasText: 'USD' }).locator('.rate-badge--fresh')).toHaveText(d.rateStatus.FRESH);
  await page.goto(`${server.baseURL}${productPath}`);
  const chip = page.locator('.product-detail .product-chips').first();
  await expect(chip).toContainText(d.rateStatus.FRESH);
  await expect(chip).not.toContainText(d.rateStatus.STALE);

  await expect(async () => {
    await page.reload();
    await expect(chip).toContainText(d.rateStatus.STALE, { timeout: 2_000 });
  }).toPass({ timeout: 120_000, intervals: [5_000] });
  const elapsedSeconds = Math.round((Date.now() - started) / 1000);
  expect(elapsedSeconds).toBeGreaterThanOrEqual(60);
  const usdRow = page.locator('section.product-block--current .product-rate', { hasText: 'USD' });
  await expect(usdRow.locator('.product-chip--stale')).toHaveText(d.rateStatus.STALE);
  await expect(chip.locator('.product-chip--stale')).toHaveText(d.rateStatus.STALE);
  // Stale is never styled or labelled as fresh; the historical block is still the recorded one.
  await expect(page.locator('.product-chip--fresh')).toHaveCount(0);
  expect(await page.locator('section.product-block--historical').innerText()).toBe(historicalBefore);

  await page.goto(`${server.baseURL}/`);
  const usdCard = page.locator('.rate-card', { hasText: 'USD' });
  await expect(usdCard.locator('.rate-badge--stale')).toHaveText(d.rateStatus.STALE);
  await expect(usdCard).toContainText(d.rateStatusHelp.STALE);
  evidence('stale', { elapsedSeconds, detailChip: d.rateStatus.STALE, usdRow: d.rateStatus.STALE, landingBadge: d.rateStatus.STALE, landingHelp: d.rateStatusHelp.STALE });
});

test('delete with explicit confirmation (existing DELETE /api/products/{id}); the list no longer shows it', async () => {
  await page.goto(`${server.baseURL}${productPath}`);
  await page.getByRole('link', { name: f.deleteLink }).click();
  await expect(page).toHaveURL(`${server.baseURL}${productPath}/edit/delete`);
  await expect(page.getByText(f.deleteQuestion.replace('{0}', 'Arroz e2e'))).toBeVisible();
  const deleted = page.waitForResponse((r) => r.url().endsWith(`/api${productPath}`) && r.request().method() === 'DELETE');
  await page.getByRole('button', { name: f.deleteConfirm }).click();
  expect((await deleted).status()).toBe(200);
  await page.waitForURL(`${server.baseURL}/products`);
  await expect(page.getByText(p.empty)).toBeVisible();
  await page.reload();
  await expect(page.getByText(p.empty)).toBeVisible();
  expect(server.users()).toBe(1);
  evidence('deleted', { listEmptyAfterReload: true, users: server.users() });
});
