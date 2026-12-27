/** Author: Roberto Martin — www.getconnection.us */
import { randomBytes, scryptSync } from 'node:crypto';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { formatScryptPhc } from '../../src/server/config/admin';
import { startSimulator, type Simulator } from '../support/eltoque-simulator.mjs';
import { TestServer, type AdminEnv, type ProviderEnv } from './support/harness';

/**
 * elTOQUE API v2 as the owner and a visitor use it, in real Chromium against the built application and a simulated elTOQUE over https
 * (invented values, 127.0.0.1 only). The real service is never contacted.
 */

const USERNAME = 'operator';
const PASSWORD = `test-only-${randomBytes(12).toString('hex')}`;
const KEY = `test-only-not-a-secret-${randomBytes(18).toString('base64url')}`;

test.describe.configure({ mode: 'serial' });

let server: TestServer;
let simulator: Simulator;
let provider: ProviderEnv;
let page: Page;
let keyFile: string;
let admin: AdminEnv;
const hosts = new Set<string>();

const adminEnv = (): AdminEnv => {
  const salt = randomBytes(16);
  const hash = scryptSync(PASSWORD.normalize('NFC'), salt, 32, { N: 2 ** 17, r: 8, p: 1, maxmem: 2 ** 28 + 2 ** 20 });
  return { ADMIN_USERNAME: USERNAME, ADMIN_PASSWORD_HASH: formatScryptPhc({ log2N: 17, r: 8, p: 1, salt, hash }) };
};

test.beforeAll(async ({ browser }) => {
  server = await TestServer.create();
  simulator = await startSimulator({ dir: join(server.dir, 'simulated-eltoque'), key: KEY });
  keyFile = join(server.dir, 'eltoque.key');
  provider = { RATE_PROVIDER: 'eltoque', ELTOQUE_API_TOKEN_FILE: keyFile, ELTOQUE_BASE_URL: simulator.url, NODE_EXTRA_CA_CERTS: simulator.cert };
  expect(server.validateConfig({}, provider)).toBe(0);
  admin = adminEnv();
  await server.start({}, provider, admin);
  page = await (await browser.newContext()).newPage();
  page.on('request', (request) => hosts.add(new URL(request.url()).hostname));
  await page.goto(`${server.baseURL}/admin/login`);
  await page.getByLabel('Usuario').fill(USERNAME);
  await page.getByLabel('Contraseña').fill(PASSWORD);
  await page.getByRole('button', { name: 'Entrar' }).click();
  await expect(page).toHaveURL(/\/admin\/rates$/);
});
test.afterAll(async () => {
  await page?.context().close();
  await simulator?.close();
  await server?.dispose();
});

const button = (name: string) => page.getByRole('button', { name, exact: true });
const result = () => page.getByTestId('result');
const state = () => page.getByTestId('state');
const row = (code: string) => page.locator(`tr[data-code="${code}"]`);
const card = (code: string) => page.locator('li.rate-card', { has: page.getByRole('heading', { name: code, exact: true }) });
const open = (path: string) => page.goto(`${server.baseURL}${path}`);
/** Each button works once a minute. Restarting the server clears that wait, as an operator could. */
async function restart(): Promise<void> {
  await server.restart({}, provider, admin);
  await open('/admin/eltoque');
}
test('without a key it says what is missing and asks elTOQUE nothing; a rejected key stops', async () => {
  await open('/admin/eltoque');
  await expect(state()).toContainText('Sin configurar');
  await button('Probar conexión').click();
  await expect(result()).toContainText('Falta la clave');
  expect(simulator.state.requests).toBe(0);
  writeFileSync(keyFile, 'test-only-wrong-key\n');
  await button('Probar conexión').click();
  await expect(result()).toContainText('Clave rechazada');
});

test('the right key works without a restart: the test changes nothing, the synchronization brings the rates', async () => {
  writeFileSync(keyFile, `${KEY}\n`, { mode: 0o600 });
  await button('Probar conexión').click();
  await expect(result()).toContainText('Aceptadas: 6 tasas. Es una prueba: no se guardó ni se publicó nada.');
  await button('Actualizar ahora').click();
  await expect(result()).toContainText('Recibidos: 8 datos. Aceptadas: 6 tasas. Publicadas en el sitio: 6 tasas vigentes.');
  await expect(state()).toContainText('Conectado');
  await expect(row('USD')).toContainText('501');
  await expect(row('CAD')).toContainText('350,25');
  await expect(row('CAD')).toContainText('Promedio móvil');
  await expect(row('MLC')).toContainText('No publicada');
  await expect(page.getByText('También llegan BTC, USDT_TRC20')).toBeVisible();
  await button('Actualizar ahora').click();
  await expect(result()).toContainText('Puedes repetirlo en');
});

