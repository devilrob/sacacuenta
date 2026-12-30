/** Author: Roberto Martin — www.getconnection.us */
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { request as forward } from 'node:http';
import { createServer, type Server } from 'node:https';
import type { AddressInfo } from 'node:net';
import { networkInterfaces } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, test, type Browser, type Page } from '@playwright/test';
import { getDictionary } from '../../src/i18n';
import { TestServer } from './support/harness';

/**
 * Milestone 3, remediation R5: what an installation gives, the same installation takes back, wherever it is served from. Browsers keep some functions, among
 * them their own SHA-256, for HTTPS and `localhost`. Up to `4a9395d` a copy over 900,000 bytes needed it, so on a private network over HTTP it could be
 * downloaded and not opened. The server listens here on a real private address of this machine, never on all of them.
 */

const b = getDictionary().backup;
const INTERRUPTED = 'La carga se interrumpió. Tus productos no han cambiado. Selecciona nuevamente tu copia para recuperarlos.';

type Product = Record<string, unknown> & { id: string; name: string; purchases: unknown[] };
type File = Record<string, unknown> & { products: Product[] };
type Site = { readonly origin: string; readonly server: TestServer; readonly close: () => Promise<void> };

const isPrivate = (address: string): boolean => /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(address);
function privateAddress(): string {
  const found = Object.values(networkInterfaces()).flatMap((all) => all ?? []).find(({ family, internal, address }) => family === 'IPv4' && !internal && isPrivate(address));
  if (found === undefined) throw new Error('This test needs a private IPv4 address (10/8, 172.16/12 or 192.168/16) on the machine.');
  return found.address;
}

async function plain(host: string, name = host): Promise<Site> {
  const server = await TestServer.create({ host });
  await server.start();
  return { origin: `http://${name}:${server.port}`, server, close: () => server.dispose() };
}

/** The supported public form: TLS ends in a proxy that writes the forwarded headers itself, as docs/operations/nginx/sacacuenta.conf does. */
async function secure(): Promise<Site> {
  const server = await TestServer.create({ trustProxy: true });
  await server.start();
  const host = privateAddress();
  const [key, cert] = [join(server.dir, 'key.pem'), join(server.dir, 'cert.pem')];
  const made = spawnSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', '/CN=sacacuenta-test', '-addext', `subjectAltName=IP:${host}`, '-keyout', key, '-out', cert]);
  if (made.status !== 0) throw new Error(String(made.stderr));
  const proxy: Server = createServer({ key: readFileSync(key), cert: readFileSync(cert) }, (incoming, outgoing) => {
    const headers = { ...incoming.headers, 'x-forwarded-proto': 'https', 'x-forwarded-host': incoming.headers.host, 'x-forwarded-for': incoming.socket.remoteAddress };
    const onward = forward({ host: server.host, port: server.port, method: incoming.method, path: incoming.url, headers }, (answer) => {
      outgoing.writeHead(answer.statusCode ?? 502, answer.headers);
      answer.pipe(outgoing);
    });
    onward.on('error', () => outgoing.destroy());
    incoming.pipe(onward);
  });
  await new Promise<void>((resolve) => proxy.listen(0, host, resolve));
  const close = async () => {
    proxy.closeAllConnections();
    await new Promise((resolve) => proxy.close(resolve));
    await server.dispose();
  };
  return { origin: `https://${host}:${(proxy.address() as AddressInfo).port}`, server, close };
}

