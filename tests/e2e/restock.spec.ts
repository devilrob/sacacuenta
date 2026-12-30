/** Author: Roberto Martin — www.getconnection.us */
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Browser, type Page } from '@playwright/test';
import { getDictionary } from '../../src/i18n';
import { havanaDay } from '../../src/i18n/havana-date';
import { TestServer } from './support/harness';

/** Buying more of a product and saying how many there are, in real Chromium against the built application, with test rates. */

const d = getDictionary();
const s = d.productStock;
const f = d.productForm;

test.describe.configure({ mode: 'serial' });
let server: TestServer;
test.beforeAll(async () => {
  server = await TestServer.create();
  await server.start();
});
test.afterAll(async () => {
  await server?.dispose();
});

const visitor = async (browser: Browser, options = {}) => (await browser.newContext(options)).newPage();
async function add(page: Page, over: Record<string, unknown> = {}): Promise<string> {
  const response = await page.request.post(`${server.baseURL}/api/products`, {
    headers: { origin: server.baseURL },
    data: { name: 'Café', quantityOnHand: 3, marginMode: 'MARGIN_ON_PRICE', marginPercent: '20', additionalCosts: [], acquisition: { purchaseAmount: '1000', purchaseCurrency: 'CUP', amountBasis: 'PER_UNIT', quantityPurchased: 5, purchasedAt: '2026-01-15' }, ...over },
  });
  expect(response.status(), await response.text()).toBe(201);
  return ((await response.json()) as { data: { id: string } }).data.id;
}
type Product = { quantityOnHand: number; marginMode: string; marginPercent: string; acquisition: { purchase: number; purchaseAmount: string; purchasedAt: string; rateSnapshot: { source: string; isMock: boolean } | null } };
const stored = async (page: Page, id: string) => ((await (await page.request.get(`${server.baseURL}/api/products/${id}`)).json()) as { data: Product }).data;
const next = (page: Page) => page.getByRole('button', { name: s.next }).click();
const review = (page: Page) => page.locator('.restock-review');

test('three answers, the result before saving, and the product with its new quantity, price and history', async ({ browser }) => {
  const page = await visitor(browser, { viewport: { width: 390, height: 800 } });
  const id = await add(page);
  await page.goto(`${server.baseURL}/products/${id}`);
  await expect(page.locator('.product-history')).toHaveCount(0);
  await page.getByRole('link', { name: s.addLink }).click();
  await expect(page.locator('main input, main select')).toHaveCount(3);
  await page.getByLabel(s.boughtLabel).fill('10');
  await page.getByLabel(s.unitPriceLabel).fill('1200');
  await next(page);
  await expect(page.getByRole('heading', { name: s.reviewTitle })).toBeFocused();
  for (const text of ['13 unidades', s.haveNow.replace('{0}', '3'), '1.500 CUP', s.priceNow.replace('{0}', '1.250 CUP')]) await expect(review(page)).toContainText(text);
  expect((await stored(page, id)).quantityOnHand).toBe(3); // looking changes nothing

  // Back and forward keeps what was written.
  await page.getByRole('button', { name: s.change }).click();
  await expect(page.getByLabel(s.boughtLabel)).toHaveValue('10');
  await next(page);
  await page.getByRole('button', { name: s.save }).click();
  await page.waitForURL(`${server.baseURL}/products/${id}`);
  await expect(page.getByText(d.products.onHand.replace('{0}', '13'))).toBeVisible();
  await expect(page.getByRole('heading', { name: s.lastPurchase })).toBeVisible();
  expect(await stored(page, id)).toMatchObject({ quantityOnHand: 13, marginMode: 'MARGIN_ON_PRICE', marginPercent: '20', acquisition: { purchase: 2, purchaseAmount: '1200', purchasedAt: havanaDay(new Date()) } });

  // The history is closed until it is asked for.
  const rows = page.locator('.product-purchases__item');
  await expect(rows).toHaveCount(0);
  await page.getByText(s.history.replace('{0}', '2')).click();
  await expect(rows).toHaveCount(2);
  await expect(rows.first()).toContainText('1.200 CUP por unidad');
  await expect(rows.last()).toContainText('1.000 CUP por unidad');
  await page.context().close();
});

test('a foreign currency takes the rate of today by itself; another date asks, and may stay without one', async ({ browser }) => {
  const page = await visitor(browser);
  const id = await add(page);
  await page.goto(`${server.baseURL}/products/${id}/restock`);
  await page.getByLabel(s.boughtLabel).fill('2');
  await page.getByRole('button', { name: s.useLotPrice }).click();
  await page.getByLabel(s.lotPriceLabel).fill('20');
  await page.getByLabel(f.purchaseCurrencyLabel).selectOption('USD');
  await expect(page.locator('main input, main select')).toHaveCount(3);
  await expect(page.getByText(/^Tasa de esta compra: /)).toBeVisible();
  await next(page);
  await expect(review(page)).toContainText('Compraste 2 unidades por 20 USD en total, con fecha ');
  await page.getByRole('button', { name: s.save }).click();
  await page.waitForURL(`${server.baseURL}/products/${id}`);
  expect((await stored(page, id)).acquisition).toMatchObject({ rateSnapshot: { source: 'mock', isMock: true } });

  await page.goto(`${server.baseURL}/products/${id}/restock`);
  await page.getByRole('button', { name: s.changeDate }).click();
  await page.getByLabel(f.purchasedAtLabel).fill('2026-02-01');
  await expect(page.getByLabel(s.rateLabel.replace('{0}', 'USD'))).toHaveValue('');
  await page.getByLabel(s.boughtLabel).fill('2');
  await page.getByLabel(s.lotPriceLabel).fill('20');
  await next(page);
  await expect(page.getByText(d.productFieldErrorSpecific.dateBefore)).toBeVisible(); // there is a purchase of today
  await page.context().close();
});

