/** Author: Roberto Martin — www.getconnection.us */
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { getDictionary } from '../../src/i18n';
import { TestServer, closedLoopbackPort } from './support/harness';

/**
 * The product list in real Chromium against the built application: search, filters, pages, totals and the currency of the prices, with recent, old,
 * manual, expired, missing and hidden rates. The rates are written to the temporary database; the provider is a closed loopback port.
 */

const d = getDictionary();
const p = d.products;
const HOUR = 3600;

test.describe.configure({ mode: 'serial' });

let server: TestServer;

test.beforeAll(async () => {
  server = await TestServer.create();
  const provider = { RATE_PROVIDER: 'eltoque', ELTOQUE_API_TOKEN: 'test-only-not-a-secret-list', ELTOQUE_BASE_URL: `https://127.0.0.1:${await closedLoopbackPort()}` } as const;
  await server.start({}, provider);
  await server.stop();
  server.seedEltoqueSnapshots([
    { code: 'USD', cupPerUnit: '500.00', ageSeconds: 60 },
    { code: 'EUR', cupPerUnit: '600.00', ageSeconds: 7 * HOUR },
    { code: 'CAD', cupPerUnit: '350.00', ageSeconds: 72 * HOUR },
    { code: 'ZELLE', cupPerUnit: '480.00', ageSeconds: 60 },
  ]);
  const db = new DatabaseSync(join(server.dataDir, 'sacacuenta.sqlite'), { timeout: 5000 });
  db.prepare("INSERT INTO manual_rates (id, code, cup_per_unit, mode, reason, created_by, created_at, expires_at) VALUES (?, 'MLC', '400', 'OVERRIDE', 'e2e', 'admin:operator', ?, NULL)").run(randomUUID(), new Date(Date.now() - 3 * HOUR * 1000).toISOString());
  // The administrator hid Zelle: it has a rate, and the public site does not offer it.
  const columns = (db.prepare('PRAGMA table_info(provider_instruments)').all() as { name: string; notnull: number; dflt_value: string | null }[]).filter(({ notnull, dflt_value }) => notnull === 1 && dflt_value === null).map(({ name }) => name);
  const all = [...new Set([...columns, 'cup_per_unit', 'owner_visible', 'is_mock', 'sync_id'])];
  const sync = randomUUID();
  const insert = db.prepare(`INSERT INTO provider_instruments (${all.join(', ')}) VALUES (${all.map(() => '?').join(', ')})`);
  for (const [code, value, ageSeconds, visible] of [['USD', '500.00', 60, 1], ['EUR', '600.00', 7 * HOUR, 1], ['CAD', '350.00', 72 * HOUR, 1], ['ZELLE', '480.00', 60, 0]] as const) {
    const at = new Date(Date.now() - ageSeconds * 1000).toISOString();
    const values: Record<string, string | number> = { provider: 'eltoque', code, name: code, kind: code === 'ZELLE' ? 'PAYMENT_METHOD' : 'CURRENCY', published: 1, visible, owner_visible: visible, is_mock: 0, sync_id: sync, cup_per_unit: value };
    insert.run(...all.map((name) => values[name] ?? at));
  }
  db.close();
  await server.start({}, provider);
});
test.afterAll(async () => {
  await server?.dispose();
});

type New = { name: string; quantity?: number; currency?: string; amount?: string; rate?: string };
async function add(page: Page, { name, quantity = 1, currency = 'CUP', amount = '1000', rate }: New): Promise<void> {
  const response = await page.request.post(`${server.baseURL}/api/products`, {
    headers: { origin: server.baseURL },
    data: { name, quantityOnHand: quantity, marginPercent: '30', additionalCosts: [], acquisition: { purchaseAmount: amount, purchaseCurrency: currency, amountBasis: 'PER_UNIT', quantityPurchased: 1, purchasedAt: '2026-01-15', ...(rate === undefined ? {} : { rateSnapshot: { cupPerUnit: rate } }) } },
  });
  expect(response.status(), await response.text()).toBe(201);
}
const list = async (page: Page) => {
  await page.goto(`${server.baseURL}/products`);
  await expect(page.locator('.product-card').first()).toBeVisible();
};
const rows = (page: Page) => page.locator('.product-card');
const fact = (page: Page, label: string) => page.locator('.product-summary__item', { hasText: label });
const search = (page: Page) => page.getByLabel(p.searchLabel);
const viewIn = (page: Page) => page.getByLabel(p.viewInLabel);

const MIXED: New[] = [
  { name: 'Café', quantity: 10, currency: 'USD', amount: '2', rate: '400' }, // cost 1000, price 1300, and it was 800
  { name: 'Jabón', quantity: 4 }, // cost 1000, price 1300
  { name: 'Té', quantity: 0 },
  { name: 'Tequila', quantity: 3, currency: 'MXN', amount: '10', rate: '25' }, // no rate today
];

