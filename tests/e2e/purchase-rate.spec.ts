/** Author: Roberto Martin — www.getconnection.us */
import { expect, test, type Page } from '@playwright/test';
import { getDictionary } from '../../src/i18n';
import { havanaDay } from '../../src/i18n/havana-date';
import { TestServer, closedLoopbackPort } from './support/harness';

/**
 * Milestone 2, remediation R1: the rate of a purchase belongs to its currency and its date. In real Chromium against the built application, each case saves the
 * product, reads it back from the API and reloads its page. Rates of the site: USD 500, EUR 600; the one of CAD has expired and MXN has none.
 */

const d = getDictionary();
const c = d.calculator;
const f = d.productForm;
const HOUR = 3600;

let server: TestServer;

test.beforeAll(async () => {
  server = await TestServer.create();
  const provider = { RATE_PROVIDER: 'eltoque', ELTOQUE_API_TOKEN: 'test-only-not-a-secret-purchase-rate', ELTOQUE_BASE_URL: `https://127.0.0.1:${await closedLoopbackPort()}` } as const;
  await server.start({}, provider);
  await server.stop();
  server.seedEltoqueSnapshots([
    { code: 'USD', cupPerUnit: '500.00', ageSeconds: HOUR },
    { code: 'EUR', cupPerUnit: '600.00', ageSeconds: HOUR },
    { code: 'CAD', cupPerUnit: '350.00', ageSeconds: 72 * HOUR },
  ]);
  await server.start({}, provider);
});
test.afterAll(async () => {
  await server?.dispose();
});

const open = async (page: Page, path: string) => {
  await page.goto(server.baseURL + path);
  await page.waitForLoadState('networkidle');
};
const currency = (page: Page) => page.getByLabel(f.purchaseCurrencyLabel);
const date = (page: Page) => page.getByLabel(f.purchasedAtLabel);
const rate = (page: Page) => page.getByLabel(f.snapshotLabel);
const save = (page: Page) => page.getByRole('button', { name: f.submitCreate });

/** A calculation of 10 units of `code`, taken to the product form with "Guardar como producto". */
async function fromCalculator(page: Page, code: string, personal?: string): Promise<void> {
  await open(page, '/');
  await page.getByLabel(c.amountLabel).fill('10');
  await page.getByLabel(c.currencyLabel).selectOption(code);
  if (personal !== undefined) await page.getByLabel(c.ownRateLabel.replace('{0}', code)).fill(personal);
  await page.getByRole('button', { name: c.save }).click();
  await expect(currency(page)).toHaveValue(code);
  await page.getByLabel(f.nameLabel).fill('Café');
  await page.getByLabel(f.quantityOnHandLabel).fill('2');
  await page.getByLabel(f.quantityPurchasedLabel).fill('2');
}

type Purchase = { purchaseAmount: string; purchaseCurrency: string; rateSnapshot: { cupPerUnit: string } | null; historicalBasisCup: string | null; version: number };
const purchaseOf = async (page: Page): Promise<Purchase> => ((await (await page.request.get(`${server.baseURL}/api${new URL(page.url()).pathname}`)).json()) as { data: { valuation: { historical: Purchase } } }).data.valuation.historical;

/** What was saved, in the API and on the page, before and after a reload. */
async function expectSaved(page: Page, code: string, cupPerUnit: string | null, basis: string, shown: string): Promise<void> {
  await page.waitForURL(/\/products\/[0-9a-f-]{36}$/);
  expect(await purchaseOf(page)).toMatchObject({ purchaseAmount: '10', purchaseCurrency: code, rateSnapshot: cupPerUnit === null ? null : { cupPerUnit }, historicalBasisCup: basis });
  for (let visit = 0; visit < 2; visit += 1) {
    await expect(page.locator('section.product-block--historical')).toContainText(`${shown} CUP`);
    await page.reload();
  }
}

test('USD to EUR: the rate of the site for EUR replaces the one for USD, and the cost follows it', async ({ page }) => {
  await fromCalculator(page, 'USD');
  await currency(page).selectOption('EUR');
  await save(page).click();
  await expectSaved(page, 'EUR', '600.00', '12000', '12.000'); // 2 × 10 × 600, and not 10.000
});

test('a personal rate does not follow the purchase to a currency with a rate of the site', async ({ page }) => {
  await fromCalculator(page, 'MXN', '25');
  await currency(page).selectOption('USD');
  await save(page).click();
  await expectSaved(page, 'USD', '500.00', '10000', '10.000');
});

