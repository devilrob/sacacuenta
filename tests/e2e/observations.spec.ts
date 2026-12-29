/** Author: Roberto Martin — www.getconnection.us */
import { randomBytes, scryptSync } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { formatScryptPhc } from '../../src/server/config/admin';
import { startSimulator, type Simulator } from '../support/eltoque-simulator.mjs';
import { TestServer, type AdminEnv, type ProviderEnv } from './support/harness';

/**
 * The two workflows of the fourth review, in Chromium: two conflicting MLC entries that the public page told as an absence, also after a restart with
 * RATE_PROVIDER=manual; and an administration page that named the real service for what a simulation had done. The "real" service is the same local
 * simulator, not declared as a simulation: elTOQUE is never contacted. It uses only what candidate 75a46d4 had, plus the scenario `conflicting` of the
 * simulator, so both files can be copied over that version.
 */

const PASSWORD = `test-only-${randomBytes(12).toString('hex')}`;
const KEY = `test-only-not-a-secret-${randomBytes(18).toString('base64url')}`;
const ABSENT = /no publica esta moneda|No se publica ahora/;
/** elTOQUE by its own name, not as "elTOQUE simulado". */
const NAMES_REAL = /elTOQUE(?! simulado)/;

let server: TestServer;
let simulator: Simulator;
let real: ProviderEnv;
let admin: AdminEnv;
let page: Page;

test.beforeAll(async ({ browser }) => {
  const salt = randomBytes(16);
  const hash = scryptSync(PASSWORD, salt, 32, { N: 2 ** 17, r: 8, p: 1, maxmem: 2 ** 28 + 2 ** 20 });
  admin = { ADMIN_USERNAME: 'operator', ADMIN_PASSWORD_HASH: formatScryptPhc({ log2N: 17, r: 8, p: 1, salt, hash }) };
  server = await TestServer.create();
  simulator = await startSimulator({ dir: join(server.dir, 'simulated-eltoque'), key: KEY });
  const keyFile = join(server.dir, 'eltoque.key');
  writeFileSync(keyFile, `${KEY}\n`, { mode: 0o600 });
  real = { RATE_PROVIDER: 'eltoque', ELTOQUE_API_TOKEN_FILE: keyFile, ELTOQUE_BASE_URL: simulator.url, NODE_EXTRA_CA_CERTS: simulator.cert };
  await server.start({}, real, admin);
  page = await (await browser.newContext()).newPage();
  await page.goto(`${server.baseURL}/admin/login`);
  await page.getByLabel('Usuario').fill('operator');
  await page.getByLabel('Contraseña').fill(PASSWORD);
  await page.getByRole('button', { name: 'Entrar' }).click();
  await expect(page).toHaveURL(/\/admin\/rates$/);
});
test.afterAll(async () => {
  await page?.context().close();
  await simulator?.close();
  await server?.dispose();
});

const card = (code: string) => page.locator('li.rate-card', { has: page.getByRole('heading', { name: code, exact: true }) });
const cardText = async (code: string): Promise<string> => {
  await page.goto(server.baseURL);
  return card(code).innerText();
};

/** Restarts over the same database and synchronizes with the button. */
async function synchronize(env: ProviderEnv, scenario: string): Promise<void> {
  simulator.state.scenario = scenario;
  await server.restart({}, env, admin);
  await page.goto(`${server.baseURL}/admin/eltoque`);
  await page.getByRole('button', { name: 'Actualizar ahora', exact: true }).click();
  await expect(page.getByTestId('result')).toContainText('Sincronización terminada.');
}
const manual = (): Promise<void> => server.restart({}, { ...real, RATE_PROVIDER: 'manual' }, admin);
const simulated = (): ProviderEnv => ({ ...real, ELTOQUE_SIMULATED: 'true' });
const main = () => page.getByRole('main').innerText();
const section = (title: string) => page.locator('section section', { has: page.getByRole('heading', { name: title, exact: true }) });

for (const source of ['simulated', 'real'] as const) {
  test(`conflicting MLC entries (${source}) are discarded, and never told as an absence`, async () => {
    await synchronize(source === 'real' ? real : simulated(), 'conflicting');
    await expect(page.getByTestId('result')).toContainText('2 datos llegaron con la moneda repetida y se descartaron todos.');
    await expect.soft(page.locator('tr[data-code="MLC"]')).not.toContainText('No publicada');
    await page.setViewportSize({ width: 320, height: 900 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
    await page.screenshot({ path: test.info().outputPath(`mlc-${source}.png`), fullPage: true });
    await page.setViewportSize({ width: 1280, height: 900 });
    for (const restarted of [false, true]) {
      if (restarted) await manual();
      const text = await cardText('MLC');
      const when = restarted ? 'after restarting with manual rates' : 'on the same server';
      expect.soft(text, when).not.toMatch(ABSENT);
      expect.soft(text, when).toContain('se descartó');
      expect.soft(NAMES_REAL.test(text), when).toBe(source === 'real');
      expect(await cardText('USD')).toMatch(source === 'real' ? /Fuente: elTOQUE/ : /Fuente: datos de prueba/);
    }
  });
}

test('control: once a complete answer confirms it, the absence is told, with its source', async () => {
  await synchronize(real, 'ok');
  await manual();
  expect(await cardText('MLC')).toContain('elTOQUE no publica esta moneda ahora.');
});

test('the failure, the wait and the new currency of a simulation are never told as those of elTOQUE', async () => {
  await synchronize(simulated(), 'new-currency');
  for (const [scenario, words] of [['down', 'Sin conexión'], ['limited', 'Límite alcanzado']] as const) {
    simulator.state.scenario = scenario;
    await server.restart({}, simulated(), admin);
    await page.goto(`${server.baseURL}/admin/eltoque`);
    await page.getByRole('button', { name: 'Actualizar ahora', exact: true }).click();
    await expect(page.getByTestId('result')).toContainText(words, { timeout: 30_000 });
  }
  const requests = simulator.state.requests;

  await server.restart({}, real, admin);
  await page.goto(`${server.baseURL}/admin/eltoque`);
  await expect(page.getByTestId('state')).toContainText('En espera');
  expect.soft(await page.getByTestId('state').innerText(), 'wait').not.toMatch(NAMES_REAL);
  expect.soft(await section('Por atender').getByText('GBP').first().innerText(), 'new currency').not.toMatch(NAMES_REAL);
  const errors = section('Errores recientes').locator('dl').last();
  await expect(errors).toContainText('no respondió');
  expect.soft(await errors.innerText(), 'recent errors').not.toMatch(NAMES_REAL);
  expect(simulator.state.requests).toBe(requests); // the wait is respected all the same

  await page.goto(`${server.baseURL}/admin/rates`);
  await expect(page.getByText('Último fallo')).toBeVisible();
  expect.soft(await page.getByText('Último fallo').innerText(), 'last failure').toMatch(/simula/);

  await manual();
  await page.goto(`${server.baseURL}/admin/eltoque`);
  await expect(section('Por atender')).toContainText('GBP');
  expect.soft(await section('Por atender').getByText('GBP').first().innerText(), 'new currency, manual rates').not.toMatch(NAMES_REAL);
  expect.soft(await section('Errores recientes').locator('dl').last().innerText(), 'recent errors, manual rates').not.toMatch(NAMES_REAL);
  expect(await main()).toContain('Este servidor no usa elTOQUE');
});
