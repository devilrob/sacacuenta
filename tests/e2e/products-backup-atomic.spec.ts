/** Author: Roberto Martin — www.getconnection.us */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, test, type Browser, type Page } from '@playwright/test';
import { getDictionary } from '../../src/i18n';
import { TestServer } from './support/harness';

/**
 * Milestone 3, remediation R2: a copy larger than one plain request comes in whole or not at all. In real Chromium against the built application, each
 * case compares every row of the database, not only what the screen says. Up to `319e0cb` such a copy was brought in parts, and a fault in a later part
 * left the products of the earlier ones already replaced.
 */

const b = getDictionary().backup;

test.describe.configure({ mode: 'default' });
let server: TestServer;
test.beforeAll(async () => {
  server = await TestServer.create();
  await server.start();
});
test.afterAll(async () => {
  await server?.dispose();
});

type Product = Record<string, unknown> & { id: string; name: string; quantityOnHand: number; purchases: Record<string, unknown>[] };
type File = Record<string, unknown> & { products: Product[] };

const TABLES = ['products', 'product_acquisition_versions', 'product_additional_costs'] as const;
const withDatabase = <T>(work: (db: DatabaseSync) => T): T => {
  const db = new DatabaseSync(join(server.dataDir, 'sacacuenta.sqlite'));
  try {
    return work(db);
  } finally {
    db.close();
  }
};
type Row = Record<string, unknown> & { id: string };
const everyRow = (): Row[][] => withDatabase((db) => TABLES.map((table) => db.prepare(`SELECT * FROM ${table} ORDER BY id`).all().map((row) => ({ ...row }) as Row)));
/** What is different now, table by table: how many rows are new or gone, and the old and new value of each field that changed. */
const changesSince = (before: Row[][]) => {
  const now = everyRow();
  return TABLES.flatMap((table, index) => {
    const [old, rows] = [new Map((before[index] ?? []).map((row) => [row.id, row])), now[index] ?? []];
    const added = rows.filter(({ id }) => !old.has(id)).length;
    const gone = old.size - (rows.length - added);
    const changed = rows.flatMap((row) => Object.keys(row).filter((key) => old.has(row.id) && old.get(row.id)?.[key] !== row[key]).map((key) => `${String(row['name'] ?? row.id)}: ${key} ${String(old.get(row.id)?.[key])} -> ${String(row[key])}`));
    return [...(added === 0 ? [] : [`${table}: ${added} new`]), ...(gone === 0 ? [] : [`${table}: ${gone} gone`]), ...changed];
  });
};

/** A visitor with one product: two purchases, a correction, an extra and its own profit settings. */
async function merchant(browser: Browser): Promise<{ page: Page; file: File }> {
  const page = await (await browser.newContext()).newPage();
  const post = async (path: string, data: unknown): Promise<{ id: string }> => {
    const response = await page.request.post(`${server.baseURL}/api/products${path}`, { headers: { origin: server.baseURL }, data });
    expect(response.ok(), await response.text()).toBe(true);
    return ((await response.json()) as { data: { id: string } }).data;
  };
  const bought = (purchaseAmount: string, quantityPurchased: number, purchasedAt: string) => ({ purchaseAmount, purchaseCurrency: 'USD', amountBasis: 'PER_UNIT', quantityPurchased, purchasedAt, rateSnapshot: { cupPerUnit: '410', personal: true } });
  const { id } = await post('', { name: 'Café', quantityOnHand: 3, marginMode: 'MARGIN_ON_PRICE', marginPercent: '20', additionalCosts: [{ label: 'Flete', amount: '5', currency: 'CUP', basis: 'PER_UNIT' }], acquisition: bought('10', 3, '2026-01-10') });
  await post(`/${id}/corrections`, { reason: 'Era 11', acquisition: bought('11', 3, '2026-01-10') });
  await post(`/${id}/purchases`, { acquisition: bought('12', 4, '2026-01-20'), seen: { version: 2, quantityOnHand: 3 } });
  return { page, file: (await (await page.request.get(`${server.baseURL}/api/products/backup`)).json()) as File };
}

let ids = 0;
/** The copy of the visitor with another quantity for their product, and 700 more; over a megabyte in all. */
function large(file: File, count = 700): File {
  const own = file.products[0] as Product;
  const more = Array.from({ length: count }, (_, index) => ({ ...own, id: `00000000-0000-4000-8000-${(ids += 1).toString(16).padStart(12, '0')}`, name: `Producto ${index}`, notes: 'n'.repeat(1900) }));
  const result = { ...file, products: [{ ...own, quantityOnHand: 99 }, ...more] };
  expect(JSON.stringify(result).length).toBeGreaterThan(1_500_000);
  return result;
}