for (const [where, open, trusted] of [
  ['a private address over HTTP', () => plain(privateAddress()), false],
  ['localhost over HTTP', () => plain('127.0.0.1', 'localhost'), true],
  ['HTTPS', secure, true],
] as const) {
  test.describe(where, () => {
    test.describe.configure({ mode: 'default' });
    let site: Site;
    test.beforeAll(async () => {
      site = await open();
    });
    test.afterAll(async () => {
      await site?.close();
    });

    const visitor = async (browser: Browser): Promise<Page> => {
      const page = await (await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 390, height: 800 } })).newPage();
      await page.goto(`${site.origin}/products/backup`);
      expect(await page.evaluate(() => ({ trusted: isSecureContext, digests: typeof crypto.subtle !== 'undefined' })), 'what this browser gives to this origin').toEqual({ trusted, digests: trusted });
      return page;
    };
    const post = async (page: Page, path: string, data: unknown): Promise<Record<string, unknown>> => {
      const response = await page.request.post(`${site.origin}/api/products${path}`, { headers: { origin: site.origin }, data });
      expect(response.ok(), await response.text()).toBe(true);
      return ((await response.json()) as { data: Record<string, unknown> }).data;
    };
    const everyRow = () => {
      const db = new DatabaseSync(join(site.server.dataDir, 'sacacuenta.sqlite'), { readOnly: true });
      try {
        return ['products', 'product_acquisition_versions', 'product_additional_costs'].map((table) => db.prepare(`SELECT * FROM ${table} ORDER BY id`).all().map((row) => ({ ...row })));
      } finally {
        db.close();
      }
    };
    const own = async (page: Page, name: string): Promise<File> => {
      const acquisition = (amount: string, date: string) => ({ purchaseAmount: amount, purchaseCurrency: 'USD', amountBasis: 'PER_UNIT', quantityPurchased: 3, purchasedAt: date, rateSnapshot: { cupPerUnit: '410', personal: true } });
      const { id } = await post(page, '', { name, quantityOnHand: 3, marginMode: 'MARGIN_ON_PRICE', marginPercent: '20', additionalCosts: [{ label: 'Flete', amount: '5', currency: 'CUP', basis: 'PER_UNIT' }], acquisition: acquisition('10', '2026-01-10') });
      await post(page, `/${String(id)}/corrections`, { reason: 'Era 11', acquisition: acquisition('11', '2026-01-10') });
      await post(page, `/${String(id)}/purchases`, { acquisition: acquisition('12', '2026-01-20'), seen: { version: 2, quantityOnHand: 3 } });
      return (await (await page.request.get(`${site.origin}/api/products/backup`)).json()) as File;
    };
    let ids = 0;
    const more = (file: File, count: number, notes: number): Product[] =>
      Array.from({ length: count }, (_, index) => ({ ...(file.products[0] as Product), id: `00000000-0000-4000-8000-${(ids += 1).toString(16).padStart(12, '0')}`, name: `Producto ${index}`, notes: 'ñ'.repeat(notes) }));
    /** Fills the inventory as earlier small copies would, which works in every version, so that what follows is the export of a real inventory. */
    const fill = async (page: Page, file: File, products: readonly Product[]) => {
      for (let from = 0; from < products.length; from += 150) {
        const backup = { ...file, products: products.slice(from, from + 150) };
        const { plan } = await post(page, '/import/preview', { backup });
        await post(page, '/import', { backup, plan });
      }
    };
    const download = async (page: Page): Promise<Buffer> => {
      const [file] = await Promise.all([page.waitForEvent('download'), page.getByRole('link', { name: b.download }).click()]);
      return readFileSync(await file.path());
    };
    const choose = async (page: Page, buffer: Buffer) => {
      await page.goto(`${site.origin}/products/backup`);
      await page.getByLabel(b.fileLabel).setInputFiles({ name: 'sacacuenta-copia.json', mimeType: 'application/json', buffer });
    };
    const productsOf = (text: string): Product[] => (JSON.parse(text) as File).products.toSorted((x, y) => (x.id < y.id ? -1 : 1));

    for (const [name, count, notes, history, least] of [
      ['320 products, over 900 kB', 320, 965, 0, 1_000_000],
      ['over 3 MB, with a product of 2,000 purchases and corrections', 1300, 950, 2000, 3_000_000],
    ] as const) {
      test(`${name}: downloaded, and opened by somebody else, nothing is missing`, async ({ browser }) => {
        const page = await visitor(browser);
        const file = await own(page, 'Café');
        const first = (file.products[0] as Product).purchases[0] as Record<string, unknown>;
        const long = Array.from({ length: history }, (_, index) => ({ ...first, purchaseAmount: `${index + 1}`, correctionReason: index % 3 === 1 ? 'Corregida' : null }));
        const products = more(file, count - 1, notes);
        if (history > 0) await fill(page, file, [{ ...(products.pop() as Product), name: 'Arroz', notes: null, purchases: long }]);
        await fill(page, file, products);
        const saved = await download(page);
        expect(saved.byteLength).toBeGreaterThan(least);
        expect(productsOf(saved.toString('utf8'))).toHaveLength(count);

        const other = await visitor(browser);
        const mine = (await own(other, 'Azúcar')).products[0] as Product;
        await choose(other, saved);
        const [refused, offered] = [other.locator('.notice--bad[role="alert"]'), other.getByRole('heading', { name: b.previewTitle })];
        await expect(refused.or(offered)).toBeVisible({ timeout: 30_000 });
        expect(await refused.allInnerTexts(), 'the site refuses its own copy').toEqual([]);
        await other.locator('.product-actions .button--main').click();
        await expect(other.getByText(b.addedMany.replace('{0}', `${count}`))).toBeVisible({ timeout: 30_000 });
        const now = productsOf(await (await other.request.get(`${site.origin}/api/products/backup`)).text());
        expect(now.filter(({ id }) => id !== mine.id)).toEqual(productsOf(saved.toString('utf8')));
        expect(now.find(({ id }) => id === mine.id)).toEqual(mine);
        if (history > 0) expect(now.find((product) => product.name === 'Arroz')?.purchases).toEqual(long);

        const rows = everyRow();
        await choose(other, saved);
        await expect(other.getByText(b.nothingToAdd)).toBeVisible({ timeout: 30_000 });
        expect(everyRow()).toEqual(rows);
        await other.context().close();
        await page.context().close();
      });
    }

    test('what is invalid, incomplete or altered on the way is refused, and nothing changes', async ({ browser }) => {
      const page = await visitor(browser);
      const file = await own(page, 'Café');
      const good = { ...file, products: [...file.products, ...more(file, 700, 950)] };
      const bytes = (value: unknown) => Buffer.from(JSON.stringify(value));
      const rows = everyRow();
      const alert = page.locator('.notice--bad[role="alert"]');
      const refuses = async (buffer: Buffer, message: string) => {
        await choose(page, buffer);
        await expect(alert).toContainText(message, { timeout: 30_000 });
        expect(everyRow()).toEqual(rows);
      };
      const bad = structuredClone(good);
      (bad.products.at(-1) as Product)['quantityOnHand'] = -1;
      await refuses(bytes(bad), b.invalid);
      await refuses(bytes({ ...good, products: [...good.products, good.products[1]] }), b.invalid);
      await refuses(bytes(good).subarray(0, -5000), b.notBackup);

      let part = 0;
      await page.route('**/api/products/import/parts', (route) => ((part += 1) === 2 ? route.abort() : route.continue()));
      await refuses(bytes(good), INTERRUPTED);
      await page.unroute('**/api/products/import/parts');

      // After the digest was made, one figure of the second part changes. What arrives is valid, and as long.
      const altered = await page.context().newPage();
      await altered.addInitScript(() => {
        const send = window.fetch.bind(window);
        let sent = 0;
        window.fetch = async (input, init) => {
          if (!String(input).endsWith('/import/parts') || (sent += 1) !== 2) return send(input, init);
          const body = init?.body as Blob | string;
          const text = typeof body === 'string' ? body : await new Response(body.stream().pipeThrough(new DecompressionStream('gzip'))).text();
          const other = text.replace('"marginPercent":"20"', '"marginPercent":"25"');
          document.documentElement.dataset['altered'] = `${other !== text}`;
          return send(input, { ...init, headers: { 'content-type': 'application/json' }, body: other });
        };
      });
      await choose(altered, bytes(good));
      await expect(altered.locator('html')).toHaveAttribute('data-altered', 'true', { timeout: 30_000 });
      await expect(altered.locator('.notice--bad[role="alert"]')).toHaveText(INTERRUPTED, { timeout: 30_000 });
      expect(everyRow()).toEqual(rows);

      await choose(page, bytes(good));
      await page.locator('.product-actions .button--main').click({ timeout: 30_000 });
      await expect(page.getByText(b.addedMany.replace('{0}', '700'))).toBeVisible({ timeout: 30_000 });
      await page.context().close();
    });
  });
}
