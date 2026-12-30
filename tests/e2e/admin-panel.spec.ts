/** Author: Roberto Martin — www.getconnection.us */
import { randomBytes } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { totpCode, totpStep } from '../../src/server/admin/totp';
import { parseTotpSecret } from '../../src/server/config/second-step';
import { TestServer } from './support/harness';
import { openPanel, ownerEnv, signIn } from './support/owner';

/** The Owner's panel (milestone 4) in Chromium: the whole visit on a phone, the second step, the sessions, and how it looks and reads everywhere. */

const PASSWORD = `test-only-${randomBytes(12).toString('hex')}`;
// The published test value of RFC 6238, nobody's.
const RFC_6238 = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
const MANUAL = { RATE_PROVIDER: 'manual', ELTOQUE_BASE_URL: 'https://127.0.0.1:9' } as const;
const SCREENS = [['Resumen', '/admin'], ['Tasas', '/admin/rates'], ['elTOQUE', '/admin/eltoque'], ['Métricas', '/admin/metrics'], ['Seguridad', '/admin/security'], ['Sistema', '/admin/system']] as const;

test.describe.configure({ mode: 'serial' });

let server: TestServer;
test.beforeAll(async () => {
  server = await TestServer.create();
  await server.start({}, MANUAL, ownerEnv(PASSWORD));
});
test.afterAll(async () => server?.dispose());

const sideways = (page: Page): Promise<number> => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);

test('on a phone of 320 px: sign in, see what is pending, set a rate, change it, remove it and sign out', async ({ browser }) => {
  const page = await (await browser.newContext({ viewport: { width: 320, height: 640 }, hasTouch: true })).newPage();
  await signIn(page, server.baseURL, PASSWORD);
  await expect(page.getByRole('heading', { level: 1, name: 'Resumen' })).toBeVisible();
  const pending = page.getByTestId('warning').filter({ hasText: 'Sin tasa' });
  await expect(pending).toContainText('MLC');
  await expect(page.getByTestId('warning').filter({ hasText: 'Sin datos de copias' }).getByRole('link', { name: 'Ver Sistema' })).toHaveAttribute('href', '/admin/system');
  await expect(page.getByRole('navigation', { name: 'Navegación principal' })).toHaveCount(0); // none of the public frame
  await pending.getByRole('link', { name: 'Ver Tasas' }).click();

  const row = page.locator('tr[data-code="USD"]');
  await expect(row).toContainText('Sin tasa');
  await row.getByRole('button', { name: 'Poner tasa de USD' }).click();
  const dialog = page.getByRole('dialog', { name: 'Tasa manual de USD' });
  await expect(dialog.getByLabel('CUP por unidad')).toBeFocused();
  await dialog.getByRole('button', { name: 'Guardar' }).click();
  await expect(dialog.getByText('Escribe un número mayor que cero')).toBeVisible();
  await dialog.getByLabel('CUP por unidad').fill('512,50');
  await dialog.getByLabel('Motivo').fill('prueba');
  await dialog.getByLabel('Hasta (opcional)').fill('2099-01-15T18:00');
  await dialog.getByRole('button', { name: 'Guardar' }).click();
  await expect(page.getByText('Listo: el sitio usa tu tasa de USD.')).toBeVisible();
  await expect(row).toContainText('hasta 15/01/2099, 18:00'); // the hour of Cuba, whatever the browser's

  await row.getByRole('button', { name: 'Cambiar la tasa manual de USD' }).click();
  await expect(dialog.getByLabel('CUP por unidad')).toHaveValue('512,50');
  await expect(dialog.getByLabel('Hasta (opcional)')).toHaveValue('2099-01-15T18:00');
  await dialog.getByLabel('CUP por unidad').fill('520');
  await dialog.getByRole('button', { name: 'Guardar' }).click();
  await expect(row).toContainText('520');
  const visitor = await (await browser.newContext()).newPage();
  await visitor.goto(`${server.baseURL}/rates`);
  await expect(visitor.locator('.rate-card[data-code="USD"]')).toContainText('520');

  await row.getByRole('button', { name: 'Quitar la tasa manual de USD' }).click();
  const question = page.getByRole('dialog', { name: '¿Quitar la tasa manual de USD?' });
  await expect(question).toContainText('USD se quedará sin tasa'); // the one it replaced does not come back
  await page.keyboard.press('Escape');
  await expect(question).toHaveCount(0);
  await expect(row).toContainText('520');
  await row.getByRole('button', { name: 'Quitar la tasa manual de USD' }).click();
  await question.getByRole('button', { name: 'Quitar' }).click();
  await expect(row).toContainText('Sin tasa');

  const menu = page.getByRole('navigation', { name: 'Administración' });
  await expect(menu).toBeHidden();
  await page.getByRole('button', { name: 'Menú' }).click();
  await expect(menu.getByRole('link', { name: 'Tasas' })).toHaveAttribute('aria-current', 'page');
  await menu.getByRole('link', { name: 'Seguridad' }).click();
  await expect(page.getByText('Tasa manual de USD: 520 CUP, quitada')).toBeVisible();
  await page.getByRole('button', { name: 'Menú' }).click();
  await page.getByRole('button', { name: 'Cerrar sesión' }).click();
  await expect(page.getByText('Sesión de administración cerrada.')).toBeVisible();
});

