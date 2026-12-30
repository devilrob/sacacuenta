/** Author: Roberto Martin — www.getconnection.us */
import { readFileSync } from 'node:fs';
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Browser, type Page } from '@playwright/test';
import { getDictionary } from '../../src/i18n';
import { TestServer } from './support/harness';

/** Keeping a copy of the products and opening it in another browser, in real Chromium against the built application, with test rates. */

const d = getDictionary();
const p = d.products;
const b = d.backup;

test.describe.configure({ mode: 'serial' });
let server: TestServer;
test.beforeAll(async () => {
  server = await TestServer.create();
  await server.start();
});
test.afterAll(async () => {
  await server?.dispose();
});

const headers = () => ({ origin: server.baseURL });
async function add(page: Page, name: string, over: Record<string, unknown> = {}): Promise<string> {
  const response = await page.request.post(`${server.baseURL}/api/products`, {
    headers: headers(),
    data: { name, quantityOnHand: 2, marginPercent: '30', additionalCosts: [], acquisition: { purchaseAmount: '10', purchaseCurrency: 'USD', amountBasis: 'PER_UNIT', quantityPurchased: 2, purchasedAt: '2026-01-15', rateSnapshot: { cupPerUnit: '410', personal: true } }, ...over },
  });
  expect(response.status(), await response.text()).toBe(201);
  return ((await response.json()) as { data: { id: string } }).data.id;
}
const visitor = async (browser: Browser, options = {}) => (await browser.newContext(options)).newPage();
const choose = (page: Page, text: string, name = 'sacacuenta-copia.json') => page.getByLabel(b.fileLabel).setInputFiles({ name, mimeType: 'application/json', buffer: Buffer.from(text) });
const fact = (page: Page, label: string) => page.locator('.product-facts__item', { hasText: label }).locator('dd');
const open = (page: Page) => page.goto(`${server.baseURL}/products/backup`);

let copy = '';

test('download in one browser and open in another: the products arrive with their whole history, and again adds nothing', async ({ browser }) => {
  const old = await visitor(browser);
  const id = await add(old, 'Café');
  await add(old, 'Jabón');
  const corrected = await old.request.post(`${server.baseURL}/api/products/${id}/corrections`, { headers: headers(), data: { reason: 'Era más caro', acquisition: { purchaseAmount: '11', purchaseCurrency: 'USD', amountBasis: 'PER_UNIT', quantityPurchased: 2, purchasedAt: '2026-01-15', rateSnapshot: { cupPerUnit: '420', personal: true } } } });
  expect(corrected.ok()).toBe(true);
  await old.goto(`${server.baseURL}/products`);
  await old.getByRole('link', { name: p.backupLink }).click();
  await expect(old).toHaveURL(`${server.baseURL}/products/backup`);
  const [download] = await Promise.all([old.waitForEvent('download'), old.getByRole('link', { name: b.download }).click()]);
  expect(download.suggestedFilename()).toBe('sacacuenta-copia.json');
  copy = readFileSync(await download.path(), 'utf8');

  // A new phone: the empty list already offers to open a copy.
  const fresh = await visitor(browser);
  await fresh.goto(`${server.baseURL}/products`);
  await expect(fresh.getByText(p.empty)).toBeVisible();
  await fresh.getByRole('link', { name: p.backupLink }).click();
  await choose(fresh, copy);
  await expect(fresh.getByRole('heading', { name: b.previewTitle })).toBeFocused();
  await expect(fact(fresh, b.newLabel)).toHaveText('2');
  expect(((await (await fresh.request.get(`${server.baseURL}/api/products`)).json()) as { data: unknown[] }).data).toEqual([]); // looking changes nothing
  await fresh.getByRole('button', { name: 'Añadir 2 productos' }).click();
  await expect(fresh.getByText(b.addedMany.replace('{0}', '2'))).toBeVisible();
  await fresh.getByRole('link', { name: b.seeProducts }).click();
  await expect(fresh.locator('.product-card')).toHaveCount(2);
  await fresh.getByRole('link', { name: 'Café' }).click();
  await expect(fresh.locator('section.product-block--historical')).toContainText('420 CUP · Tasa personal');
  await expect(fresh.locator('section.product-block--historical')).toContainText(p.correctedNote.replace('{0}', '2'));

  await open(fresh);
  await choose(fresh, copy);
  await expect(fact(fresh, b.sameLabel)).toHaveText('2');
  await expect(fresh.getByText(b.nothingToAdd)).toBeVisible();
  await fresh.getByRole('button', { name: b.cancel }).click();
  await expect(fresh.getByRole('heading', { name: b.previewTitle })).toHaveCount(0);
  await fresh.context().close();
  await old.context().close();
});

