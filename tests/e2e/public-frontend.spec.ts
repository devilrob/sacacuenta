/** Author: Roberto Martin — www.getconnection.us */
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { getDictionary } from '../../src/i18n';
import { TestServer, closedLoopbackPort, evidence } from './support/harness';

/**
 * The public frontend of 1.1.0 in real Chromium against the built application: both ways to work out a price, the extras and the rounding, the
 * converter, the answer that stays in sight on a phone, the reader's own rate, the way from a calculation to a product, the navigation and
 * both colour schemes. The rates are written to the temporary database; the provider is a closed loopback port.
 */

const d = getDictionary();
const c = d.calculator;
const v = d.converter;
const f = d.productForm;
const HOUR = 3600;
const PHONE = { width: 390, height: 844 };

test.describe.configure({ mode: 'serial' });

let server: TestServer;

test.beforeAll(async () => {
  server = await TestServer.create();
  const provider = { RATE_PROVIDER: 'eltoque', ELTOQUE_API_TOKEN: 'test-only-not-a-secret-public-frontend', ELTOQUE_BASE_URL: `https://127.0.0.1:${await closedLoopbackPort()}` } as const;
  await server.start({}, provider);
  await server.stop();
  server.seedEltoqueSnapshots([
    { code: 'USD', cupPerUnit: '500.00', ageSeconds: 60 },
    { code: 'EUR', cupPerUnit: '600.00', ageSeconds: 7 * HOUR },
    { code: 'CAD', cupPerUnit: '350.00', ageSeconds: 72 * HOUR },
  ]);
  await server.start({}, provider);
});
test.afterAll(async () => {
  await server?.dispose();
});

const total = (page: Page) => page.locator('.calc-figures__total');
const open = async (page: Page, path = '/') => {
  await page.goto(server.baseURL + path);
  await page.waitForLoadState('networkidle');
};

test('both methods, extras and rounding give the engine\'s price, and the sum is written out', async ({ page }) => {
  await open(page);
  await expect(page.locator('.calc-figures')).toHaveCount(0);
  await expect(page.getByText(c.incomplete)).toBeVisible();
  await page.getByLabel(c.amountLabel).fill('12,50');
  await expect(total(page)).toContainText('8.125'); // 12.5 × 500 = 6250, and 30 % on the cost
  await page.getByLabel(d.calculatorMarginMode.MARGIN_ON_PRICE).check();
  await expect(total(page)).toContainText('8.929'); // 6250 / 0.7 = 8928.57
  await page.getByText(c.moreLabel).click();
  await page.getByRole('button', { name: c.addExtra }).click();
  await expect(page.getByLabel(c.extraLabel.replace('{0}', '1'), { exact: true })).toBeFocused();
  await page.keyboard.type('250');
  await page.getByLabel(c.extraCurrencyLabel.replace('{0}', '1')).selectOption('CUP');
  await expect(total(page)).toContainText('9.286'); // 6500 / 0.7 = 9285.71
  await page.getByLabel(c.roundingStepLabel).selectOption('100');
  await expect(total(page)).toContainText('9.300');
  await page.getByLabel(d.calculatorMarginMode.MARKUP_ON_COST).check();
  await expect(total(page)).toContainText('8.500'); // 6500 × 1.3 = 8450, half up
  await page.getByRole('button', { name: c.marginPreset.replace('{0}', '50'), exact: true }).click();
  await expect(total(page)).toContainText('9.800'); // 9750
  const sum = await page.locator('.calc-figures').innerText();
  for (const part of ['12,50 USD × 500', '6.250', c.extrasLine, '250', c.costLabel, '6.500']) expect(sum).toContain(part);
  evidence('sum', sum.split('\n'));
});

test('the converter goes from one currency to another, in both directions, and refuses an expired rate', async ({ page }) => {
  await open(page);
  await page.getByLabel(c.amountLabel).fill('77');
  await page.getByRole('button', { name: c.modeConvert }).click();
  await expect(page.getByRole('heading', { level: 1 })).toHaveText(v.title);
  await page.getByLabel(v.amountLabel, { exact: true }).fill('100');
  await expect(total(page)).toContainText('50.000 CUP');
  await page.getByRole('button', { name: v.swap }).click();
  await expect(total(page)).toContainText('0,2 USD');
  await page.getByLabel(v.fromLabel).selectOption('EUR');
  await expect(total(page)).toContainText('120 USD');
  await expect(page.locator('.calc-rate[data-code="EUR"] .tag')).toHaveAttribute('data-status', 'STALE');
  await page.getByLabel(v.fromLabel).selectOption('CAD');
  await expect(page.getByText(v.ratesExpired.replace('{0}', 'CAD'))).toBeVisible();
  await expect(page.locator('.calc-figures')).toHaveCount(0);
  await page.getByRole('button', { name: c.modePrice }).click();
  await expect(page.getByLabel(c.amountLabel)).toHaveValue('77');
});