test('to a currency without a usable rate: nothing is saved until the reader writes one', async ({ page }) => {
  const sent: string[] = [];
  page.on('request', (request) => request.method() === 'POST' && request.url().endsWith('/api/products') && sent.push(request.url()));
  for (const [from, personal, to] of [['USD', undefined, 'MXN'], ['MXN', '25', 'CAD']] as const) {
    await fromCalculator(page, from, personal);
    await currency(page).selectOption(to);
    await expect(rate(page)).toHaveValue('');
    await save(page).click();
    await expect(rate(page)).toHaveAttribute('aria-invalid', 'true');
    expect(sent).toEqual([]);
    await rate(page).fill('0');
    await save(page).click();
    await expect(page.getByText(f.invalid)).toBeVisible(); // refused by the API
    await expect(page).toHaveURL(`${server.baseURL}/products/new`);
    await rate(page).fill('30,5');
    await save(page).click();
    await expectSaved(page, to, '30.5', '610', '610');
    sent.length = 0;
  }
});

test('to CUP there is no rate, and from CUP the one of the new currency', async ({ page }) => {
  await fromCalculator(page, 'USD');
  await currency(page).selectOption('CUP');
  await expect(rate(page)).toHaveValue('');
  await save(page).click();
  await expectSaved(page, 'CUP', null, '20', '20');
  await fromCalculator(page, 'CUP');
  await currency(page).selectOption('EUR');
  await save(page).click();
  await expectSaved(page, 'EUR', '600.00', '12000', '12.000');
  // There and back: the rate of the first currency is not left behind.
  await fromCalculator(page, 'MXN', '25');
  for (const code of ['CUP', 'EUR', 'CUP', 'USD']) await currency(page).selectOption(code);
  await save(page).click();
  await expectSaved(page, 'USD', '500.00', '10000', '10.000');
});

test('correcting a purchase of another day: the old rate goes, today\'s is not passed off as that day\'s, and the history stays', async ({ page }) => {
  const created = await page.request.post(`${server.baseURL}/api/products`, {
    headers: { origin: server.baseURL },
    data: { name: 'Té', quantityOnHand: 2, marginPercent: '30', acquisition: { purchaseAmount: '10', purchaseCurrency: 'USD', amountBasis: 'PER_UNIT', quantityPurchased: 2, purchasedAt: '2026-01-15', rateSnapshot: { cupPerUnit: '410' } }, additionalCosts: [] },
  });
  const path = `/products/${((await created.json()) as { data: { id: string } }).data.id}`;
  await open(page, `${path}/edit/correct`);
  await expect(rate(page)).toHaveValue('410');
  await currency(page).selectOption('EUR');
  await expect(rate(page)).toHaveValue('');
  await page.getByLabel(f.reasonLabel).fill('Era en euros');
  await page.getByRole('button', { name: f.submitCorrect }).click();
  await expect(rate(page)).toHaveAttribute('aria-invalid', 'true');
  await open(page, path);
  expect(await purchaseOf(page)).toMatchObject({ purchaseCurrency: 'USD', rateSnapshot: { cupPerUnit: '410' }, historicalBasisCup: '8200', version: 1 });
  await open(page, `${path}/edit/correct`);
  await currency(page).selectOption('EUR');
  await rate(page).fill('455');
  await page.getByLabel(f.reasonLabel).fill('Era en euros');
  await page.getByRole('button', { name: f.submitCorrect }).click();
  await expectSaved(page, 'EUR', '455', '9100', '9.100');
  expect((await purchaseOf(page)).version).toBe(2);
});

test('control: editing other fields leaves the purchase exactly as it was', async ({ page }) => {
  const created = await page.request.post(`${server.baseURL}/api/products`, {
    headers: { origin: server.baseURL },
    data: { name: 'Té', quantityOnHand: 2, marginPercent: '30', acquisition: { purchaseAmount: '10', purchaseCurrency: 'USD', amountBasis: 'PER_UNIT', quantityPurchased: 2, purchasedAt: '2026-01-15', rateSnapshot: { cupPerUnit: '410' } }, additionalCosts: [] },
  });
  const path = `/products/${((await created.json()) as { data: { id: string } }).data.id}`;
  await open(page, path);
  const before = await purchaseOf(page);
  await open(page, `${path}/edit`);
  await page.getByLabel(f.nameLabel).fill('Té verde');
  await page.getByLabel(f.quantityOnHandLabel).fill('7');
  await page.getByLabel(f.marginPercentLabel).fill('40');
  await page.getByRole('button', { name: f.submitEdit }).click();
  await page.waitForURL(server.baseURL + path);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Té verde');
  expect(await purchaseOf(page)).toEqual(before);
  expect(before).toMatchObject({ historicalBasisCup: '8200', version: 1 });
});