test('visitors see source, date, calculation and the unpublished currency; the calculator uses the rates', async () => {
  await open('/');
  await expect(card('USD')).toContainText('501');
  await expect(card('USD')).toContainText('Fuente: elTOQUE');
  await expect(card('USD')).toContainText(/Fecha del dato: \d\d\/\d\d\/\d{4}, \d\d:\d\d \(hora de La Habana\)/);
  await expect(card('USD')).toContainText('Mediana de las ofertas de 24 horas');
  await expect(card('CAD')).toContainText('Promedio móvil');
  await expect(card('MLC')).toContainText('elTOQUE no publica esta moneda ahora.');
  await expect(page.getByRole('heading', { name: 'BTC', exact: true })).toHaveCount(0);
  const before = simulator.state.requests;
  for (let visit = 0; visit < 5; visit += 1) await open('/calculator');
  await page.getByLabel('Monto', { exact: false }).first().fill('100');
  expect(simulator.state.requests).toBe(before); // visits never ask elTOQUE
});

test('a new currency waits for the owner, then appears on the site and in the forms', async () => {
  simulator.state.scenario = 'new-currency';
  await restart();
  await button('Actualizar ahora').click();
  await expect(result()).toContainText('USD: 501 → 512,5');
  await expect(result()).toContainText('Aparecen por primera vez: GBP');
  await expect(row('GBP')).toContainText('Nueva, sin activar');
  await open('/');
  await expect(card('GBP')).toHaveCount(0);
  await open('/admin/eltoque');
  await button('Activar GBP').click();
  await expect(result()).toContainText('GBP ya se muestra en el sitio.');
  await open('/');
  await expect(card('GBP')).toContainText('640');
  await open('/calculator');
  await expect(page.locator('option[value="GBP"]').first()).toBeAttached();
  await open('/products/new');
  await expect(page.locator('option[value="GBP"]').first()).toBeAttached();
  const created = await page.request.post(`${server.baseURL}/api/products`, {
    headers: { origin: server.baseURL },
    data: { name: 'Té', quantityOnHand: 2, marginPercent: '30', acquisition: { purchaseAmount: '10', purchaseCurrency: 'GBP', amountBasis: 'PER_LOT', quantityPurchased: 2, purchasedAt: '2026-01-15', rateSnapshot: null }, additionalCosts: [] },
  });
  expect(created.status()).toBe(201);
  const product = `/products/${((await created.json()) as { data: { id: string } }).data.id}`;
  await open(product);
  await expect(page.locator('section.product-block--current')).toContainText('640');
  await open('/admin/eltoque');
  await button('Desactivar GBP').click();
  await expect(row('GBP')).toContainText('Desactivada');
  await open('/');
  await expect(card('GBP')).toHaveCount(0);
  await open(product); // a product that already uses it keeps its price
  await expect(page.locator('section.product-block--current')).toContainText('640');
});

test('a currency elTOQUE stops publishing uses the manual backup', async () => {
  simulator.state.scenario = 'unpublished';
  await restart();
  await button('Actualizar ahora').click();
  await expect(result()).toContainText('Ya no se publican: CAD');
  await page.getByRole('link', { name: 'Poner tasa manual de CAD' }).click();
  await expect(page.getByLabel('Código')).toHaveValue('CAD');
  await expect(page.getByLabel('CUP por unidad')).toBeFocused();
  await page.getByLabel('CUP por unidad').fill('345');
  await page.getByLabel('Modo').selectOption('FALLBACK');
  await page.getByLabel('Motivo').fill('prueba');
  await page.getByRole('button', { name: 'Crear' }).click();
  await open('/');
  await expect(card('CAD')).toContainText('345');
  await expect(card('CAD')).not.toContainText('Fuente: elTOQUE');
  await expect(card('CAD')).toContainText('elTOQUE no publica esta moneda ahora.');
  await open('/admin/eltoque');
  await expect(page.getByText('Usan tu tasa manual de respaldo: CAD.')).toBeVisible();
});