test('search, filters and totals follow each other, and say what they leave out', async ({ page }) => {
  for (const product of MIXED) await add(page, product);
  await list(page);
  await expect(rows(page)).toHaveCount(4);
  await expect(fact(page, p.countLabel)).toContainText('17 unidades');
  await expect(fact(page, p.stockCostLabel)).toContainText('14.000 CUP');
  await expect(fact(page, p.stockSaleLabel)).toContainText('18.200 CUP');
  await expect(fact(page, p.stockSaleLabel)).toContainText('Ganancia estimada: 4.200 CUP');
  await expect(page.locator('.products-incomplete')).toHaveText('Totales incompletos: falta 1 producto que hoy no tiene precio. Sin tasa vigente de MXN.');
  await expect(rows(page).filter({ hasText: 'Tequila' })).toContainText(p.rateMissing.replace('{0}', 'MXN'));

  // Typing keeps the field and its focus while the list changes under it.
  await search(page).pressSequentially('te', { delay: 30 });
  await expect(rows(page)).toHaveCount(2); // Té and Tequila
  await expect(search(page)).toBeFocused();
  await expect(page.locator('.products-count')).toHaveText('Viendo 2 de 4 productos. Los totales son de estos.');
  await search(page).fill('JABON');
  await expect(rows(page)).toHaveText([/Jabón/]);
  await expect(fact(page, p.stockCostLabel)).toContainText('4.000 CUP');
  await expect(page.locator('.products-incomplete')).toHaveCount(0);
  await search(page).fill('zzz');
  await expect(page.getByText(p.noneFound)).toBeVisible();
  await page.getByRole('button', { name: p.clearFilters }).click();
  await expect(rows(page)).toHaveCount(4);
  await expect(search(page)).toHaveValue('');

  for (const [show, names] of [['OUT_OF_STOCK', [/Té/]], ['NO_PRICE', [/Tequila/]], ['COST_UP', [/Café/]], ['IN_STOCK', [/Tequila/, /Jabón/, /Café/]]] as const) {
    await page.getByLabel(p.showLabel).selectOption(show);
    await expect(rows(page)).toHaveText(names as unknown as RegExp[]);
  }
  await page.getByLabel(p.boughtInLabel).selectOption('USD');
  await expect(rows(page)).toHaveText([/Café/]);
});

test('prices in another currency: only rates in use are offered, the peso price stays, and the choice is remembered in this browser only', async ({ browser }) => {
  const context = await browser.newContext();
  const page = await context.newPage();
  for (const product of MIXED) await add(page, product);
  await list(page);
  // Missing (MXN, CLA), expired (CAD) and hidden (ZELLE) ones are not there.
  expect(await viewIn(page).locator('option').evaluateAll((options) => options.map((option) => (option as HTMLOptionElement).value))).toEqual(['CUP', 'USD', 'EUR', 'MLC']);
  await expect(viewIn(page)).toHaveValue('CUP');
  const coffee = rows(page).filter({ hasText: 'Café' });
  await viewIn(page).selectOption('USD');
  await expect(coffee).toContainText('2,60 USD');
  await expect(coffee).toContainText('1.300 CUP');
  await expect(fact(page, p.stockSaleLabel)).toContainText('36,40 USD');
  await expect(fact(page, p.stockSaleLabel)).toContainText('18.200 CUP');
  await expect(fact(page, p.stockCostLabel)).toContainText('14.000 CUP');
  await expect(page.locator('.products-rate')).toContainText('1 USD = 500 CUP. Fuente: elTOQUE · Tasas referenciales.');
  await viewIn(page).selectOption('EUR');
  await expect(coffee).toContainText('2,17 EUR');
  await expect(page.locator('.products-rate')).toContainText(`${d.rateStatus.STALE}, hace 7 h`);
  await viewIn(page).selectOption('MLC');
  await expect(page.locator('.products-rate')).toContainText(d.rateSource.manual);
  // Without a price in CUP there is none in another currency.
  await expect(rows(page).filter({ hasText: 'Tequila' })).not.toContainText('MLC');

  await page.reload();
  await expect(viewIn(page)).toHaveValue('MLC');
  await expect(coffee).toContainText('3,25 MLC');
  expect(await page.evaluate(() => Object.entries(localStorage))).toEqual([['sacacuenta.moneda', 'MLC']]);

  // Chosen on another day, and now without a rate: pesos, the reason, and the choice kept.
  await page.evaluate(() => localStorage.setItem('sacacuenta.moneda', 'CAD'));
  await page.reload();
  await expect(page.locator('.products-rate')).toHaveText(p.viewInUnavailable.replace('{0}', 'CAD'));
  await expect(viewIn(page)).toHaveValue('CAD');
  await expect(coffee).toContainText('1.300 CUP');
  await viewIn(page).selectOption('CUP');
  await expect(page.locator('.products-rate')).toHaveCount(0);
  await context.close();

  const other = await browser.newContext();
  const stranger = await other.newPage();
  await add(stranger, { name: 'Otro' });
  await list(stranger);
  await expect(viewIn(stranger)).toHaveValue('CUP');
  await expect(rows(stranger)).toHaveCount(1);
  await expect(stranger.getByLabel(p.searchLabel)).toHaveCount(0); // one product needs no search
  await other.close();
});

