/** Author: Roberto Martin — www.getconnection.us */
import { MODE } from '../../src/app/admin/rates/logic';
import { randomBytes, randomUUID, scryptSync } from 'node:crypto';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, test, type Page } from '@playwright/test';
import { getDictionary } from '../../src/i18n';
import { formatScryptPhc } from '../../src/server/config/admin';
import { TestServer, closedLoopbackPort } from './support/harness';

/**
 * Manual rates while elTOQUE does not answer (1.0.2), in real Chromium against the built application: the rates page, the calculator and
 * the product page must show the same value, source and age, and the calculated price must use that value.
 * Rates with past dates are written to the temporary database; recent ones are saved and revoked with the admin page.
 */

const d = getDictionary();
const c = d.calculator;
const f = d.productForm;
const HOUR = 3600;
const DAY = 86400;
const PASSWORD = `test-only-${randomBytes(12).toString('hex')}`;

test.describe.configure({ mode: 'serial' });

let server: TestServer;
let page: Page;
let admin: Page;
const product: Record<string, string> = {};

test.beforeAll(async ({ browser }) => {
  server = await TestServer.create();
  const provider = { RATE_PROVIDER: 'eltoque', ELTOQUE_API_TOKEN: `test-only-not-a-secret-${randomBytes(18).toString('base64url')}`, ELTOQUE_BASE_URL: `https://127.0.0.1:${await closedLoopbackPort()}` } as const;
  const salt = randomBytes(16);
  const hash = scryptSync(PASSWORD, salt, 32, { N: 2 ** 17, r: 8, p: 1, maxmem: 2 ** 28 + 2 ** 20 });
  await server.start({}, provider, { ADMIN_USERNAME: 'operator', ADMIN_PASSWORD_HASH: formatScryptPhc({ log2N: 17, r: 8, p: 1, salt, hash }) });
  page = await (await browser.newContext()).newPage();
  admin = await (await browser.newContext()).newPage();
});
test.afterAll(async () => {
  await page?.context().close();
  await admin?.context().close();
  await server?.dispose();
});

function seedManual(code: string, mode: 'OVERRIDE' | 'FALLBACK', cupPerUnit: string, ageSeconds: number, endsInSeconds: number | null = null): void {
  const at = (seconds: number) => new Date(Date.now() + seconds * 1000).toISOString();
  const db = new DatabaseSync(join(server.dataDir, 'sacacuenta.sqlite'), { timeout: 5000 });
  try {
    db.prepare("INSERT INTO manual_rates (id, code, cup_per_unit, mode, reason, created_by, created_at, expires_at) VALUES (?, ?, ?, ?, 'e2e', 'admin:operator', ?, ?)")
      .run(randomUUID(), code, cupPerUnit, mode, at(-ageSeconds), endsInSeconds === null ? null : at(endsInSeconds));
  } finally {
    db.close();
  }
}

type Shown = { status: keyof typeof d.rateStatus; value: string; age: string | RegExp; manual: boolean; fallback: boolean; price: string | null };

/** The same rate on every page that shows it, for a cost of 100 units and a 30 % margin. */
async function expectEverywhere(code: string, shown: Shown): Promise<void> {
  const check = async (row: ReturnType<Page['locator']>, links: number) => {
    await expect(row).toContainText(shown.value);
    const tag = row.locator('.tag[data-status]');
    await expect(tag).toHaveAttribute('data-status', shown.status);
    await expect(tag).toHaveText(shown.age);
    await expect(row.locator('a')).toHaveCount(shown.manual ? 0 : links);
    // The words for a manual rate say whether it is the one in use or a backup.
    await expect(row.getByText(d.rateSource.manual, { exact: false })).toHaveCount(shown.manual ? 1 : 0);
    await expect(row.getByText(d.rateFallback.manual, { exact: false })).toHaveCount(shown.manual && shown.fallback ? 1 : 0);
    await expect(row.getByText(d.rates.fallback, { exact: false })).toHaveCount(!shown.manual && shown.fallback ? 1 : 0);
  };
  await page.goto(`${server.baseURL}/rates`);
  await check(page.locator(`.rate-card[data-code="${code}"]`), 1);

  for (const path of ['/', '/calculator']) {
    await page.goto(server.baseURL + path);
    await page.getByLabel(c.amountLabel).fill('100');
    await page.getByLabel(c.currencyLabel).selectOption(code);
    const result = page.locator('section.calc-result');
    await check(result.locator(`.calc-rate[data-code="${code}"]`), 1);
    if (shown.price === null) await expect(result.locator('dl.calc-figures')).toHaveCount(0);
    else await expect(result.locator('.calc-figures__total')).toContainText(shown.price);
  }

  await page.goto(server.baseURL + product[code]);
  const current = page.locator('section.product-block--current');
  await check(current.locator(`.product-rate[data-code="${code}"]`), 1);
  if (shown.price === null) await expect(current).toContainText(d.products.statusExpired.replace('{0}', code));
  else await expect(page.locator('.product-summary')).toContainText(shown.price);
}