test('without scripts the menu of a phone still opens and signs out', async ({ browser }) => {
  const page = await (await browser.newContext({ viewport: { width: 390, height: 800 }, javaScriptEnabled: false })).newPage();
  await signIn(page, server.baseURL, PASSWORD);
  await page.getByRole('link', { name: 'Menú' }).click();
  await page.getByRole('button', { name: 'Cerrar sesión' }).click();
  await expect(page.getByText('Sesión de administración cerrada.')).toBeVisible();
});

test('"Cerrar las otras sesiones" closes the one left open elsewhere and keeps this one', async ({ browser }) => {
  const [here, elsewhere] = [await (await browser.newContext()).newPage(), await (await browser.newContext()).newPage()];
  await signIn(elsewhere, server.baseURL, PASSWORD);
  await expect(elsewhere).toHaveURL(`${server.baseURL}/admin`);
  await openPanel(here, server.baseURL, '/admin/security', PASSWORD);
  await here.getByRole('button', { name: 'Cerrar las otras sesiones' }).click();
  await expect(here.getByText('Se cerró la otra sesión.')).toBeVisible();
  await expect(here.getByRole('button', { name: 'Cerrar las otras sesiones' })).toHaveCount(0);
  await elsewhere.reload();
  await expect(elsewhere).toHaveURL(/\/admin\/login$/);
  await here.reload();
  await expect(here.getByRole('heading', { level: 1, name: 'Seguridad' })).toBeVisible();
});

test('Sistema tells a verified, a failed and an unknown backup apart, and Resumen follows', async ({ page }) => {
  await openPanel(page, server.baseURL, '/admin/system', PASSWORD);
  const backup = page.getByTestId('backup');
  await expect(backup).toHaveAttribute('data-state', 'UNKNOWN');
  const write = (value: object): void => writeFileSync(join(server.dataDir, 'backup-status.json'), JSON.stringify({ version: 1, ...value }));
  const ago = (hours: number): string => new Date(Date.now() - hours * 3_600_000).toISOString();
  write({ verifiedAt: ago(5), bytes: 4_200_000, failedAt: ago(1) });
  await page.reload();
  await expect(backup).toContainText('La última copia falló');
  write({ verifiedAt: ago(1), bytes: 4_200_000 });
  await page.reload();
  await expect(backup).toContainText('Copia comprobada');
  await expect(page.getByText('4,2 MB')).toBeVisible();
  await page.goto(`${server.baseURL}/admin`);
  await expect(page.getByTestId('warning').first()).toBeVisible();
  await expect(page.getByTestId('warning').filter({ hasText: /copia/i })).toHaveCount(0);
});

