/** Author: Roberto Martin — www.getconnection.us */
import { randomBytes } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';
import { totpCode, totpStep } from '../../src/server/admin/totp.ts';
import { check, Client, docker, finish, note, PASSWORD, passwordHash, product, purchase, quiet, ready, run, sleep } from './lib.mjs';

/**
 * The public form of the installation: the reference nginx with its own configuration file, TLS, and behind it the stack of the Portainer example, whose
 * port is only on the loopback of this machine. The panel asks for the second step.
 *
 *   node tests/release/https.mjs <image> <nginx image>
 */

const [IMAGE, NGINX] = process.argv.slice(2);
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const PROJECT = `sc-rel-tls-${process.pid}`;
const [DIRECT, TLS, PLAIN] = [41131, 41132, 41133];
const ORIGIN = `https://sacacuenta.example.com:${TLS}`;
const at = { host: '127.0.0.1', port: TLS };
const work = mkdtempSync(join(tmpdir(), 'sc-rel-'));
const compose = (...args) => run('docker', ['compose', '-p', PROJECT, '--env-file', join(work, 'stack.env'), '-f', '-', ...args], { input: readFileSync(join(ROOT, 'docs/operations/portainer/compose.yaml')) });
const app = () => docker('ps', '-q', '--filter', `label=com.docker.compose.project=${PROJECT}`);
const MOUNTED = '/run/sacacuenta/admin-totp.key';
const web = `${PROJECT}-nginx`;
const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const seed20 = randomBytes(20);
const base32 = [...seed20].map((byte) => byte.toString(2).padStart(8, '0')).join('').match(/.{5}/g).map((bits) => ALPHABET[parseInt(bits, 2)]).join('');
const code = () => totpCode(seed20, totpStep(Date.now()));