test('an expired or missing rate gives no price until the reader types one, which is never attributed or reused', async ({ page }) => {
  await open(page);
  await page.getByLabel(c.amountLabel).fill('10');
  await expect(page.getByLabel(c.ownRateLabel.replace('{0}', 'USD'))).toHaveCount(0);
  for (const [code, message] of [['CAD', c.ratesExpired], ['MXN', c.ratesUnavailable]] as const) {
    await page.getByLabel(c.currencyLabel).selectOption(code);
    await expect(page.locator('.calc-result')).toContainText(message.replace('{0}', code));
    await expect(page.locator('.calc-figures')).toHaveCount(0);
  }
  const own = page.getByLabel(c.ownRateLabel.replace('{0}', 'MXN'));
  await own.fill('40');
  await expect(total(page)).toContainText('520');
  await expect(page.locator('.calc-result')).toContainText(d.rateSource.user);
  await expect(page.locator('.calc-result')).not.toContainText('elTOQUE');
  await own.fill('0');
  await expect(own).toHaveAttribute('aria-invalid', 'true');
  await expect(page.locator('.calc-figures')).toHaveCount(0);
  await page.getByLabel(c.currencyLabel).selectOption('CAD');
  await expect(page.getByLabel(c.ownRateLabel.replace('{0}', 'CAD'))).toHaveValue('');
});

test('on a phone the price is in sight while typing, and touching it goes to the written-out sum', async ({ browser }) => {
  for (const viewport of [PHONE, { width: 320, height: 568 }]) {
    const page = await (await browser.newContext({ viewport })).newPage();
    await open(page);
    const bar = page.locator('.calc-bar');
    await expect(bar).toHaveCount(0);
    await page.getByLabel(c.amountLabel).fill('12,50');
    await expect(bar).toBeVisible();
    await expect(bar).toContainText('8.125 CUP');
    const [box, nav] = [await bar.boundingBox(), await page.locator('.bottom-nav').boundingBox()];
    expect((box?.y ?? 0) + (box?.height ?? 0)).toBeLessThanOrEqual((nav?.y ?? 0) + 1);
    await bar.click();
    await expect(total(page)).toBeInViewport();
    await expect(bar).toBeHidden();
    // With the bar there, no focused control is completely behind it.
    await page.evaluate(() => scrollTo(0, 0));
    const hidden: string[] = [];
    await page.getByLabel(c.amountLabel).focus();
    for (let i = 0; i < 12; i += 1) {
      await page.keyboard.press('Tab');
      const key = await page.evaluate(async () => {
        // The bar goes away in the frame after the sum comes into view.
        for (let frame = 0; frame < 3; frame += 1) await new Promise(requestAnimationFrame);
        const el = document.activeElement as HTMLElement;
        const top = Math.min(...[...document.querySelectorAll<HTMLElement>('.calc-bar:not([hidden]), .bottom-nav')].map((cover) => cover.getBoundingClientRect().top));
        if (el === document.body || el.closest('.calc-bar, .bottom-nav')) return null;
        const own = el.getBoundingClientRect();
        return Math.min(own.bottom + 3, top) - Math.max(own.top - 3, 0) < 6 ? el.outerHTML.slice(0, 80) : null;
      });
      if (key !== null) hidden.push(key);
    }
    expect(hidden, `${viewport.width}`).toEqual([]);
    await page.context().close();
  }
});

test('a calculation becomes a product: its figures are carried once and never put in the address', async ({ page }) => {
  await open(page);
  await page.getByLabel(c.amountLabel).fill('12,50');
  await page.getByRole('button', { name: c.save }).click();
  await expect(page).toHaveURL(`${server.baseURL}/products/new`);
  await expect(page.getByLabel(f.purchaseAmountLabel)).toHaveValue('12,50');
  await expect(page.getByLabel(f.purchaseCurrencyLabel)).toHaveValue('USD');
  await expect(page.getByLabel(f.basisPerUnit)).toBeChecked();
  await expect(page.getByLabel(f.marginPercentLabel)).toHaveValue('30');
  await page.getByLabel(f.nameLabel).fill('Café');
  await page.getByLabel(f.quantityOnHandLabel).fill('4');
  await page.getByLabel(f.quantityPurchasedLabel).fill('4');
  await page.getByRole('button', { name: f.submitCreate }).click();
  await page.waitForURL(/\/products\/[0-9a-f-]{36}$/);
  await expect(page.locator('.product-summary')).toContainText('8.125');
  await open(page, '/products/new');
  await expect(page.getByLabel(f.purchaseAmountLabel)).toHaveValue('');
});