test('every screen: no serious axe finding and nothing sideways at 320, 390, 768 and 1280 px, light and dark', async ({ browser }) => {
  test.setTimeout(240_000);
  for (const colorScheme of ['light', 'dark'] as const) {
    const page = await (await browser.newContext({ colorScheme })).newPage();
    const errors: string[] = [];
    page.on('console', (message) => { if (message.type() === 'error') errors.push(message.text()); });
    page.on('pageerror', (error) => errors.push(error.message));
    await openPanel(page, server.baseURL, '/admin', PASSWORD);
    for (const width of [320, 390, 768, 1280]) {
      await page.setViewportSize({ width, height: 900 });
      for (const [name, path] of SCREENS) {
        await page.goto(server.baseURL + path);
        await expect(page.getByRole('heading', { level: 1, name })).toBeVisible();
        await expect(page.getByText('Cargando…')).toHaveCount(0);
        expect(await sideways(page), `${path} at ${width}`).toBeLessThanOrEqual(0);
        if (width < 820) expect((await page.getByRole('button', { name: 'Menú' }).boundingBox())?.height).toBeLessThanOrEqual(48); // one line
        if (path === '/admin/rates') await page.getByRole('button', { name: 'Poner tasa de EUR' }).click();
        const { violations } = await new AxeBuilder({ page }).analyze();
        expect(violations.filter(({ impact }) => impact === 'serious' || impact === 'critical').map(({ id }) => id), `${path} at ${width} ${colorScheme}`).toEqual([]);
        if (process.env['PANEL_SHOTS'] !== undefined) await page.screenshot({ path: join(process.env['PANEL_SHOTS'], `${name}-${width}-${colorScheme}.png`), fullPage: path !== '/admin/rates' });
      }
    }
    await page.goto(`${server.baseURL}/admin/unknown`);
    await expect(page.locator('main')).toHaveCount(1);
    expect(errors.filter((text) => !text.includes('404'))).toEqual([]); // no hydration difference, no refused style or script
  }
});

test('with the second step on, the password alone does not enter, a code works once, and a restart asks for it again', async ({ page, browser }) => {
  // An installation of its own: after a restart, the codes of the last minute do not work, in case one was used just before.
  await server.dispose();
  server = await TestServer.create();
  await server.start({}, MANUAL, ownerEnv(PASSWORD, { ADMIN_ACCESS: 'public', ADMIN_TOTP_SECRET: RFC_6238 }));
  const code = (): string => totpCode(parseTotpSecret(RFC_6238) as Buffer, totpStep(Date.now()));
  await signIn(page, server.baseURL, PASSWORD, '000000');
  await expect(page.getByText('El usuario, la contraseña o el código no son correctos.')).toBeVisible();
  const used = code();
  await signIn(page, server.baseURL, PASSWORD, used);
  await expect(page).toHaveURL(`${server.baseURL}/admin`);
  const second = await (await browser.newContext()).newPage();
  await signIn(second, server.baseURL, PASSWORD, used);
  await expect(second).toHaveURL(/status=invalid$/);
  await server.restart({}, MANUAL, ownerEnv(PASSWORD, { ADMIN_ACCESS: 'public', ADMIN_TOTP_SECRET: RFC_6238 }));
  await page.reload();
  await expect(page).toHaveURL(/\/admin\/login$/);
  expect(server.logText()).not.toContain(RFC_6238);
});

test('an installation that does not say it is private has no way in without the second step, and its site works', async ({ page }) => {
  await server.restart({}, MANUAL, ownerEnv(PASSWORD, { ADMIN_ACCESS: '' }));
  await page.goto(`${server.baseURL}/admin/login`);
  await expect(page.getByText('Falta configurar el segundo paso.')).toBeVisible();
  await expect(page.getByLabel('Contraseña')).toHaveCount(0);
  expect(server.logText()).toContain('ADMIN_TOTP_SECRET');
  await page.goto(server.baseURL);
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
});
