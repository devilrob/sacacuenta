/** Author: Roberto Martin — www.getconnection.us */
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { getDictionary } from '../../src/i18n';
import { TestServer, closedLoopbackPort } from './support/harness';

/**
 * The selling price in other currencies, in real Chromium against the built application: in the calculator and on the page of a product, with recent,
 * old, manual, expired and missing rates. The rates are written to the temporary database; the provider is a closed loopback port.
 */

const d = getDictionary();
const c = d.calculator;
const q = d.equivalents;
const f = d.productForm;
const HOUR = 3600;

test.describe.configure({ mode: 'serial' });

let server: TestServer;
let product = '';

test.beforeAll(async () => {
  server = await TestServer.create();
  const provider = { RATE_PROVIDER: 'eltoque', ELTOQUE_API_TOKEN: 'test-only-not-a-secret-equivalents', ELTOQUE_BASE_URL: `https://127.0.0.1:${await closedLoopbackPort()}` } as const;
  await server.start({}, provider);
  await server.stop();
  server.seedEltoqueSnapshots([
    { code: 'USD', cupPerUnit: '500.00', ageSeconds: 7 * HOUR },
    { code: 'EUR', cupPerUnit: '600.00', ageSeconds: 7 * HOUR },
    { code: 'CAD', cupPerUnit: '350.00', ageSeconds: 72 * HOUR },
    { code: 'ZELLE', cupPerUnit: '480.00', ageSeconds: 7 * HOUR },
  ]);
  const db = new DatabaseSync(join(server.dataDir, 'sacacuenta.sqlite'), { timeout: 5000 });
  db.prepare("INSERT INTO manual_rates (id, code, cup_per_unit, mode, reason, created_by, created_at, expires_at) VALUES (?, 'MLC', '400', 'OVERRIDE', 'e2e', 'admin:operator', ?, NULL)").run(randomUUID(), new Date(Date.now() - 3 * HOUR * 1000).toISOString());
  db.close();
  await server.start({}, provider);
});
test.afterAll(async () => {
  await server?.dispose();
});

const row = (page: Page, code: string) => page.locator(`.equivalent[data-code="${code}"]`);
const open = async (page: Page, path: string) => {
  await page.goto(server.baseURL + path);
  await page.waitForLoadState('networkidle');
};
/** What every page must show for a price of 8125 CUP. */
async function expectPrices(page: Page): Promise<void> {
  for (const [code, price] of [['USD', '16,25'], ['EUR', '13,54'], ['MLC', '20,31'], ['ZELLE', '16,93']] as const) await expect(row(page, code)).toContainText(`${price} ${code}`);
  await expect(page.locator('.equivalent')).toHaveCount(4);
  await expect(row(page, 'EUR').locator('.tag')).toHaveText(`${d.rateStatus.STALE}, hace 7 h`);
  await expect(row(page, 'MLC')).toContainText(d.rateSource.manual);
  await expect(row(page, 'MLC').locator('.tag')).toHaveText('Puesta hace 3 h');
  await expect(page.locator('.equivalents')).toContainText(q.missing.replace('{0}', 'MXN, CLA'));
  await expect(page.locator('.equivalents')).toContainText(q.expired.replace('{0}', 'CAD'));
}
const COPIED = ['Precio: 8.125 CUP', '16,25 USD (Desactualizada, hace 7 h)', '13,54 EUR (Desactualizada, hace 7 h)', '20,31 MLC (Tasa manual. Puesta hace 3 h)', '16,93 ZELLE (Desactualizada, hace 7 h)', 'Fuente: elTOQUE · Tasas referenciales'].join('\n');

test('the calculator: folded under the price, it follows both methods and the rounding, and stays open while typing', async ({ page }) => {
  await open(page, '/');
  await expect(page.locator('.equivalents')).toHaveCount(0);
  await page.getByLabel(c.amountLabel).fill('12,50');
  await expect(row(page, 'USD')).toHaveCount(0);
  await page.getByText(q.title).focus();
  await page.keyboard.press('Enter');
  await expectPrices(page);
  const [price, section] = [await page.locator('.calc-figures__total').boundingBox(), await page.locator('.equivalents').boundingBox()];
  expect(section!.y).toBeGreaterThanOrEqual(price!.y + price!.height - 1);
  await page.getByLabel(d.calculatorMarginMode.MARGIN_ON_PRICE).check();
  await expect(row(page, 'USD')).toContainText('17,86 USD'); // 8929 / 500
  await page.getByText(c.moreLabel).click();
  await page.getByLabel(c.roundingStepLabel).selectOption('100');
  await expect(row(page, 'USD')).toContainText('17,80 USD'); // 8900 / 500
  await page.getByLabel(c.amountLabel).fill('');
  await expect(page.locator('.equivalents')).toHaveCount(0);
  await page.getByLabel(c.amountLabel).fill('10');
  await expect(row(page, 'USD')).toBeVisible();
});

