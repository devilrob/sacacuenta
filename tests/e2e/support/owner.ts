/** Author: Roberto Martin — www.getconnection.us */
import { randomBytes, scryptSync } from 'node:crypto';
import { expect, type Page } from '@playwright/test';
import { formatScryptPhc } from '../../../src/server/config/admin';
import type { AdminEnv } from './harness';

/** The Owner of the test server. Every start of the application closes the sessions, so after a restart the panel asks to sign in again. */

export const OWNER = 'operator';

/** The settings of a private installation without a second step; `extra` changes them. */
export function ownerEnv(password: string, extra: Partial<AdminEnv> = {}): AdminEnv {
  const salt = randomBytes(16);
  const hash = scryptSync(password.normalize('NFC'), salt, 32, { N: 2 ** 17, r: 8, p: 1, maxmem: 2 ** 28 + 2 ** 20 });
  return { ADMIN_USERNAME: OWNER, ADMIN_PASSWORD_HASH: formatScryptPhc({ log2N: 17, r: 8, p: 1, salt, hash }), ADMIN_ACCESS: 'private', ...extra };
}

export async function signIn(page: Page, baseURL: string, password: string, code?: string): Promise<void> {
  await page.goto(`${baseURL}/admin/login`);
  await page.getByLabel('Usuario').fill(OWNER);
  await page.getByLabel('Contraseña').fill(password);
  if (code !== undefined) await page.getByLabel('Código de tu aplicación').fill(code);
  await page.getByRole('button', { name: 'Entrar' }).click();
}

/** Opens a page of the panel, signing in when the server asks for it. */
export async function openPanel(page: Page, baseURL: string, path: string, password: string): Promise<void> {
  await page.goto(baseURL + path);
  if (!new URL(page.url()).pathname.startsWith('/admin/login')) return;
  await signIn(page, baseURL, password);
  await expect(page).toHaveURL(`${baseURL}/admin`);
  await page.goto(baseURL + path);
}