try {
  for (const dir of ['secrets', 'tls']) mkdirSync(join(work, dir), { mode: 0o755 });
  chmodSync(work, 0o755);
  writeFileSync(join(work, 'secrets/admin-totp.key'), `${base32}\n`, { mode: 0o644 });
  run('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', '/CN=sacacuenta.example.com', '-addext', 'subjectAltName=DNS:sacacuenta.example.com', '-keyout', join(work, 'tls/privkey.pem'), '-out', join(work, 'tls/fullchain.pem')]);
  chmodSync(join(work, 'tls/privkey.pem'), 0o644);
  const conf = readFileSync(join(ROOT, 'docs/operations/nginx/sacacuenta.conf'), 'utf8');
  writeFileSync(join(work, 'sacacuenta.conf'), conf.replace('server sacacuenta-app:3000;', 'server app:3000;'));
  const env = { SACACUENTA_IMAGE: IMAGE, SACACUENTA_PUBLISH: `127.0.0.1:${DIRECT}`, SACACUENTA_SCRIPTS: join(ROOT, 'scripts'), SACACUENTA_SECRETS: join(work, 'secrets'), COOKIE_SECRET: randomBytes(32).toString('hex'), TRUST_PROXY: 'true', ADMIN_USERNAME: 'dueno', ADMIN_PASSWORD_HASH: `'${passwordHash()}'`, ADMIN_TOTP_SECRET_FILE: MOUNTED };
  writeFileSync(join(work, 'stack.env'), Object.entries(env).map(([k, v]) => `${k}=${v}\n`).join(''));
  compose('up', '-d', '--pull', 'never');
  await ready(new Client(`http://127.0.0.1:${DIRECT}`));
  docker('run', '-d', '--name', web, '--network', `${PROJECT}_default`, '-p', `127.0.0.1:${TLS}:443`, '-p', `127.0.0.1:${PLAIN}:80`, '-v', `${work}/sacacuenta.conf:/etc/nginx/conf.d/default.conf:ro`, '-v', `${work}/tls:/etc/nginx/tls:ro`, NGINX);
  const visitor = new Client(ORIGIN, { at });
  await ready(visitor);

  const home = await visitor.get('/');
  check('HTTPS answers, with HSTS and the policy of the application once', home.status === 200 && home.headers['strict-transport-security'] === 'max-age=31536000' && /nonce-/.test(home.headers['content-security-policy']));
  const plain = await new Client('http://sacacuenta.example.com', { at: { host: '127.0.0.1', port: PLAIN } }).get('/products?a=1');
  check('HTTP only sends to HTTPS', plain.status === 308 && plain.headers.location === 'https://sacacuenta.example.com/products?a=1');
  await visitor.ok('POST', '/api/products', product('Café', purchase('12.5', 'USD', 10, '2026-05-01', '410')));
  check('the cookie of the visitor is only for HTTPS', [...visitor.cookies.keys()].join() === '__Host-sc_session');
  const forged = new Client(ORIGIN, { at });
  const answer = await forged.send('POST', '/api/products', product('X', purchase('1', 'CUP', 1, '2026-05-01')), { origin: 'https://other.example', 'x-forwarded-host': 'other.example', 'x-forwarded-proto': 'http' });
  check('a request from another site is refused, also with forged proxy headers', answer.status === 403, String(answer.status));
  let status = 0;
  for (let n = 0; n < 12 && status !== 429; n += 1) ({ status } = await forged.send('POST', '/api/admin/session', { username: 'dueno', password: 'no', code: '000000' }, { 'x-forwarded-for': `203.0.113.${n}` }));
  check('the limit of sign-ins is not avoided with forged addresses', status === 429, String(status));
  compose('restart');
  await ready(visitor);

  const browser = await chromium.launch({ args: ['--host-resolver-rules=MAP sacacuenta.example.com 127.0.0.1'] });
  try {
    const page = await (await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 390, height: 800 } })).newPage();
    const errors = [];
    page.on('console', (message) => message.type() === 'error' && errors.push(message.text()));
    const enter = async (value) => {
      await page.goto(`${ORIGIN}/admin/login`);
      await page.getByLabel('Usuario').fill('dueno');
      await page.getByLabel('Contraseña').fill(PASSWORD);
      await page.getByLabel('Código de tu aplicación').fill(value);
      await page.getByRole('button', { name: 'Entrar' }).click();
      await page.waitForURL((url) => url.pathname === '/admin' || url.search.includes('status='));
      return new URL(page.url()).pathname === '/admin';
    };
    check('the panel refuses a wrong code', !(await enter(code() === '000000' ? '000001' : '000000')));
    check('and opens with the right one', await enter(code()));
    check('its cookie is only for HTTPS', (await page.context().cookies()).some(({ name, secure, httpOnly }) => name === '__Host-sc_admin' && secure && httpOnly));
    for (const path of ['/admin', '/admin/rates', '/admin/eltoque', '/admin/metrics', '/admin/security', '/admin/system', '/', '/rates', '/products', '/products/new', '/privacy']) {
      await page.goto(ORIGIN + path, { waitUntil: 'networkidle' });
      if ((await page.locator('h1').count()) !== 1) check(path, false);
    }
    check('every screen opens without an error of the browser', errors.length === 0, errors.join('; '));

    // A copy of more than the megabyte that nginx lets through at once.
    const seed = (await visitor.get('/api/products/backup')).json;
    const copy = { ...seed, products: Array.from({ length: 1200 }, (_, i) => ({ ...seed.products[0], id: `00000000-0000-4000-8000-${i.toString(16).padStart(12, '0')}`, name: `Producto ${i}`, notes: randomBytes(700).toString('base64') })) };
    const bytes = Buffer.from(JSON.stringify(copy));
    await page.goto(`${ORIGIN}/products/backup`);
    await page.locator('input[type=file]').setInputFiles({ name: 'copia.json', mimeType: 'application/json', buffer: bytes });
    const bring = page.locator('.product-actions .button--main');
    await bring.waitFor({ timeout: 60_000 });
    const [done] = await Promise.all([page.waitForResponse((r) => r.url().endsWith('/api/products/import')), bring.click()]);
    const back = await page.evaluate(async () => (await fetch('/api/products/backup')).json());
    check('a large copy goes in and out through nginx', done.ok() && back.products.length === 1200, `${(bytes.length / 1e6).toFixed(1)} MB`);
  } finally {
    await browser.close();
  }

  compose('stop');
  const down = await visitor.get('/');
  check('while the application is stopped nginx answers, with the protective headers', [502, 504].includes(down.status) && down.headers['x-frame-options'] === 'DENY', String(down.status));
  compose('start');
  await ready(visitor);
  check('and it comes back by itself', (await visitor.get('/api/products?limit=1')).json.data.length === 1);
  const address = () => docker('inspect', app(), '--format', '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}');
  const was = address();
  compose('rm', '--stop', '--force'); // an update that replaces the container
  const other = `${PROJECT}-other`;
  docker('run', '-d', '--name', other, '--network', `${PROJECT}_default`, '--entrypoint', 'sleep', IMAGE, '300'); // takes the free address
  compose('up', '-d', '--pull', 'never');
  await ready(new Client(`http://127.0.0.1:${DIRECT}`));
  const before = (await visitor.get('/ready')).status;
  docker('exec', web, 'nginx', '-s', 'reload');
  await sleep(1000);
  check('after the container is replaced nginx reaches it, with a reload', (await visitor.get('/ready')).status === 200, `address ${was} -> ${address()}, before the reload ${before}`);
  const lines = quiet('logs', web);
  check('the log of nginx has no query and no secret', !(lines.stdout + lines.stderr).includes('?a=1') && !(lines.stdout + lines.stderr).includes(PASSWORD));
} catch (error) {
  check('the rehearsal ended', false, String(error.stderr ?? error.stack));
  note(quiet('logs', '--tail', '5', web).stderr);
} finally {
  if (process.env.KEEP === undefined) {
    quiet('rm', '-f', web, `${PROJECT}-other`, ...docker('ps', '-aq', '--filter', `label=com.docker.compose.project=${PROJECT}`).split('\n').filter(Boolean));
    quiet('volume', 'rm', `${PROJECT}_sacacuenta-data`, `${PROJECT}_sacacuenta-backups`);
    quiet('network', 'rm', `${PROJECT}_default`);
    rmSync(work, { recursive: true, force: true });
  }
}
finish();