test('the reader\'s own rate gives its equivalent only in that calculation, and is told as theirs', async ({ page }) => {
  await open(page, '/');
  await page.getByLabel(c.amountLabel).fill('10');
  await page.getByLabel(c.currencyLabel).selectOption('MXN');
  await page.getByLabel(c.ownRateLabel.replace('{0}', 'MXN')).fill('25');
  await page.getByText(q.title).click();
  await expect(row(page, 'MXN')).toContainText('13 MXN'); // 325 / 25
  await expect(row(page, 'MXN')).toContainText(d.rateSource.user);
  await page.getByLabel(c.currencyLabel).selectOption('CUP');
  await expect(row(page, 'USD')).toBeVisible();
  await expect(row(page, 'MXN')).toHaveCount(0);
});

test('a personal rate stays in its calculation and its product: public rates, other visits and other products do not see it', async ({ browser }) => {
  const context = await browser.newContext({ permissions: ['clipboard-read', 'clipboard-write'] });
  const page = await context.newPage();
  const site = async () => ((await (await page.request.get(`${server.baseURL}/api/rates`)).json()) as { data: { rates: { code: string; cupPerUnit: string | null; source: string | null }[] } }).data.rates.map(({ code, cupPerUnit, source }) => ({ code, cupPerUnit, source }));
  const before = await site();
  await open(page, '/');
  await page.getByLabel(c.amountLabel).fill('10');
  await page.getByLabel(c.currencyLabel).selectOption('MXN');
  await page.getByLabel(c.ownRateLabel.replace('{0}', 'MXN')).fill('25');
  await page.getByText(q.title).click();
  await page.getByRole('button', { name: q.copy }).click();
  await expect(page.locator('.equivalents__status')).toHaveText(q.copied);
  const copied = (await page.evaluate(() => navigator.clipboard.readText())).split('\n');
  expect(copied).toContain('13 MXN (Tasa personal)');
  expect(copied).toContain('0,813 MLC (Tasa manual. Puesta hace 3 h)');
  await page.getByRole('button', { name: c.save }).click();
  await page.getByLabel(f.nameLabel).fill('Con tasa personal');
  await page.getByLabel(f.quantityOnHandLabel).fill('1');
  await page.getByLabel(f.quantityPurchasedLabel).fill('1');
  await page.getByRole('button', { name: f.submitCreate }).click();
  await page.waitForURL(/\/products\/[0-9a-f-]{36}$/);
  await expect(page.locator('section.product-block--historical')).toContainText('25 CUP · Tasa personal');
  await expect(page.locator('section.product-block--current')).not.toContainText(d.rateSource.user);
  // It is the rate of the purchase: today's price still needs a rate of the site.
  await expect(page.locator('section.product-block--current')).toContainText(d.products.statusUnavailable.replace('{0}', 'MXN'));
  await expect(page.locator('.equivalents')).toHaveCount(0);
  const other = await page.request.post(`${server.baseURL}/api/products`, {
    headers: { origin: server.baseURL },
    data: { name: 'Otro', quantityOnHand: 1, marginPercent: '30', acquisition: { purchaseAmount: '12.50', purchaseCurrency: 'USD', amountBasis: 'PER_UNIT', quantityPurchased: 1, purchasedAt: '2026-01-15', rateSnapshot: { cupPerUnit: '1' } }, additionalCosts: [] },
  });
  await open(page, `/products/${((await other.json()) as { data: { id: string } }).data.id}`);
  await expect(page.locator('.product-summary')).toContainText('8.125 CUP'); // the site's rate, not the personal one of the purchase
  await page.getByText(q.title).click();
  await expect(row(page, 'MXN')).toHaveCount(0);
  expect(await site()).toEqual(before);
  await open(page, '/');
  await page.getByLabel(c.currencyLabel).selectOption('MXN');
  await expect(page.getByLabel(c.ownRateLabel.replace('{0}', 'MXN'))).toHaveValue('');
  await context.close();
});

test('a rate of the site saved from the calculator keeps its verified source and date, and is not told as personal', async ({ page }) => {
  await page.clock.install({ time: Date.now() - 7 * HOUR * 1000 }); // a purchase of the day of the rate, at any hour
  await open(page, '/');
  await page.getByLabel(c.amountLabel).fill('12,50');
  await page.getByRole('button', { name: c.save }).click();
  await expect(page.getByLabel(f.snapshotLabel)).toHaveValue(/^500/);
  await page.getByLabel(f.nameLabel).fill('Con tasa del sitio');
  await page.getByLabel(f.quantityOnHandLabel).fill('1');
  await page.getByLabel(f.quantityPurchasedLabel).fill('1');
  await page.getByRole('button', { name: f.submitCreate }).click();
  await page.waitForURL(/\/products\/[0-9a-f-]{36}$/);
  const purchase = page.locator('section.product-block--historical');
  await expect(purchase).toContainText(/500 CUP · \d\d\/\d\d\/\d{4}, \d\d:\d\d \(hora de La Habana\) Fuente: elTOQUE · Tasas referenciales/);
  await expect(purchase).not.toContainText(/Tasa personal|Tasa manual|Tasa registrada/);
});

