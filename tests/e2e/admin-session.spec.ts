/** Author: Roberto Martin — www.getconnection.us */
import { randomBytes, scryptSync } from 'node:crypto';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, test, type Browser, type BrowserContext, type Page } from '@playwright/test';
import { formatScryptPhc } from '../../src/server/config/admin';
import { TestServer } from './support/harness';

/**
 * Security regressions of 1.0.1: administrative login, page protection and logout as a person uses them, in real Chromium against the
 * built application, with JavaScript, without it, and with scripts that never load (the state before hydration). Every test drives the
 * page's own controls: a test that calls the handler directly cannot notice that the page sends something else.
 */

const USERNAME = 'operator';
/** Per-run test value, never a real credential. `&`, `=`, `+`, `%` and a non-ASCII letter prove the form encoding round-trips. */
const PASSWORD = `test-only &=+%ñ ${randomBytes(12).toString('hex')}`;
const MARKER = 'test-only';
const PAGES = ['/admin/rates', '/admin/eltoque', '/admin/ads', '/admin/metrics'];

let server: TestServer;

test.beforeAll(async () => {
  const salt = randomBytes(16);
  const hash = scryptSync(PASSWORD.normalize('NFC'), salt, 32, { N: 2 ** 17, r: 8, p: 1, maxmem: 2 ** 28 + 2 ** 20 });
  server = await TestServer.create();
  await server.start({}, undefined, { ADMIN_USERNAME: USERNAME, ADMIN_PASSWORD_HASH: formatScryptPhc({ log2N: 17, r: 8, p: 1, salt, hash }) });
});
test.afterAll(async () => server?.dispose());

type Mode = { readonly name: string; readonly open: (browser: Browser) => Promise<BrowserContext> };
const MODES: readonly Mode[] = [
  { name: 'JavaScript on', open: (browser) => browser.newContext() },
  { name: 'JavaScript off', open: (browser) => browser.newContext({ javaScriptEnabled: false }) },
  {
    name: 'scripts never load (before hydration)',
    open: async (browser) => {
      const context = await browser.newContext();
      await context.route('**/_next/static/**/*.js', (route) => route.abort());
      return context;
    },
  },
];

/** Every URL and Referer the browser sends: the places from which history, access logs and other sites learn an address. */
function recordAddresses(page: Page): string[] {
  const seen: string[] = [];
  page.on('request', (request) => seen.push(request.url(), request.headers()['referer'] ?? ''));
  page.on('framenavigated', (frame) => seen.push(frame.url()));
  return seen;
}

function expectNoCredentials(seen: readonly string[]): void {
  for (const address of seen) {
    expect(address).not.toMatch(/[?&](?:username|password)=/i);
    expect(decodeURIComponent(address.replace(/\+/g, ' '))).not.toContain(MARKER);
  }
}

async function signIn(page: Page, password = PASSWORD, origin = server.baseURL): Promise<void> {
  await page.goto(`${origin}/admin/login`);
  await page.getByLabel('Usuario').fill(USERNAME);
  await page.getByLabel('Contraseña').fill(password);
  await page.getByRole('button', { name: 'Entrar' }).click();
}

function sessions(): { live: number; revoked: number } {
  const db = new DatabaseSync(join(server.dataDir, 'sacacuenta.sqlite'), { readOnly: true });
  try {
    return db.prepare('SELECT COUNT(*) FILTER (WHERE revoked_at IS NULL) AS live, COUNT(*) FILTER (WHERE revoked_at IS NOT NULL) AS revoked FROM admin_sessions').get() as { live: number; revoked: number };
  } finally {
    db.close();
  }
}

