/** Author: Roberto Martin — www.getconnection.us */
import { randomBytes } from 'node:crypto';
import { connect } from 'node:net';
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { getDictionary } from '../../src/i18n';
import { TestServer, closedLoopbackPort, evidence, type ProviderEnv } from './support/harness';

/**
 * Provider-outage scenario, in real Chromium against the built application
 * running as it does in production (`server.js`, NODE_ENV=production): provider `eltoque` configured with a visibly fake
 * test-only token and an `https://` base URL on a CLOSED loopback port, so the provider is unreachable; `eltoque` snapshots with
 * aged observation times are seeded in the temporary database. The UI must then show the STALE / EXPIRED messaging with age and
 * keep the canonical attribution `Fuente: elTOQUE · Tasas referenciales` (only `elTOQUE` linked) for the provider snapshots it
 * shows, on `/rates`, `/calculator` and product detail, and none for the user-typed acquisition snapshot of the product.
 * No external network (every browser request goes to 127.0.0.1; the attribution link is never followed), no committed TLS
 * key, no change to the HTTPS requirement or to production behavior.
 */

const d = getDictionary();
const f = d.productForm;
const p = d.products;
const c = d.calculator;
const CANONICAL_TEXT = 'Fuente: elTOQUE · Tasas referenciales';
const CANONICAL_URL = 'https://eltoque.com/tasas-de-cambio-cuba';
const HOUR = 3600;
const DAY = 86400;
/** Visibly fake, test-only value (E-SEC-3): not a credential, never valid anywhere. */
const FAKE_TOKEN = `test-only-not-a-secret-${randomBytes(18).toString('base64url')}`;

test.describe.configure({ mode: 'serial' });

let server: TestServer;
let provider: ProviderEnv;
let page: Page;
let productPaths: { usd: string; eur: string };
const requestedHosts = new Set<string>();

test.beforeAll(async ({ browser }) => {
  server = await TestServer.create();
  const port = await closedLoopbackPort();
  provider = { RATE_PROVIDER: 'eltoque', ELTOQUE_API_TOKEN: FAKE_TOKEN, ELTOQUE_BASE_URL: `https://127.0.0.1:${port}` };
  expect(server.validateConfig({}, provider), 'the outage environment passes the real configuration gate (as NODE_ENV=test)').toBe(0);
  page = await (await browser.newContext()).newPage();
  page.on('request', (request) => requestedHosts.add(new URL(request.url()).hostname));
  await server.start({}, provider);
});

test.afterAll(async () => {
  await page?.context().close();
  await server?.dispose();
});

const attributionIn = (scope: ReturnType<Page['locator']>) => scope.getByText(CANONICAL_TEXT);
const eltoqueLinks = (scope: ReturnType<Page['locator']>) => scope.locator(`a[href="${CANONICAL_URL}"]`);

test('network isolation: the configured provider endpoint is a closed HTTPS loopback port and refuses connections', async () => {
  const url = new URL(provider.ELTOQUE_BASE_URL);
  expect(url.protocol).toBe('https:'); // the HTTPS requirement is unchanged
  expect(url.hostname).toBe('127.0.0.1');
  const refused = await new Promise<string>((resolve) => {
    const socket = connect({ host: url.hostname, port: Number(url.port) });
    socket.once('error', (error: NodeJS.ErrnoException) => resolve(error.code ?? 'error'));
    socket.once('connect', () => {
      socket.destroy();
      resolve('connected');
    });
  });
  expect(refused).toBe('ECONNREFUSED');
  evidence('outageEndpoint', { baseUrl: provider.ELTOQUE_BASE_URL, connect: refused, tokenIsTestOnly: FAKE_TOKEN.startsWith('test-only-not-a-secret-') });
});