test('copies the prices with what must be known of each rate, and says so; a new price can be copied again', async ({ browser }) => {
  const context = await browser.newContext({ permissions: ['clipboard-read', 'clipboard-write'] });
  const page = await context.newPage();
  await open(page, '/');
  await page.getByLabel(c.amountLabel).fill('12,50');
  await page.getByText(q.title).click();
  await page.getByRole('button', { name: q.copy }).click();
  await expect(page.locator('.equivalents__status')).toHaveText(q.copied);
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(COPIED);
  await page.getByLabel(c.amountLabel).fill('13');
  await expect(page.locator('.equivalents__status')).toHaveText('');
  await context.close();
});

test('where the browser does not allow copying, the text is there to copy by hand', async ({ page }) => {
  await page.addInitScript(() => Object.defineProperty(navigator, 'clipboard', { value: undefined }));
  await open(page, '/');
  await page.getByLabel(c.amountLabel).fill('12,50');
  await page.getByText(q.title).click();
  await page.getByRole('button', { name: q.copy }).click();
  await expect(page.locator('.equivalents__status')).toHaveText(q.copyFailed);
  await expect(page.getByRole('textbox', { name: q.listLabel })).toHaveValue(COPIED);
});

test('the page of a product shows the same prices for its stored price', async ({ page }) => {
  await open(page, '/products/new');
  await page.getByLabel(f.nameLabel).fill('Café');
  await page.getByLabel(f.quantityOnHandLabel).fill('4');
  await page.getByLabel(f.purchaseAmountLabel).fill('12,50');
  await page.getByLabel(f.purchaseCurrencyLabel).selectOption('USD');
  await page.getByLabel(f.basisPerUnit).check();
  await page.getByLabel(f.quantityPurchasedLabel).fill('4');
  await page.getByLabel(f.purchasedAtLabel).fill('2026-01-15');
  await page.getByLabel(f.marginPercentLabel).fill('30');
  await page.getByRole('button', { name: f.submitCreate }).click();
  await page.waitForURL(/\/products\/[0-9a-f-]{36}$/);
  product = new URL(page.url()).pathname;
  await expect(page.locator('.product-summary')).toContainText('8.125 CUP');
  await expect(row(page, 'USD')).toHaveCount(0);
  await page.getByText(q.title).click();
  await expectPrices(page);
  for (const colorScheme of ['light', 'dark'] as const) for (const width of [320, 390, 1280]) {
    await page.emulateMedia({ colorScheme });
    await page.setViewportSize({ width, height: 800 });
    const { violations } = await new AxeBuilder({ page }).analyze();
    expect(violations.filter(({ impact }) => impact === 'serious' || impact === 'critical').map(({ id }) => id), `${width} ${colorScheme}`).toEqual([]);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), `${width}`).toBeLessThanOrEqual(0);
  }
});

test('a product whose own rate has expired has no price, so there are no equivalents; the calculator fits every width', async ({ page }) => {
  const created = await page.request.post(`${server.baseURL}/api/products`, {
    headers: { origin: server.baseURL },
    data: { name: 'Té', quantityOnHand: 2, marginPercent: '30', acquisition: { purchaseAmount: '10', purchaseCurrency: 'CAD', amountBasis: 'PER_UNIT', quantityPurchased: 2, purchasedAt: '2026-01-15', rateSnapshot: null }, additionalCosts: [] },
  });
  expect(created.status()).toBe(201);
  await open(page, `/products/${((await created.json()) as { data: { id: string } }).data.id}`);
  await expect(page.locator('section.product-block--current')).toContainText(d.products.statusExpired.replace('{0}', 'CAD'));
  await expect(page.locator('.equivalents')).toHaveCount(0);
  expect(product).not.toBe('');
  for (const colorScheme of ['light', 'dark'] as const) for (const width of [320, 390, 1024]) {
    await page.emulateMedia({ colorScheme });
    await page.setViewportSize({ width, height: 800 });
    await open(page, '/');
    await page.getByLabel(c.amountLabel).fill('999999');
    await page.getByText(q.title).click();
    const { violations } = await new AxeBuilder({ page }).analyze();
    expect(violations.filter(({ impact }) => impact === 'serious' || impact === 'critical').map(({ id }) => id), `${width} ${colorScheme}`).toEqual([]);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), `${width}`).toBeLessThanOrEqual(0);
  }
});