test('mistakes are said next to their field, and the same purchase from two windows enters once', async ({ browser }) => {
  const page = await visitor(browser);
  const id = await add(page);
  const url = `${server.baseURL}/products/${id}/restock`;
  await page.goto(url);
  await next(page);
  await expect(page.locator('.field__error')).toHaveCount(2);
  const other = await page.context().newPage();
  await other.goto(url);
  for (const window of [page, other]) {
    await window.getByLabel(s.boughtLabel).fill('4');
    await window.getByLabel(s.unitPriceLabel).fill('900');
    await next(window);
    await expect(review(window)).toBeVisible();
  }
  await page.getByRole('button', { name: s.save }).click();
  await page.waitForURL(`${server.baseURL}/products/${id}`);
  await other.getByRole('button', { name: s.save }).click();
  await expect(other.locator('.form-alert')).toContainText(s.conflict);
  expect((await stored(page, id)).quantityOnHand).toBe(7);
  await page.context().close();
});

test('the quantity alone: one answer, and neither the price nor the purchases change', async ({ browser }) => {
  const page = await visitor(browser);
  const id = await add(page);
  const before = await stored(page, id);
  await page.goto(`${server.baseURL}/products/${id}`);
  await page.getByRole('link', { name: s.quantityLink }).click();
  await expect(page.getByLabel(s.quantityLabel)).toHaveValue('3');
  await page.getByLabel(s.quantityLabel).fill('1,5');
  await page.getByRole('button', { name: s.quantitySave }).click();
  await expect(page.locator('.field__error')).toHaveText(d.productFieldErrorSpecific.integer);
  await page.getByLabel(s.quantityLabel).fill('0');
  await page.getByRole('button', { name: s.quantitySave }).click();
  await page.waitForURL(`${server.baseURL}/products/${id}`);
  const after = await stored(page, id);
  expect(after.quantityOnHand).toBe(0);
  expect(after.acquisition).toEqual(before.acquisition);
  await page.context().close();
});

test('midnight with the form open: "hoy" is the new day, and the reader sees it before going on', async ({ browser }) => {
  const page = await visitor(browser);
  const id = await add(page);
  const today = havanaDay(new Date());
  await page.clock.install({ time: new Date(new Date(`${today}T12:00:00Z`).getTime() - 86_400_000) }); // the browser is a day behind the server
  await page.goto(`${server.baseURL}/products/${id}/restock`);
  await page.getByLabel(s.boughtLabel).fill('1');
  await page.getByLabel(s.unitPriceLabel).fill('900');
  await page.clock.setFixedTime(new Date());
  await next(page);
  await expect(page.getByText(s.dateToday)).toBeVisible();
  await expect(review(page)).toHaveCount(0);
  await next(page);
  await page.getByRole('button', { name: s.save }).click();
  await page.waitForURL(`${server.baseURL}/products/${id}`);
  expect((await stored(page, id)).acquisition.purchasedAt).toBe(today);
  await page.context().close();
});

for (const [name, width, colorScheme] of [['narrow phone', 320, 'light'], ['phone, dark', 390, 'dark'], ['desktop', 1280, 'light']] as const) {
  test(`${name}: nothing overflows and axe finds nothing in any of the screens`, async ({ browser }) => {
    const page = await visitor(browser, { viewport: { width, height: 800 }, colorScheme });
    const id = await add(page, { name: 'Café molido La Llave 250 g', additionalCosts: [{ label: 'Transporte', amount: '100', currency: 'CUP', basis: 'PER_LOT' }] });
    const check = async (shot: string) => {
      expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
      const { violations } = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze();
      expect(violations.map(({ id: rule, nodes }) => [rule, nodes.map(({ html }) => html)])).toEqual([]);
      if (process.env['SHOTS']) await page.screenshot({ path: `${process.env['SHOTS']}/restock-${shot}-${width}.png`, fullPage: true });
    };
    await page.goto(`${server.baseURL}/products/${id}/quantity`);
    await expect(page.getByLabel(s.quantityLabel)).toBeVisible();
    await check('quantity');
    await page.goto(`${server.baseURL}/products/${id}/restock`);
    await page.getByLabel(s.boughtLabel).fill('10');
    await page.getByLabel(s.unitPriceLabel).fill('3');
    await page.getByLabel(f.purchaseCurrencyLabel).selectOption('USD');
    await check('form');
    await next(page);
    await expect(review(page)).toBeVisible();
    await check('review');
    await page.getByRole('button', { name: s.save }).click();
    await page.waitForURL(`${server.baseURL}/products/${id}`);
    await page.getByText(s.history.replace('{0}', '2')).click();
    await expect(page.locator('.product-purchases__item')).toHaveCount(2);
    await check('product');
    await page.context().close();
  });
}