test('before any snapshot exists the unreachable provider leaves every rate UNAVAILABLE and unattributed; create two products through the UI', async () => {
  await page.goto(`${server.baseURL}/rates`);
  await expect(page.getByText(d.rates.emptyTitle)).toBeVisible();
  await expect(page.locator('.rate-card[data-status="UNAVAILABLE"]')).toHaveCount(await page.locator('.rate-card').count());
  await page.goto(`${server.baseURL}/`);
  await expect(page.getByText(d.rates.noticeNone)).toBeVisible();
  await expect(page.getByText(CANONICAL_TEXT)).toHaveCount(0);

  const created: string[] = [];
  for (const [name, currency] of [['Arroz outage', 'USD'], ['Aceite outage', 'EUR']] as const) {
    await page.goto(`${server.baseURL}/products/new`);
    await page.getByLabel(f.nameLabel).fill(name);
    await page.getByLabel(f.quantityOnHandLabel).fill('5');
    await page.getByLabel(f.purchaseAmountLabel).fill('100');
    await page.getByLabel(f.purchaseCurrencyLabel).selectOption(currency);
    await page.getByLabel(f.basisPerLot).check();
    await page.getByLabel(f.quantityPurchasedLabel).fill('2');
    await page.getByLabel(f.purchasedAtLabel).fill('2026-01-15');
    await page.getByLabel(f.snapshotLabel).fill('700,00');
    await page.getByLabel(f.marginPercentLabel).fill('30');
    const response = page.waitForResponse((r) => r.url().endsWith('/api/products') && r.request().method() === 'POST');
    await page.getByRole('button', { name: f.submitCreate }).click();
    expect((await response).status()).toBe(201);
    await page.waitForURL(/\/products\/[0-9a-f-]{36}$/);
    created.push(new URL(page.url()).pathname);
  }
  productPaths = { usd: created[0] as string, eur: created[1] as string };
});

test('seed aged eltoque snapshots (USD 7 h = STALE, EUR 3 days = EXPIRED) and restart the isolated server with the provider still unreachable', async () => {
  await server.stop();
  server.seedEltoqueSnapshots([
    { code: 'USD', cupPerUnit: '710.00', ageSeconds: 7 * HOUR + 120 },
    { code: 'EUR', cupPerUnit: '810.00', ageSeconds: 3 * DAY + 120 },
  ]);
  await server.start({}, provider);
});

test('/rates: STALE and EXPIRED states with their age, attribution beside the provider rates only', async () => {
  await page.goto(`${server.baseURL}/rates`);
  const usd = page.locator('.rate-card[data-code="USD"]');
  const eur = page.locator('.rate-card[data-code="EUR"]');
  const cad = page.locator('.rate-card[data-code="CAD"]');

  await expect(usd.locator('.tag')).toHaveText(`${d.rateStatus.STALE}, ${d.rates.ageHours.replace('{0}', '7')}`);
  await expect(usd).toContainText('710');
  await expect(page.getByText(d.rates.noticeStale.replace('{0}', 'USD'))).toBeVisible();
  await expect(eltoqueLinks(usd)).toHaveText('elTOQUE');
  await expect(usd.locator('a')).toHaveCount(1);

  await expect(eur.locator('.tag')).toHaveText(`${d.rateStatus.EXPIRED}, ${d.rates.ageDays.replace('{0}', '3')}`);
  await expect(page.getByText(d.rates.noticeExpired.replace('{0}', 'EUR'))).toBeVisible();
  await expect(eltoqueLinks(eur)).toHaveText('elTOQUE');

  // A code with no snapshot is UNAVAILABLE: nothing to attribute.
  await expect(cad).toHaveAttribute('data-status', 'UNAVAILABLE');
  await expect(cad).not.toContainText('elTOQUE');
  // Each row links its source; the whole sentence is once, under the table.
  await expect(attributionIn(page.locator('.rates__footnote'))).toHaveCount(1);
  evidence('rates', { usd: await usd.innerText(), eur: await eur.innerText(), attributions: 1 });
});