for (const [scenario, words, outcome] of [
  ['limited', 'En espera', 'Prueba otra vez en 2 min'],
  ['down', 'Sin respuesta', 'No es un problema de tu clave'],
  ['silent', 'Sin respuesta', 'elTOQUE no respondió'],
  ['invalid', 'Respuesta no válida', 'No se cambió nada'],
  ['future', 'Revisa el reloj del servidor', 'hora futura'],
] as const) {
  test(`${scenario}: the owner is told what happened and the rates stay`, async () => {
    simulator.state.scenario = scenario;
    await restart();
    await button('Actualizar ahora').click();
    // The click may join the automatic attempt that follows a restart: three tries of 5 s when nobody answers.
    await expect(result()).toContainText(outcome, { timeout: 30_000 });
    await expect(state()).toContainText(words);
    await open('/');
    await expect(card('USD')).toContainText('512.5');
    // The accepted rule of 1.0.2: after a failure it is the last known value, a fallback, never shown as recent.
    await expect(card('USD').locator('.rate-badge')).toHaveText('Desactualizada');
    await expect(card('USD')).toContainText('es el último dato conocido');
  });
}

test('axe finds nothing serious and nothing scrolls sideways, from 320 to 1280 px', async () => {
  for (const width of [320, 640, 768, 1280]) {
    await page.setViewportSize({ width, height: 900 });
    for (const path of ['/admin/eltoque', '/admin/rates', '/']) {
      await open(path);
      await expect(path === '/' ? card('USD') : row('USD')).toBeVisible();
      // No label is broken inside a word: every button is one line high.
      if (path !== '/') for (const box of await page.locator('.eltoque button').all()) expect((await box.boundingBox())?.height).toBeLessThanOrEqual(48);
      if (path === '/admin/rates') {
        const broken = await page.locator('.admin-rates__table').evaluate((table, cells) =>
          [...table.querySelectorAll(cells)].flatMap((cell) => {
            const text = cell.firstChild as Text;
            return [...text.data.matchAll(/\S+/g)].filter((word) => {
              const range = document.createRange();
              range.setStart(text, word.index);
              range.setEnd(text, word.index + word[0].length);
              return range.getClientRects().length > 1;
            }).map((word) => word[0]);
          }), width < 768 ? 'tbody th, tbody td' : 'th, td'); // on a phone the header row is only for screen readers
        expect(broken, `words broken at ${width}`).toEqual([]);
      }
      const { violations } = await new AxeBuilder({ page }).analyze();
      expect(violations.filter((violation) => violation.impact === 'serious' || violation.impact === 'critical').map((violation) => violation.id)).toEqual([]);
      expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), `${path} at ${width}`).toBeLessThanOrEqual(0);
    }
  }
});

test('a server declared as a simulation says so to the owner and to visitors, and attributes nothing to elTOQUE', async () => {
  await expect(page.getByTestId('simulated')).toHaveCount(0);
  provider = { ...provider, ELTOQUE_SIMULATED: 'true' };
  expect(server.validateConfig({}, provider)).toBe(0);
  simulator.state.scenario = 'ok';
  await restart();
  await expect(page.getByTestId('simulated')).toContainText('son inventadas');
  await button('Actualizar ahora').click();
  await expect(result()).toContainText('Sincronización terminada.');
  await open('/admin/rates');
  await expect(page.locator('tr[data-code="USD"]')).toContainText('Datos simulados');
  await open('/');
  await expect(page.getByText('Estás viendo datos de prueba')).toBeVisible();
  await expect(card('USD')).toContainText('Fuente: datos de prueba');
  await expect(card('USD')).not.toContainText('Fuente: elTOQUE');
});

test('the key reached no page, answer, log or database, and nothing left this computer', async () => {
  for (const path of ['/', '/admin/eltoque', '/api/admin/eltoque', '/api/rates']) expect(await (await page.request.get(server.baseURL + path)).text()).not.toContain(KEY);
  expect(server.logText()).not.toContain(KEY);
  await server.stop();
  const db = new DatabaseSync(join(server.dataDir, 'sacacuenta.sqlite'), { timeout: 5000 });
  try {
    const tables = db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table'").all() as { name: string }[];
    for (const { name } of tables) expect(JSON.stringify(db.prepare(`SELECT * FROM "${name}"`).all()), name).not.toContain(KEY);
  } finally {
    db.close();
  }
  expect([...hosts]).toEqual(['127.0.0.1']);
  rmSync(keyFile);
});
