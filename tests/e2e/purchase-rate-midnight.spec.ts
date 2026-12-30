/** Author: Roberto Martin — www.getconnection.us */
import { randomBytes } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, test, type Page } from '@playwright/test';
import { getDictionary } from '../../src/i18n';
import { havanaDay } from '../../src/i18n/havana-date';
import { startSimulator, type Simulator } from '../support/eltoque-simulator.mjs';
import { TestServer, closedLoopbackPort } from './support/harness';

/**
 * Milestone 2, remediation R2: a rate that can be used now is not for that reason the one of the purchase. What counts is the day in Havana that the
 * source gives the rate, never the day on which the page read it. The browser's clock crosses midnight for real; the server keeps its own.
 *
 * Rates: USD 500, a minute old; EUR 600, a day older; ZELLE 480, dated ten minutes before the last midnight in Havana; MXN has none. The provider does
 * not answer, so all of them are the last known ones. A second server reads fresh rates from the local simulator.
 */

const d = getDictionary();
const c = d.calculator;
const f = d.productForm;
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

/** The first minute of the Havana day after the one of `from`. */
function nextMidnight(from: number): number {
  let at = Math.ceil(from / MINUTE) * MINUTE;
  while (havanaDay(new Date(at)) === havanaDay(new Date(from))) at += MINUTE;
  return at;
}

const START = Date.now();
const TODAY = havanaDay(new Date(START));
const MIDNIGHT = nextMidnight(START);
const TOMORROW = havanaDay(new Date(MIDNIGHT));
const EVE = nextMidnight(START - DAY) - 10 * MINUTE;
const YESTERDAY = havanaDay(new Date(EVE));

let server: TestServer;
let fresh: TestServer;
let simulator: Simulator;

test.beforeAll(async () => {
  const seeded = async () => {
    server = await TestServer.create();
    const provider = { RATE_PROVIDER: 'eltoque', ELTOQUE_API_TOKEN: 'test-only-not-a-secret-midnight', ELTOQUE_BASE_URL: `https://127.0.0.1:${await closedLoopbackPort()}` } as const;
    await server.start({}, provider);
    await server.stop();
    server.seedEltoqueSnapshots([
      { code: 'USD', cupPerUnit: '500.00', ageSeconds: 60 },
      { code: 'EUR', cupPerUnit: '600.00', ageSeconds: DAY / 1000 },
    ]);
    server.seedEltoqueSnapshots([{ code: 'ZELLE', cupPerUnit: '480.00', ageSeconds: 0 }], new Date(EVE));
    await server.start({}, provider);
  };
  const live = async () => {
    fresh = await TestServer.create();
    const key = `test-only-not-a-secret-${randomBytes(12).toString('hex')}`;
    simulator = await startSimulator({ dir: join(fresh.dir, 'simulated-eltoque'), key });
    const keyFile = join(fresh.dir, 'eltoque.key');
    writeFileSync(keyFile, `${key}\n`, { mode: 0o600 });
    await fresh.start({}, { RATE_PROVIDER: 'eltoque', ELTOQUE_API_TOKEN_FILE: keyFile, ELTOQUE_BASE_URL: simulator.url, ELTOQUE_SIMULATED: 'true', NODE_EXTRA_CA_CERTS: simulator.cert });
    await expect.poll(async () => ((await (await fetch(`${fresh.baseURL}/api/rates`)).json()) as { data: { rates: { code: string; status: string }[] } }).data.rates.find((rate) => rate.code === 'USD')?.status).toBe('FRESH');
  };
  await Promise.all([seeded(), live()]);
});
test.afterAll(async () => {
  await simulator?.close();
  await Promise.all([server?.dispose(), fresh?.dispose()]);
});

const currency = (page: Page) => page.getByLabel(f.purchaseCurrencyLabel);
const date = (page: Page) => page.getByLabel(f.purchasedAtLabel);
const rate = (page: Page) => page.getByLabel(f.snapshotLabel);
const save = (page: Page) => page.getByRole('button', { name: f.submitCreate });
const correct = (page: Page) => page.getByRole('button', { name: f.submitCorrect });
const offer = (page: Page) => page.locator('.rate-offer');
const confirm = (page: Page, value: string) => page.getByRole('button', { name: f.rateOfferUse.replace('{0}', value) });