/** Does all that a visitor can do to bring the file with its replacements, as far as the screen lets them. */
async function bringEverything(page: Page, file: File): Promise<void> {
  await page.goto(`${server.baseURL}/products/backup`);
  await page.getByLabel(b.fileLabel).setInputFiles({ name: 'sacacuenta-copia.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(file)) });
  const alert = page.locator('.notice--bad[role="alert"]');
  const preview = page.getByRole('heading', { name: b.previewTitle });
  await expect(alert.or(preview)).toBeVisible();
  if (await alert.isVisible()) return;
  await page.getByLabel(b.useCopy).check();
  await page.locator('.backup-panel .notice--bad .choice__input').check();
  await page.locator('.product-actions .button--solid-danger').click();
  await expect(alert.or(page.getByRole('heading', { name: b.doneTitle }))).toBeVisible({ timeout: 30_000 });
}

test('an invalid large copy, with the fault at its end, changes nothing', async ({ browser }) => {
  const { page, file } = await merchant(browser);
  const damaged = large(file);
  damaged.products.push({ ...(damaged.products[0] as Product), quantityOnHand: 77 }); // the same product twice, far apart
  const before = everyRow();
  await bringEverything(page, damaged);
  expect(changesSince(before)).toEqual([]);
  await expect(page.locator('.notice--bad')).toContainText(b.invalid);
  await expect(page.locator('.notice--bad')).toContainText(b.nothingChanged);
  await page.context().close();
});

test('a failure while writing the last product takes back all the others', async ({ browser }) => {
  const { page, file } = await merchant(browser);
  const copy = large(file);
  copy.products.push({ ...(copy.products[1] as Product), id: '00000000-0000-4000-8000-0000000fffff', name: 'No se puede escribir' });
  withDatabase((db) => db.exec("CREATE TRIGGER test_failure BEFORE INSERT ON products WHEN NEW.name = 'No se puede escribir' BEGIN SELECT RAISE(ABORT, 'test'); END"));
  const before = everyRow();
  await bringEverything(page, copy);
  withDatabase((db) => db.exec('DROP TRIGGER test_failure'));
  expect(changesSince(before)).toEqual([]);
  await expect(page.locator('.notice--bad')).toContainText(b.error);
  await expect(page.locator('.notice--bad')).toContainText(b.nothingChanged);
  // And with the problem gone, the same copy comes in.
  await bringEverything(page, copy);
  await expect(page.getByText(b.addedMany.replace('{0}', '701'))).toBeVisible();
  await page.context().close();
});

test('a valid large copy comes in whole, with its confirmed replacement; the replaced history stays, and again adds nothing', async ({ browser }) => {
  const { page, file } = await merchant(browser);
  const copy = large(file);
  copy.products.push({ ...(copy.products[1] as Product), id: '00000000-0000-4000-8000-0000000eeeee' }); // two different products can have one name
  const [, versions = []] = everyRow();
  await bringEverything(page, copy);
  await expect(page.getByText(b.addedMany.replace('{0}', '701'))).toBeVisible();
  await expect(page.getByText(b.replacedOne)).toBeVisible();
  const byId = (products: readonly Product[]) => products.toSorted((x, y) => (x.id < y.id ? -1 : 1));
  const now = (await (await page.request.get(`${server.baseURL}/api/products/backup`)).json()) as File;
  expect(byId(now.products)).toEqual(byId(copy.products));
  const kept = new Map((everyRow()[1] ?? []).map((row) => [row.id, row]));
  for (const version of versions) expect(kept.get(version.id)).toEqual(version);

  const after = everyRow();
  await page.goto(`${server.baseURL}/products/backup`);
  await page.getByLabel(b.fileLabel).setInputFiles({ name: 'sacacuenta-copia.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(copy)) });
  await expect(page.getByText(b.nothingToAdd)).toBeVisible();
  expect(changesSince(after)).toEqual([]);
  await page.context().close();
});

test('a product that changes between the preview and the import stops all of it', async ({ browser }) => {
  const { page, file } = await merchant(browser);
  const own = ((await (await page.request.get(`${server.baseURL}/api/products`)).json()) as { data: { id: string }[] }).data[0] as { id: string };
  await page.goto(`${server.baseURL}/products/backup`);
  await page.getByLabel(b.fileLabel).setInputFiles({ name: 'sacacuenta-copia.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(large(file))) });
  await page.getByLabel(b.useCopy).check();
  await page.locator('.backup-panel .notice--bad .choice__input').check();
  await page.request.patch(`${server.baseURL}/api/products/${own.id}`, { headers: { origin: server.baseURL }, data: { quantityOnHand: 8 } });
  const before = everyRow();
  await page.locator('.product-actions .button--solid-danger').click();
  await expect(page.locator('.notice--bad[role="alert"]')).toContainText(b.changed);
  expect(changesSince(before)).toEqual([]);
  await page.context().close();
});

test('an inventory over 3 MB, with a product whose history is over a request by itself: downloaded and opened in another browser, nothing is missing', async ({ browser }) => {
  const { page, file } = await merchant(browser);
  const own = file.products[0] as Product;
  const [first] = own.purchases as [Record<string, unknown>];
  const history = Array.from({ length: 4000 }, (_, index) => ({ ...first, purchaseAmount: `${index + 1}`, correctionReason: index % 3 === 1 ? 'Corregida' : null }));
  const more = Array.from({ length: 1200 }, (_, index) => ({ ...own, id: `00000000-0000-4000-8000-${(ids += 1).toString(16).padStart(12, '0')}`, name: `Producto ${index}`, notes: 'n'.repeat(1900) }));
  const copy = { ...file, products: [own, { ...own, id: '00000000-0000-4000-8000-00000000abcd', name: 'Arroz', purchases: history }, ...more] };
  const bring = async (where: Page, buffer: Buffer, added: string) => {
    await where.goto(`${server.baseURL}/products/backup`);
    await where.getByLabel(b.fileLabel).setInputFiles({ name: 'sacacuenta-copia.json', mimeType: 'application/json', buffer });
    await where.locator('.product-actions .button--main').click({ timeout: 30_000 });
    await expect(where.getByText(b.addedMany.replace('{0}', added))).toBeVisible({ timeout: 30_000 });
  };
  await bring(page, Buffer.from(JSON.stringify(copy)), '1201');
  await page.goto(`${server.baseURL}/products/backup`);
  const [download] = await Promise.all([page.waitForEvent('download'), page.getByRole('link', { name: b.download }).click()]);
  const saved = readFileSync(await download.path());
  expect(saved.byteLength).toBeGreaterThan(3_000_000);

  const other = await (await browser.newContext()).newPage();
  await bring(other, saved, '1202');
  const byId = (products: readonly Product[]) => products.toSorted((x, y) => (x.id < y.id ? -1 : 1));
  const now = (await (await other.request.get(`${server.baseURL}/api/products/backup`)).json()) as File;
  expect(byId(now.products)).toEqual(byId((JSON.parse(saved.toString('utf8')) as File).products));
  expect(now.products.find(({ name }) => name === 'Arroz')?.purchases).toEqual(history);
  await other.context().close();
  await page.context().close();
});

test('if the answer is lost, the screen does not say that nothing changed; opening the copy again tells', async ({ browser }) => {
  const { page, file } = await merchant(browser);
  const copy = large(file);
  await page.route('**/api/products/import', async (route) => {
    await route.fetch(); // it arrives, and the connection breaks before the answer
    await route.abort();
  });
  await bringEverything(page, copy);
  await expect(page.locator('.notice--bad')).toContainText(b.lost);
  await expect(page.locator('.notice--bad')).not.toContainText(b.nothingChanged);
  await page.getByLabel(b.fileLabel).setInputFiles({ name: 'sacacuenta-copia.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(copy)) });
  await expect(page.getByText(b.nothingToAdd)).toBeVisible();
  await page.context().close();
});

/* Remediation R4: a large copy that stops half way. Up to `0c3e99e` its first parts could expire without the others, which then passed for the whole copy. */
const INTERRUPTED = 'La carga se interrumpió. Tus productos no han cambiado. Selecciona nuevamente tu copia para recuperarlos.';
/** The first part of every copy on its way arrived 25 hours ago. Before R4 each part had its own date. */
const aDayLater = () =>
  withDatabase((db) => {
    const at = new Date(Date.now() - 25 * 3_600_000).toISOString();
    const whole = db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'import_transfers'").get() !== undefined;
    const [table, where] = whole ? ['import_transfers', ''] : ['import_parts', 'WHERE position = 0'];
    const trigger = db.prepare('SELECT sql FROM sqlite_schema WHERE name = ?').get(`${table}_immutable`)?.['sql'] as string;
    db.exec(`DROP TRIGGER ${table}_immutable`);
    db.prepare(`UPDATE ${table} SET created_at = ? ${where}`).run(at);
    db.exec(trigger);
  });
const chooseFile = (page: Page, file: File) => page.getByLabel(b.fileLabel).setInputFiles({ name: 'sacacuenta-copia.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(file)) });
/** Another visitor begins a large copy, and leaves it at the preview. */
async function somebodyElse(browser: Browser): Promise<void> {
  const page = await (await browser.newContext()).newPage();
  await page.goto(`${server.baseURL}/products/backup`);
  await chooseFile(page, elsewhere);
  await expect(page.getByRole('heading', { name: b.previewTitle })).toBeVisible();
  await page.context().close();
}
let elsewhere: File;

test('an upload that goes on after a day is not a complete copy: nothing changes, the reader is told, and choosing it again works', async ({ browser }) => {
  const { page, file } = await merchant(browser);
  elsewhere = large(file);
  const copy = large(file, 1200); // three parts
  const before = everyRow();
  let part = 0;
  await page.route('**/api/products/import/parts', async (route) => {
    part += 1;
    if (part === 3) {
      aDayLater();
      await somebodyElse(browser);
    }
    await route.continue();
  });
  await page.goto(`${server.baseURL}/products/backup`);
  await chooseFile(page, copy);
  const [refused, offered, done] = [page.locator('.notice--bad[role="alert"]'), page.getByRole('heading', { name: b.previewTitle }), page.getByRole('heading', { name: b.doneTitle })];
  await expect(refused.or(offered)).toBeVisible();
  if (await offered.isVisible()) {
    // What was left of the copy passed for all of it: the reader accepts.
    await page.locator('.product-actions .button--main').click();
    await expect(refused.or(done)).toBeVisible();
  }
  expect({ saysDone: await done.isVisible(), changes: changesSince(before) }).toEqual({ saysDone: false, changes: [] });
  await expect(refused).toHaveText(INTERRUPTED);
  await bringEverything(page, copy);
  await expect(page.getByText(b.addedMany.replace('{0}', '1200'))).toBeVisible();
  await expect(page.getByText(b.replacedOne)).toBeVisible();
  await page.context().close();
});

test('a copy that expires while the reader decides brings nothing', async ({ browser }) => {
  const { page, file } = await merchant(browser);
  elsewhere = large(file);
  await page.goto(`${server.baseURL}/products/backup`);
  await chooseFile(page, large(file, 1200));
  await page.getByLabel(b.useCopy).check();
  await page.locator('.backup-panel .notice--bad .choice__input').check();
  const before = everyRow();
  aDayLater();
  await somebodyElse(browser);
  await page.locator('.product-actions .button--solid-danger').click();
  await expect(page.locator('.notice--bad[role="alert"]')).toHaveText(INTERRUPTED);
  expect(changesSince(before)).toEqual([]);
  await page.context().close();
});

test('a connection that breaks half way: the same message, and choosing the copy again brings all of it', async ({ browser }) => {
  const { page, file } = await merchant(browser);
  const copy = large(file, 1200);
  const before = everyRow();
  let part = 0;
  await page.setViewportSize({ width: 390, height: 800 });
  await page.route('**/api/products/import/parts', (route) => ((part += 1) === 2 ? route.abort() : route.continue()));
  await bringEverything(page, copy);
  const message = page.locator('.notice--bad[role="alert"]');
  await expect(message).toHaveText(INTERRUPTED);
  const [seen, bar] = [await message.boundingBox(), await page.locator('.bottom-nav').boundingBox()];
  expect(seen!.y).toBeGreaterThanOrEqual(0);
  expect(seen!.y + seen!.height, 'the bar at the bottom covers the message').toBeLessThanOrEqual(bar!.y);
  expect(changesSince(before)).toEqual([]);
  await bringEverything(page, copy);
  await expect(page.getByText(b.addedMany.replace('{0}', '1200'))).toBeVisible();
  const byId = (products: readonly Product[]) => products.toSorted((x, y) => (x.id < y.id ? -1 : 1));
  expect(byId(((await (await page.request.get(`${server.baseURL}/api/products/backup`)).json()) as File).products)).toEqual(byId(copy.products));
  await page.context().close();
});