test('/calculator: STALE rate keeps the attribution and its state; EXPIRED rate gives no price but keeps its provenance', async () => {
  await page.goto(`${server.baseURL}/calculator`);
  await page.getByLabel(c.amountLabel, { exact: true }).fill('100');
  await page.getByLabel(c.marginPercentLabel).fill('30');
  const result = page.locator('section.calc-result');

  await page.getByLabel(c.currencyLabel, { exact: true }).selectOption('USD');
  const usdRow = result.locator('li.calc-rate[data-code="USD"]');
  await expect(usdRow.locator('.tag')).toHaveAttribute('data-status', 'STALE');
  await expect(attributionIn(usdRow)).toHaveCount(1);
  await expect(eltoqueLinks(usdRow)).toHaveText('elTOQUE');
  await expect(result.locator('dl.calc-figures')).toHaveCount(1); // STALE still prices (existing behavior)

  await page.getByLabel(c.currencyLabel, { exact: true }).selectOption('EUR');
  const eurRow = result.locator('li.calc-rate[data-code="EUR"]');
  await expect(eurRow.locator('.tag')).toHaveAttribute('data-status', 'EXPIRED');
  await expect(result).toContainText(c.ratesExpired.replace('{0}', 'EUR'));
  await expect(result.locator('dl.calc-figures')).toHaveCount(0); // EXPIRED gives no price (existing behavior)
  await expect(attributionIn(eurRow)).toHaveCount(1);
  await expect(eltoqueLinks(eurRow)).toHaveText('elTOQUE');

  // A rate that is not from the provider carries none: CUP needs no rate at all.
  await page.getByLabel(c.currencyLabel, { exact: true }).selectOption('CUP');
  await expect(page.getByText(CANONICAL_TEXT)).toHaveCount(0);
});

test('product detail: the provider rate (STALE / EXPIRED) is attributed; the user-typed acquisition snapshot never is', async () => {
  await page.goto(`${server.baseURL}${productPaths.usd}`);
  const historical = page.locator('section.product-block--historical');
  const current = page.locator('section.product-block--current');
  await expect(current.locator('.product-rate', { hasText: 'USD' }).locator('.tag')).toHaveAttribute('data-status', 'STALE');
  await expect(attributionIn(current)).toHaveCount(1);
  await expect(eltoqueLinks(current)).toHaveText('elTOQUE');
  await expect(historical).toContainText('700'); // the user-typed value is shown, as a user snapshot
  await expect(historical).not.toContainText('elTOQUE');
  await expect(historical).not.toContainText('Tasas referenciales');
  await expect(historical.locator('a')).toHaveCount(0);

  await page.goto(`${server.baseURL}${productPaths.eur}`);
  await expect(page.locator('section.product-block--current .product-rate', { hasText: 'EUR' }).locator('.tag')).toHaveAttribute('data-status', 'EXPIRED');
  await expect(page.locator('section.product-block--current')).toContainText(p.statusExpired.replace('{0}', 'EUR'));
  await expect(attributionIn(page.locator('section.product-block--current'))).toHaveCount(1);
  await expect(page.locator('section.product-block--historical')).not.toContainText('elTOQUE');
});

test('axe: 0 serious and 0 critical violations on the pages that now carry the attribution link (320 and 1024 px)', async () => {
  for (const width of [320, 1024]) {
    await page.setViewportSize({ width, height: 800 });
    for (const path of ['/', '/calculator', '/rates', productPaths.usd, productPaths.eur]) {
      await page.goto(`${server.baseURL}${path}`);
      if (path === '/' || path === '/calculator') {
        await page.getByLabel(c.amountLabel, { exact: true }).fill('100');
        await page.getByLabel(c.marginPercentLabel).fill('30');
      }
      await expect(page.getByText(CANONICAL_TEXT).first()).toBeVisible();
      const results = await new AxeBuilder({ page }).analyze();
      const blocking = results.violations.filter((violation) => violation.impact === 'serious' || violation.impact === 'critical');
      expect(blocking.map((violation) => `${violation.id} (${violation.impact}) on ${path} at ${width}px`)).toEqual([]);
    }
  }
});

test('no external network and no secret exposure: only loopback was requested, the fake token appears nowhere in the UI or the server log', async () => {
  expect([...requestedHosts].sort()).toEqual(['127.0.0.1']); // the attribution link is rendered, never followed
  for (const path of ['/', '/calculator', '/rates', productPaths.usd, productPaths.eur]) {
    const html = await (await page.request.get(`${server.baseURL}${path}`)).text();
    expect(html).not.toContain(FAKE_TOKEN);
  }
  const log = server.logText();
  expect(log).not.toContain(FAKE_TOKEN);
  expect(log).not.toContain('tasas.eltoque.com'); // the default (real) host was never configured or contacted
  expect(server.validateConfig({}, provider)).toBe(0);
  evidence('isolation', { requestedHosts: [...requestedHosts], configuredBaseUrl: provider.ELTOQUE_BASE_URL, realHostConfigured: false });
});