async function addManual(code: string, mode: string, value: string): Promise<void> {
  await admin.getByLabel('Código').fill(code);
  await admin.getByLabel('Modo').selectOption(mode);
  await admin.getByLabel('CUP por unidad').fill(value);
  await admin.getByLabel('Motivo').fill('e2e');
  await admin.getByRole('button', { name: 'Crear' }).click();
  await expect(admin.locator('.admin-rates__list li', { hasText: `${code} · ${MODE[mode]} · ${value}` })).toHaveCount(1);
}

test('prepare: one product per currency, and rates with past dates', async () => {
  for (const code of ['USD', 'EUR', 'CAD', 'MXN']) {
    await page.goto(`${server.baseURL}/products/new`);
    await page.getByLabel(f.nameLabel).fill(`Producto ${code}`);
    await page.getByLabel(f.quantityOnHandLabel).fill('1');
    await page.getByLabel(f.purchaseAmountLabel).fill('100');
    await page.getByLabel(f.purchaseCurrencyLabel).selectOption(code);
    await page.getByLabel(f.basisPerLot).check();
    await page.getByLabel(f.quantityPurchasedLabel).fill('1');
    await page.getByLabel(f.purchasedAtLabel).fill('2026-01-15');
    await page.getByLabel(f.marginPercentLabel).fill('30');
    await page.getByRole('button', { name: f.submitCreate }).click();
    await page.waitForURL(/\/products\/[0-9a-f-]{36}$/);
    product[code] = new URL(page.url()).pathname;
  }
  server.seedEltoqueSnapshots([
    { code: 'USD', cupPerUnit: '710.00', ageSeconds: 7 * HOUR + 120 },
    { code: 'EUR', cupPerUnit: '810.00', ageSeconds: 3 * DAY + 120 },
    { code: 'CAD', cupPerUnit: '500.00', ageSeconds: 7 * HOUR + 120 },
  ]);
  seedManual('USD', 'FALLBACK', '690.00', 7 * DAY + 120);
  seedManual('EUR', 'FALLBACK', '790.00', 7 * DAY + 120);
  seedManual('CAD', 'OVERRIDE', '480.00', 30 * DAY + 120);
  seedManual('MXN', 'FALLBACK', '40.00', 30 * DAY + 120);
});

test('a usable elTOQUE rate is not replaced by an older manual fallback', async () => {
  await expectEverywhere('USD', { status: 'STALE', value: '710', age: `${d.rateStatus.STALE}, hace 7 h`, manual: false, fallback: true, price: '92.300' });
});

test('an expired elTOQUE rate gives way to the valid manual fallback, although it is older', async () => {
  await expectEverywhere('EUR', { status: 'STALE', value: '790', age: `${d.rateStatus.STALE}, hace 7 días`, manual: true, fallback: true, price: '102.700' });
});

test('a 30-day-old override and a fallback with no automatic rate still give prices', async () => {
  await expectEverywhere('CAD', { status: 'STALE', value: '480', age: `${d.rateStatus.STALE}, hace 30 días`, manual: true, fallback: false, price: '62.400' });
  await expectEverywhere('MXN', { status: 'STALE', value: '40', age: `${d.rateStatus.STALE}, hace 30 días`, manual: true, fallback: true, price: '5.200' });
});

test('admin page: a fallback saved now replaces an old elTOQUE rate; revoking takes effect on the next page', async () => {
  await admin.goto(`${server.baseURL}/admin/login`);
  await admin.getByLabel('Usuario').fill('operator');
  await admin.getByLabel('Contraseña').fill(PASSWORD);
  await admin.getByRole('button', { name: 'Entrar' }).click();
  await expect(admin.getByText('Si lo dejas vacío, la tasa vale hasta que la revoques')).toBeVisible();
  await expect(admin.locator('#rate-expires')).toHaveAttribute('aria-describedby', 'rate-expires-help');

  await addManual('USD', 'FALLBACK', '695');
  // F1: entered now, so its own age is what the page says; the note says that it is a backup.
  await expect(admin.locator('tr[data-code="USD"]')).toContainText(/Reciente\s*Vigente\s*Manual\s*Respaldo manual/);
  await expectEverywhere('USD', { status: 'FRESH', value: '695', age: /^Puesta hace/, manual: true, fallback: true, price: '90.350' });

  const old = admin.locator('.admin-rates__list li', { hasText: 'EUR · Respaldo · 790.00' });
  await old.getByRole('button', { name: 'Revocar' }).click();
  await expect(old).toHaveCount(0);
  await expectEverywhere('EUR', { status: 'EXPIRED', value: '810', age: `${d.rateStatus.EXPIRED}, hace 3 días`, manual: false, fallback: true, price: null });
});

test('a manual rate with an end date stops being used when it arrives', async () => {
  seedManual('EUR', 'FALLBACK', '795.00', DAY + 120, 8);
  const card = page.locator('.rate-card[data-code="EUR"]');
  await page.goto(`${server.baseURL}/rates`);
  await expect(card).toContainText('795');
  await expect.poll(async () => { await page.reload(); return card.innerText(); }, { timeout: 20_000 }).toContain('810');
  await expect(card.locator('.tag')).toHaveAttribute('data-status', 'EXPIRED');
});
