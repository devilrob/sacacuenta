/** Author: Roberto Martin — www.getconnection.us */
import { randomBytes, scryptSync } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { formatScryptPhc } from '../../src/server/config/admin';
import { startSimulator, type Simulator } from '../support/eltoque-simulator.mjs';
import { TestServer, type AdminEnv, type ProviderEnv } from './support/harness';

/**
 * The defect an independent review reproduced in Chromium: a simulation withdraws CAD, the application restarts with RATE_PROVIDER=manual over the same
 * database, and the public page said that elTOQUE withdrew it. The "real" service is the same local simulator, not declared as a simulation: elTOQUE is
 * never contacted. It uses only what candidate 2175e52 already had, so it can be run against that version.
 */

const PASSWORD = `test-only-${randomBytes(12).toString('hex')}`;
const KEY = `test-only-not-a-secret-${randomBytes(18).toString('base64url')}`;
const REAL = /(^|\n)elTOQUE no publica esta moneda ahora\./;
const SIMULATED = 'El elTOQUE simulado no publica esta moneda ahora.';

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

test('control: a currency that only a simulation published and withdrew', async () => {
  const demo: ProviderEnv = { ...real, ELTOQUE_SIMULATED: 'true' };
  await synchronize(demo, 'ok');
  await synchronize(demo, 'unpublished');
  await manual();
  expect(await cardText('CAD')).toContain(SIMULATED);
});

test('a withdrawal made by a simulation is never attributed to elTOQUE after restarting with manual rates', async () => {
  await synchronize(real, 'ok');
  expect(await cardText('CAD')).toContain('Fuente: elTOQUE');
  await synchronize({ ...real, ELTOQUE_SIMULATED: 'true' }, 'unpublished');
  expect.soft(await cardText('CAD'), 'on the simulated server').toContain(SIMULATED);
  await manual();
  const text = await cardText('CAD');
  expect.soft(text, 'after restarting with manual rates').toContain(SIMULATED);
  expect.soft(text, 'after restarting with manual rates').not.toMatch(REAL);
  expect(await cardText('USD')).toContain('Fuente: datos de prueba');
});

test('the same withdrawal, confirmed by the service that is not a simulation, is attributed to it', async () => {
  await synchronize(real, 'unpublished');
  await manual();
  expect(await cardText('CAD')).toMatch(REAL);
  expect(await cardText('MLC')).toMatch(REAL);
  expect(await cardText('USD')).toContain('Fuente: elTOQUE');
});