const open = async (page: Page, path: string, on = server) => {
  await page.goto(on.baseURL + path);
  await page.waitForLoadState('networkidle');
};
async function calculate(page: Page, code: string, personal?: string, on = server): Promise<void> {
  await open(page, '/', on);
  await page.getByLabel(c.amountLabel).fill('10');
  await page.getByLabel(c.currencyLabel).selectOption(code);
  if (personal !== undefined) await page.getByLabel(c.ownRateLabel.replace('{0}', code)).fill(personal);
}
async function toProduct(page: Page): Promise<void> {
  await page.getByRole('button', { name: c.save }).click();
  await expect(page.getByLabel(f.purchaseAmountLabel)).toHaveValue('10');
  await page.getByLabel(f.nameLabel).fill('Café');
  await page.getByLabel(f.quantityOnHandLabel).fill('2');
  await page.getByLabel(f.quantityPurchasedLabel).fill('2');
}
/** The browser's clock at `minutes` from the coming midnight in Havana. */
const clockAt = (page: Page, minutes: number) => page.clock.install({ time: MIDNIGHT + minutes * MINUTE });
const pass = (page: Page, minutes: number) => page.clock.fastForward(minutes * MINUTE);

type Purchase = { purchaseCurrency: string; purchasedAt: string; rateSnapshot: { cupPerUnit: string; source: string } | null; historicalBasisCup: string | null; version: number };
const purchaseAt = async (page: Page, path: string, on = server): Promise<Purchase> => ((await (await page.request.get(`${on.baseURL}/api${path}`)).json()) as { data: { valuation: { historical: Purchase } } }).data.valuation.historical;

/** What was saved, in the API and, with the origin that the server verified, on the page before and after a reload. In these tests elTOQUE has no MXN, so that one is always personal. */
async function expectSaved(page: Page, expected: { code: string; day: string; rate: string | null; basis: string; simulated?: true }, on = server): Promise<void> {
  await page.waitForURL(/\/products\/[0-9a-f-]{36}$/);
  const personal = expected.code === 'MXN';
  expect(await purchaseAt(page, new URL(page.url()).pathname, on)).toMatchObject({
    purchaseCurrency: expected.code, purchasedAt: expected.day, historicalBasisCup: expected.basis, rateSnapshot: expected.rate === null ? null : { cupPerUnit: expected.rate, source: personal ? 'personal' : 'eltoque', isMock: expected.simulated === true },
  });
  const block = page.locator('section.product-block--historical');
  for (let visit = 0; visit < 2; visit += 1) {
    if (expected.rate !== null) await expect(block).toContainText(expected.simulated ? d.rateSource.mock : personal ? d.rateSource.user : 'Fuente: elTOQUE');
    await expect(block).not.toContainText(expected.rate === null ? /Tasa (?!de ese día)|elTOQUE/ : personal ? /Tasa registrada|Tasa manual|elTOQUE/ : /Tasa registrada|Tasa manual|Tasa personal/);
    await page.reload();
  }
}
/** Nothing is sent without a rate, and the field says so. */
async function expectBlocked(page: Page, button = save(page)): Promise<void> {
  const url = page.url();
  await button.click();
  await expect(rate(page)).toHaveAttribute('aria-invalid', 'true');
  await expect(page).toHaveURL(url);
}
/** Every version of a purchase, as the database keeps it, oldest first. */
function versionsOf(path: string): Record<string, unknown>[] {
  const db = new DatabaseSync(join(server.dataDir, 'sacacuenta.sqlite'), { readOnly: true });
  try {
    return db.prepare('SELECT * FROM product_acquisition_versions WHERE product_id = ? ORDER BY version').all(path.split('/').at(-1) as string).map((row) => ({ ...row }));
  } finally {
    db.close();
  }
}
async function recorded(page: Page, purchaseCurrency: string, purchasedAt: string, cupPerUnit: string | null): Promise<string> {
  const created = await page.request.post(`${server.baseURL}/api/products`, {
    headers: { origin: server.baseURL },
    data: { name: 'Té', quantityOnHand: 2, marginPercent: '30', additionalCosts: [], acquisition: { purchaseAmount: '10', purchaseCurrency, amountBasis: 'PER_UNIT', quantityPurchased: 2, purchasedAt, ...(cupPerUnit === null ? {} : { rateSnapshot: { cupPerUnit } }) } },
  });
  const path = `/products/${((await created.json()) as { data: { id: string } }).data.id}`;
  await open(page, `${path}/edit/correct`);
  await page.getByLabel(f.reasonLabel).fill('Estaba mal anotado');
  return path;
}