test('the navigation has only pages that exist, marks the current one, and is one landmark at a time', async ({ browser }) => {
  for (const [viewport, label, names] of [[PHONE, d.navigation.labelMobile, d.navigationShort], [{ width: 1280, height: 900 }, d.navigation.label, d.navigation]] as const) {
    const page = await (await browser.newContext({ viewport })).newPage();
    await open(page);
    const nav = page.getByRole('navigation').and(page.locator('.bottom-nav, .header-nav'));
    await expect(nav).toHaveCount(1); // the other one is hidden
    await expect(nav).toHaveAccessibleName(label);
    for (const [name, path] of [[names.products, '/products'], [names.rates, '/rates'], [names.calculator, '/']] as const) {
      await nav.getByRole('link', { name, exact: true }).click();
      await expect(page).toHaveURL(server.baseURL + path);
      await expect(nav.locator('[aria-current="page"]')).toHaveText(name);
      await expect(nav.locator('[aria-current="page"]')).toHaveCount(1);
    }
    await open(page, '/products/new');
    await expect(nav.locator('[aria-current]')).toHaveText(names.products);
    expect((await page.request.get(`${server.baseURL}/calculator`)).status()).toBe(200);
    await page.getByRole('contentinfo').getByRole('link').first().click();
    await expect(page).toHaveURL(`${server.baseURL}/privacy`);
    // Nothing of a later release is offered.
    const text = await page.locator('body').innerText();
    expect(text).not.toMatch(/iniciar sesión|crear cuenta|sin conexión|publicidad:/i);
    await page.context().close();
  }
});

test('light and dark: nothing serious for axe with a result, an error and a missing rate on the page', async ({ browser }) => {
  for (const colorScheme of ['light', 'dark'] as const) {
    const page = await (await browser.newContext({ viewport: PHONE, colorScheme })).newPage();
    const audit = async (what: string) => {
      const { violations } = await new AxeBuilder({ page }).analyze();
      expect(violations.filter(({ impact }) => impact === 'serious' || impact === 'critical').map(({ id }) => id), `${what}, ${colorScheme}`).toEqual([]);
      expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), what).toBeLessThanOrEqual(0);
    };
    await open(page);
    await page.getByText(c.moreLabel).click();
    await page.getByRole('button', { name: c.addExtra }).click();
    await page.getByLabel(c.amountLabel).fill('12,50');
    await audit('price');
    await page.getByLabel(c.amountLabel).fill('abc');
    await audit('error');
    await page.getByLabel(c.amountLabel).fill('5');
    await page.getByLabel(c.currencyLabel).selectOption('CAD');
    await audit('expired');
    await page.getByRole('button', { name: c.modeConvert }).click();
    await page.getByLabel(v.amountLabel, { exact: true }).fill('100');
    await audit('converter');
    for (const path of ['/rates', '/privacy', '/products', '/products/new', '/no-existe']) {
      await open(page, path);
      await audit(path);
    }
    await page.context().close();
  }
});

test('low bandwidth: the first visit is small, asks only this server and shows the rates without JavaScript', async ({ browser }) => {
  const context = await browser.newContext({ viewport: PHONE });
  const page = await context.newPage();
  const client = await context.newCDPSession(page);
  await client.send('Network.enable');
  let bytes = 0;
  client.on('Network.loadingFinished', ({ encodedDataLength }) => { bytes += encodedDataLength; });
  const hosts = new Set<string>();
  page.on('request', (request) => hosts.add(new URL(request.url()).hostname));
  await open(page);
  expect([...hosts]).toEqual(['127.0.0.1']);
  expect(bytes).toBeLessThan(260_000);
  evidence('firstVisitBytes', bytes);
  await context.close();
  const plain = await (await browser.newContext({ javaScriptEnabled: false })).newPage();
  await plain.goto(`${server.baseURL}/rates`);
  await expect(plain.locator('.rate-card[data-code="USD"]')).toContainText('500');
  await plain.context().close();
});