test('more than a page: the totals are of all of them, and the search and the next page work together', async ({ page }) => {
  for (let index = 0; index < 55; index += 1) await add(page, { name: index % 11 === 0 ? `Raro ${index}` : `Común ${index}`, quantity: 2 });
  await list(page);
  await expect(rows(page)).toHaveCount(50);
  await expect(fact(page, p.countLabel)).toContainText('55');
  await expect(fact(page, p.stockCostLabel)).toContainText('110.000 CUP');
  await page.getByRole('button', { name: p.loadMore }).click();
  await expect(rows(page)).toHaveCount(55);
  await expect(page.getByRole('button', { name: p.loadMore })).toHaveCount(0);
  expect(new Set(await page.locator('.product-card__link').allTextContents()).size).toBe(55);
  await search(page).fill('raro');
  await expect(rows(page)).toHaveCount(5); // also the ones of the second page
  await expect(fact(page, p.stockCostLabel)).toContainText('10.000 CUP');
  // An answer that arrives late does not replace a newer one.
  await page.route('**/api/products/overview?q=com*', async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 900));
    await route.continue().catch(() => undefined);
  });
  await search(page).fill('comun');
  await page.waitForTimeout(400);
  await search(page).fill('raro 0');
  await expect(rows(page)).toHaveText([/Raro 0/]);
  await page.waitForTimeout(1000);
  await expect(rows(page)).toHaveText([/Raro 0/]);
});

test('the CSV has every product, not only the page or the search, and only the ones of this visitor', async ({ browser }) => {
  const context = await browser.newContext();
  const page = await context.newPage();
  for (const product of MIXED) await add(page, product);
  await add(page, { name: '=HYPERLINK("http://127.0.0.1/")', quantity: 1 });
  await list(page);
  await viewIn(page).selectOption('USD');
  await search(page).fill('jab');
  await expect(rows(page)).toHaveCount(1);
  const [download] = await Promise.all([page.waitForEvent('download'), page.getByRole('link', { name: p.exportCsv }).click()]);
  expect(download.suggestedFilename()).toMatch(/^sacacuenta-productos-\d{4}-\d\d-\d\d\.csv$/);
  const csv = readFileSync(await download.path(), 'utf8');
  const lines = csv.split('\r\n');
  expect(lines).toHaveLength(9); // headers, five products, an empty line, the source and the end
  expect(lines[1]).toMatch(/^"'=HYPERLINK\(""http:\/\/127\.0\.0\.1\/""\)",,1,/);
  expect(csv).toContain(`"${d.productCsv.missing.replace('{0}', 'MXN')}"`);
  expect(lines.find((line) => line.startsWith('"Café"'))).toMatch(/,1000,1300,300,30,.*,10000,13000,3000,USD,2\.6,26,500\.00,"elTOQUE",/);
  expect(lines.at(-2)).toBe('"Fuente: elTOQUE · Tasas referenciales"');
  await expect(page).toHaveURL(`${server.baseURL}/products`);
  const other = await browser.newContext();
  const theirs = await other.request.get(`${server.baseURL}/api/products/export`);
  expect(await theirs.text()).not.toContain('Café');
  await other.close();
  await context.close();
});

for (const [name, width, colorScheme] of [['narrow phone', 320, 'light'], ['phone, dark', 390, 'dark'], ['desktop', 1280, 'light']] as const) {
  test(`${name}: nothing overflows, targets are large enough and axe finds nothing`, async ({ browser }) => {
    const context = await browser.newContext({ viewport: { width, height: 800 }, colorScheme });
    const page = await context.newPage();
    for (const product of [...MIXED, { name: 'Unproductoconunnombremuylargoysinningúnespacioparapartirlo', quantity: 999_999, amount: '999999.99' }]) await add(page, product);
    await list(page);
    await viewIn(page).selectOption('EUR');
    await expect(page.locator('.products-rate')).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
    for (const control of await page.locator('.products-tools .input').all()) expect((await control.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    const { violations } = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze();
    expect(violations.map(({ id, nodes }) => [id, nodes.map(({ html }) => html)])).toEqual([]);
    if (process.env['SHOTS']) await page.screenshot({ path: `${process.env['SHOTS']}/list-${width}.png`, fullPage: true });
    await context.close();
  });
}