test.describe('the source dates the rate, not the page', () => {
  test('from the calculator: a rate of another day is not recorded for a purchase of today until the reader confirms it', async ({ page }) => {
    await calculate(page, 'EUR');
    await toProduct(page);
    await expect(date(page)).toHaveValue(TODAY);
    await expect(rate(page)).toHaveValue('');
    await expectBlocked(page);
    await expect(offer(page)).toContainText('600');
    await expect(offer(page)).toContainText(d.rates.fallback);
    await expect(offer(page)).toContainText('elTOQUE');
    await confirm(page, '600').click();
    await expect(rate(page)).toHaveValue('600.00');
    await expect(page.locator('.rate-basis')).toContainText(f.rateOtherDay);
    await expect(page.getByText(f.calculationRateReplaced.replace('{0}', 'EUR'))).toHaveCount(0);
    await save(page).click();
    await expectSaved(page, { code: 'EUR', day: TODAY, rate: '600.00', basis: '12000' });
  });

  test('ten minutes before midnight is yesterday: it belongs to a purchase of yesterday and to no other', async ({ page }) => {
    await calculate(page, 'ZELLE');
    await toProduct(page);
    await expect(rate(page)).toHaveValue('');
    await date(page).fill(YESTERDAY);
    await expect(rate(page)).toHaveValue('480.00');
    await date(page).fill(TODAY);
    await expect(rate(page)).toHaveValue('');
    await date(page).fill(YESTERDAY);
    await save(page).click();
    await expectSaved(page, { code: 'ZELLE', day: YESTERDAY, rate: '480.00', basis: '9600' });
  });

  test('changing the currency and the date, in either order', async ({ page }) => {
    for (const order of ['currency first', 'date first']) {
      await calculate(page, 'USD');
      await toProduct(page);
      await expect(rate(page), order).toHaveValue('500.00');
      if (order === 'currency first') await currency(page).selectOption('ZELLE');
      else await date(page).fill(YESTERDAY);
      await expect(rate(page), order).toHaveValue('');
      if (order === 'currency first') await date(page).fill(YESTERDAY);
      else await currency(page).selectOption('ZELLE');
      await expect(rate(page), order).toHaveValue('480.00');
      await save(page).click();
      await expectSaved(page, { code: 'ZELLE', day: YESTERDAY, rate: '480.00', basis: '9600' });
    }
  });

  test('correcting a purchase to today or to another currency: the same rule, and the history stays', async ({ page }) => {
    const path = await recorded(page, 'ZELLE', '2026-01-15', '410');
    const [original] = versionsOf(path);
    await date(page).fill(TODAY);
    await expect(rate(page)).toHaveValue('');
    await expectBlocked(page, correct(page));
    expect(await purchaseAt(page, path)).toMatchObject({ purchasedAt: '2026-01-15', rateSnapshot: { cupPerUnit: '410' }, version: 1 });
    await confirm(page, '480').click();
    // A confirmation is for this currency and date only, and comes back with them; so does the recorded rate.
    await currency(page).selectOption('EUR');
    await expect(rate(page)).toHaveValue('');
    await currency(page).selectOption('ZELLE');
    await expect(rate(page)).toHaveValue('480.00');
    await expect(page.locator('.rate-basis')).toContainText(f.rateOtherDay);
    await date(page).fill('2026-01-15');
    await expect(rate(page)).toHaveValue('410');
    await expect(page.locator('.rate-basis')).toHaveCount(0);
    await date(page).fill(TODAY);
    await correct(page).click();
    await expectSaved(page, { code: 'ZELLE', day: TODAY, rate: '480.00', basis: '9600' });
    expect((await purchaseAt(page, path)).version).toBe(2);
    const versions = versionsOf(path);
    expect(versions).toHaveLength(2);
    expect(versions[0]).toEqual(original);
    expect(Object.values(versions[0] ?? {})).toEqual(expect.arrayContaining(['410', '2026-01-15']));
  });
});