test('products that changed or repeat a name wait for a decision, and replacing takes a second yes', async ({ browser }) => {
  const page = await visitor(browser);
  await open(page);
  await choose(page, copy);
  await page.getByRole('button', { name: 'Añadir 2 productos' }).click();
  await expect(page.getByRole('heading', { name: b.doneTitle })).toBeFocused();
  const list = async () => ((await (await page.request.get(`${server.baseURL}/api/products`)).json()) as { data: { id: string; name: string; quantityOnHand: number }[] }).data;
  const coffee = (await list()).find(({ name }) => name === 'Café')!;
  await page.request.patch(`${server.baseURL}/api/products/${coffee.id}`, { headers: headers(), data: { quantityOnHand: 50 } });
  const soap = (await list()).find(({ name }) => name === 'Jabón')!;
  await page.request.delete(`${server.baseURL}/api/products/${soap.id}`, { headers: { ...headers(), 'content-type': 'application/json' }, data: {} });
  await add(page, 'JABÓN');

  await choose(page, copy);
  await expect(fact(page, b.differentLabel)).toHaveText('1');
  await expect(fact(page, b.sameNameLabel)).toHaveText('1');
  await expect(page.getByText(b.nothingToAdd)).toBeVisible(); // by default nothing happens
  await page.getByLabel(b.useCopy).check();
  const replace = page.getByRole('button', { name: b.replaceOne });
  await expect(replace).toBeDisabled();
  await page.getByLabel(b.confirmOne).check();
  await expect(replace).toBeEnabled();
  // Another choice asks for the confirmation again.
  await page.getByLabel(b.addSameName).check();
  await expect(page.getByLabel(b.confirmOne)).not.toBeChecked();
  await page.getByLabel(b.confirmOne).check();
  await page.getByRole('button', { name: 'Añadir 1 y cambiar 1' }).click();
  await expect(page.getByText(b.replacedOne)).toBeVisible();
  expect((await list()).map(({ name, quantityOnHand }) => `${name} ${quantityOnHand}`).sort()).toEqual(['Café 2', 'JABÓN 2', 'Jabón 2']);
  await page.context().close();
});

test('what is not a copy, a newer one, a damaged one and a change in between: said plainly, and nothing changes', async ({ browser }) => {
  const page = await visitor(browser);
  await open(page);
  const alert = page.locator('.notice--bad');
  const damaged = JSON.parse(copy) as { products: { name: string }[] };
  damaged.products[0]!.name = '';
  for (const [text, message] of [['hola', b.notBackup], ['{"a":1}', b.notBackup], [JSON.stringify({ ...JSON.parse(copy), version: 3 }), b.version], [JSON.stringify(damaged), b.invalid]] as const) {
    await choose(page, text);
    await expect(alert).toContainText(message);
    await expect(alert).toContainText(b.nothingChanged);
  }
  await choose(page, copy);
  await expect(page.getByRole('heading', { name: b.previewTitle })).toBeVisible();
  await expect(alert).toHaveCount(0);
  await add(page, 'Café'); // now one of the two repeats a name
  await page.getByRole('button', { name: 'Añadir 2 productos' }).click();
  await expect(alert).toContainText(b.changed);
  await page.goto(`${server.baseURL}/products`);
  await expect(page.locator('.product-card')).toHaveCount(1);
  await page.context().close();
});

test('a copy larger than what the server takes at once arrives whole', async ({ browser }) => {
  const page = await visitor(browser);
  const file = JSON.parse(copy) as { products: Record<string, unknown>[] };
  const hex = (index: number) => index.toString(16).padStart(12, '0');
  const products = Array.from({ length: 700 }, (_, index) => ({ ...file.products[0], id: `00000000-0000-4000-8000-${hex(index)}`, name: `Producto ${index}`, notes: 'n'.repeat(1900) }));
  await open(page);
  await choose(page, JSON.stringify({ ...file, products }));
  await expect(fact(page, b.newLabel)).toHaveText('700');
  await page.getByRole('button', { name: 'Añadir 700 productos' }).click();
  await expect(page.getByText(b.addedMany.replace('{0}', '700'))).toBeVisible();
  await page.goto(`${server.baseURL}/products`);
  await expect(page.locator('.product-summary__item').first()).toContainText('700');
  await page.context().close();
});

for (const [name, width, colorScheme] of [['narrow phone', 320, 'light'], ['phone, dark', 390, 'dark'], ['desktop', 1280, 'light']] as const) {
  test(`${name}: nothing overflows, axe finds nothing, and the keyboard is enough`, async ({ browser }) => {
    const page = await visitor(browser, { viewport: { width, height: 800 }, colorScheme });
    await open(page);
    const check = async (shot: string) => {
      expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
      const { violations } = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze();
      expect(violations.map(({ id, nodes }) => [id, nodes.map(({ html }) => html)])).toEqual([]);
      if (process.env['SHOTS']) await page.screenshot({ path: `${process.env['SHOTS']}/backup-${shot}-${width}.png`, fullPage: true });
    };
    await check('start');
    await choose(page, copy);
    await page.getByRole('button', { name: 'Añadir 2 productos' }).click();
    await expect(page.getByRole('heading', { name: b.doneTitle })).toBeVisible();
    const different = JSON.parse(copy) as { products: Record<string, unknown>[] };
    different.products[0] = { ...different.products[0], quantityOnHand: 9 };
    different.products[1] = { ...different.products[1], id: '00000000-0000-4000-8000-0000000000ff' };
    await choose(page, JSON.stringify(different));
    await page.getByLabel(b.keepMine).focus();
    await page.keyboard.press('ArrowDown');
    await expect(page.getByLabel(b.useCopy)).toBeChecked();
    await page.getByText(b.seeNames).first().click();
    await check('decide');
    await page.context().close();
  });
}