for (const mode of MODES) {
  test(`${mode.name}: login opens the admin area and no address ever carries a credential`, async ({ browser }) => {
    const context = await mode.open(browser);
    const page = await context.newPage();
    const seen = recordAddresses(page);
    await signIn(page);
    await expect(page).toHaveURL(`${server.baseURL}/admin/rates`);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Tasas de administración');
    expectNoCredentials(seen);
    await context.close();
  });

  test(`${mode.name}: a wrong password says so and no address carries it`, async ({ browser }) => {
    const context = await mode.open(browser);
    const page = await context.newPage();
    const seen = recordAddresses(page);
    await signIn(page, `${MARKER}-wrong`);
    await expect(page.getByText('Usuario o contraseña incorrectos.')).toBeVisible();
    expect((await context.cookies()).filter((cookie) => cookie.name.endsWith('sc_admin'))).toEqual([]);
    expectNoCredentials(seen);
    await context.close();
  });

  test(`${mode.name}: "Cerrar sesión" revokes the session on the server, clears the cookie and closes the admin area`, async ({ browser }) => {
    const context = await mode.open(browser);
    const page = await context.newPage();
    await signIn(page);
    await expect.poll(async () => (await context.cookies()).some((cookie) => cookie.name === 'sc_admin')).toBe(true);
    const stolen = (await context.cookies()).find((cookie) => cookie.name === 'sc_admin')!;
    const before = sessions();

    await page.getByRole('button', { name: 'Cerrar sesión' }).click();
    await expect(page.getByText('Sesión de administración cerrada.')).toBeVisible();
    expect(sessions()).toEqual({ live: before.live - 1, revoked: before.revoked + 1 });
    expect((await context.cookies()).filter((cookie) => cookie.name === 'sc_admin')).toEqual([]);

    // A copy of the old cookie is worthless: the server, not only the browser, ended the session.
    const replay = await fetch(`${server.baseURL}/api/admin/rates`, { headers: { cookie: `sc_admin=${stolen.value}` } });
    expect(replay.status).toBe(401);

    await page.goBack();
    await expect(page.getByText('Proveedor:')).toHaveCount(0);
    for (const path of PAGES) {
      await page.goto(server.baseURL + path);
      await expect(page, path).toHaveURL(/\/admin\/login$/);
    }
    await context.close();
  });
}

test('plain HTTP on a host name (no Sec-Fetch-Site): login and logout work without JavaScript', async ({ playwright }) => {
  const browser = await playwright.chromium.launch({ args: ['--host-resolver-rules=MAP lan.test 127.0.0.1'] });
  const context = await browser.newContext({ javaScriptEnabled: false });
  const page = await context.newPage();
  const origin = `http://lan.test:${server.port}`;
  await signIn(page, PASSWORD, origin);
  await expect(page).toHaveURL(`${origin}/admin/rates`);
  await page.getByRole('button', { name: 'Cerrar sesión' }).click();
  await expect(page.getByText('Sesión de administración cerrada.')).toBeVisible();
  await browser.close();
});

test('signed out: every admin page redirects to login on the server and renders no admin control', async () => {
  for (const path of PAGES) {
    const response = await fetch(server.baseURL + path, { redirect: 'manual' });
    expect(response.status, path).toBe(307);
    expect(response.headers.get('location'), path).toBe('/admin/login');
    expect(await response.text(), path).not.toContain('Nueva tasa manual');
  }
});

test('signed in: the login page leads to the admin area, and the admin pages link to each other', async ({ page }) => {
  await signIn(page);
  await page.goto(`${server.baseURL}/admin/login`);
  await expect(page).toHaveURL(`${server.baseURL}/admin/rates`);
  for (const [name, path] of [['Métricas', '/admin/metrics'], ['elTOQUE', '/admin/eltoque'], ['Publicidad', '/admin/ads'], ['Tasas', '/admin/rates']] as const) {
    await page.getByRole('navigation', { name: 'Administración' }).getByRole('link', { name }).click();
    await expect(page).toHaveURL(server.baseURL + path);
  }
});

test('a session that ends while an admin page is open leads back to login', async ({ page, context }) => {
  await signIn(page);
  await expect(page.getByText('Proveedor:')).toBeVisible();
  await context.clearCookies();
  await page.getByLabel('Código').fill('USD');
  await page.getByLabel('CUP por unidad').fill('400');
  await page.getByLabel('Motivo').fill('test');
  await page.getByRole('button', { name: 'Crear' }).click();
  await expect(page).toHaveURL(/\/admin\/login\?status=expired$/);
  await expect(page.getByText('Tu sesión terminó. Vuelve a entrar.')).toBeVisible();
});

test('an old address with credentials (history, bookmark) is replaced by a clean one', async ({ page }) => {
  for (const path of ['/admin/login?username=a&password=b', '/admin/login/?password=b', '/admin/login?x=1&PASSWORD=b']) {
    await page.goto(server.baseURL + path);
    expect(page.url(), path).toBe(`${server.baseURL}/admin/login`);
  }
});

test('forms from another site cannot sign in or out, and the server log holds no credential', async () => {
  for (const body of ['username=a&password=b', 'intent=logout']) {
    const response = await fetch(`${server.baseURL}/api/admin/session`, { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: 'https://evil.example' }, body });
    expect(response.status).toBe(303);
    expect(response.headers.get('location')).toBe('/admin/login?status=error');
    expect(response.headers.getSetCookie()).toEqual([]);
  }
  expect(server.logText()).not.toContain(MARKER);
  expect(server.logText()).not.toMatch(/password=/i);
});