test.describe('across midnight in Havana', () => {
  test('a personal rate written after midnight, in a calculator open since before, is of the new day', async ({ page }) => {
    await clockAt(page, -10);
    await calculate(page, 'MXN');
    await pass(page, 20);
    await page.getByLabel(c.ownRateLabel.replace('{0}', 'MXN')).fill('25');
    await toProduct(page);
    await expect(date(page)).toHaveValue(TOMORROW);
    await expect(rate(page)).toHaveValue('25');
    await save(page).click();
    await expectSaved(page, { code: 'MXN', day: TOMORROW, rate: '25', basis: '500' });
  });

  test('one written before midnight and saved after it is of the day before: it has to be confirmed', async ({ page }) => {
    await clockAt(page, -10);
    await calculate(page, 'MXN', '25');
    await pass(page, 20);
    await toProduct(page);
    await expect(date(page)).toHaveValue(TOMORROW);
    await expect(rate(page)).toHaveValue('');
    await expectBlocked(page);
    await expect(offer(page)).toContainText(d.rateSource.user);
    await expect(offer(page)).toContainText('23:50');
    await date(page).fill(TODAY);
    await expect(rate(page)).toHaveValue('25');
    await date(page).fill(TOMORROW);
    await confirm(page, '25').click();
    await save(page).click();
    await expectSaved(page, { code: 'MXN', day: TOMORROW, rate: '25', basis: '500' });
  });

  test('written and saved before midnight: nothing to confirm', async ({ page }) => {
    await clockAt(page, -10);
    await calculate(page, 'MXN', '25');
    await pass(page, 5);
    await toProduct(page);
    await expect(date(page)).toHaveValue(TODAY);
    await save(page).click();
    await expectSaved(page, { code: 'MXN', day: TODAY, rate: '25', basis: '500' });
  });

  test('a rate of the site in a calculator left open overnight is the one of its own day', async ({ page }) => {
    await clockAt(page, -10);
    await calculate(page, 'USD');
    await pass(page, 8 * 60);
    await toProduct(page);
    await expect(date(page)).toHaveValue(TOMORROW);
    await expect(rate(page)).toHaveValue('');
    await expectBlocked(page);
    await expect(confirm(page, '500')).toBeVisible();
    await date(page).fill(TODAY);
    await expect(rate(page)).toHaveValue('500.00');
    await save(page).click();
    await expectSaved(page, { code: 'USD', day: TODAY, rate: '500.00', basis: '10000' });
  });

  test('a product form left open overnight asks when the purchase moves to the new day', async ({ page }) => {
    await clockAt(page, -10);
    await calculate(page, 'USD');
    await toProduct(page);
    await expect(rate(page)).toHaveValue('500.00');
    await pass(page, 20);
    await date(page).fill(TOMORROW);
    await expect(rate(page)).toHaveValue('');
    await confirm(page, '500').click();
    await save(page).click();
    await expectSaved(page, { code: 'USD', day: TOMORROW, rate: '500.00', basis: '10000' });
  });

  test('control: a purchase in CUP has the new day and no rate', async ({ page }) => {
    await clockAt(page, -10);
    await calculate(page, 'CUP');
    await pass(page, 20);
    await toProduct(page);
    await expect(date(page)).toHaveValue(TOMORROW);
    await save(page).click();
    await expectSaved(page, { code: 'CUP', day: TOMORROW, rate: null, basis: '20' });
  });

  test('a fresh rate of the provider fills itself in for its own day and not after midnight', async ({ page, browser }) => {
    await calculate(page, 'USD', undefined, fresh);
    await toProduct(page);
    await expect(rate(page)).toHaveValue('501');
    await save(page).click();
    await expectSaved(page, { code: 'USD', day: TODAY, rate: '501', basis: '10020', simulated: true }, fresh);
    const context = await browser.newContext();
    const late = await context.newPage();
    await clockAt(late, 10);
    await calculate(late, 'USD', undefined, fresh);
    await toProduct(late);
    await expect(date(late)).toHaveValue(TOMORROW);
    await expect(rate(late)).toHaveValue('');
    await confirm(late, '501').click();
    await save(late).click();
    await expectSaved(late, { code: 'USD', day: TOMORROW, rate: '501', basis: '10020', simulated: true }, fresh);
    await context.close();
  });
});