/** A recorded purchase of 2 × 10 on 2026-01-15, open in "Corregir costo original". Returns the page of the product. */
async function correcting(page: Page, purchaseCurrency: string, cupPerUnit: string | null): Promise<string> {
  const created = await page.request.post(`${server.baseURL}/api/products`, {
    headers: { origin: server.baseURL },
    data: {
      name: 'Té', quantityOnHand: 2, marginPercent: '30', additionalCosts: [],
      acquisition: { purchaseAmount: '10', purchaseCurrency, amountBasis: 'PER_UNIT', quantityPurchased: 2, purchasedAt: '2026-01-15', ...(cupPerUnit === null ? {} : { rateSnapshot: { cupPerUnit } }) },
    },
  });
  const path = `/products/${((await created.json()) as { data: { id: string } }).data.id}`;
  await open(page, `${path}/edit/correct`);
  await page.getByLabel(f.reasonLabel).fill('Estaba mal anotado');
  return path;
}
const correct = (page: Page) => page.getByRole('button', { name: f.submitCorrect });

test('another date in a new product: the rate goes, of the site or personal, and nothing is saved until there is one of that day', async ({ page }) => {
  const sent: string[] = [];
  page.on('request', (request) => request.method() === 'POST' && request.url().endsWith('/api/products') && sent.push(request.url()));
  for (const [code, personal] of [['USD', undefined], ['MXN', '25']] as const) {
    await fromCalculator(page, code, personal);
    await date(page).fill('2026-01-15');
    await expect(rate(page)).toHaveValue('');
    await save(page).click();
    await expect(rate(page)).toHaveAttribute('aria-invalid', 'true');
    expect(sent).toEqual([]);
    await rate(page).fill('41');
    await save(page).click();
    await expectSaved(page, code, '41', '820', '820');
    expect(await purchaseOf(page)).toMatchObject({ purchasedAt: '2026-01-15' });
    sent.length = 0;
  }
});

test('currency and date together, in either order: the rate of neither the old currency nor the old date is left', async ({ page }) => {
  for (const order of ['currency first', 'date first']) {
    await fromCalculator(page, 'USD');
    if (order === 'currency first') await currency(page).selectOption('EUR');
    await date(page).fill('2026-01-15');
    if (order === 'date first') await currency(page).selectOption('EUR');
    await expect(rate(page), order).toHaveValue('');
    await rate(page).fill('455');
    await save(page).click();
    await expectSaved(page, 'EUR', '455', '9100', '9.100');
  }
});

test('correcting only the date: the recorded rate is not reused, comes back with its own date, and the history stays', async ({ page }) => {
  const path = await correcting(page, 'USD', '410');
  await date(page).fill('2026-01-20');
  await expect(rate(page)).toHaveValue('');
  await correct(page).click();
  await expect(rate(page)).toHaveAttribute('aria-invalid', 'true');
  expect(((await (await page.request.get(`${server.baseURL}/api${path}`)).json()) as { data: { valuation: { historical: Purchase } } }).data.valuation.historical).toMatchObject({ purchasedAt: '2026-01-15', rateSnapshot: { cupPerUnit: '410' }, version: 1 });
  await date(page).fill('2026-01-15');
  await expect(rate(page)).toHaveValue('410');
  await date(page).fill('2026-01-20');
  await rate(page).fill('415');
  await correct(page).click();
  await expectSaved(page, 'USD', '415', '8300', '8.300');
  expect(await purchaseOf(page)).toMatchObject({ purchasedAt: '2026-01-20', version: 2 });
});

test('correcting the date to today: the rate of the site for today', async ({ page }) => {
  await correcting(page, 'USD', '410');
  await date(page).fill(havanaDay(new Date()));
  await expect(rate(page)).toHaveValue('500.00');
  await correct(page).click();
  await expectSaved(page, 'USD', '500.00', '10000', '10.000');
});

test('control: a purchase without a rate, or in CUP, changes its date and still has none', async ({ page }) => {
  for (const [code, basis] of [['USD', null], ['CUP', '20']] as const) {
    const path = await correcting(page, code, null);
    await date(page).fill('2026-01-20');
    await correct(page).click();
    await page.waitForURL(server.baseURL + path);
    expect(await purchaseOf(page)).toMatchObject({ purchaseCurrency: code, purchasedAt: '2026-01-20', rateSnapshot: null, historicalBasisCup: basis, version: 2 });
  }
});

test('control: a rate written before the date is still there after typing the date key by key', async ({ page }) => {
  await open(page, '/products/new');
  await currency(page).selectOption('USD');
  await rate(page).fill('431');
  await date(page).click({ position: { x: 20, y: 20 } });
  await page.keyboard.type('01152026');
  await expect(date(page)).toHaveValue('2026-01-15');
  await expect(rate(page)).toHaveValue('431');
});
