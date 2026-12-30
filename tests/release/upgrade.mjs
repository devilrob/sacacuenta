/** Author: Roberto Martin — www.getconnection.us */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { check, Client, docker, finish, note, PASSWORD, passwordHash, product, purchase, quiet, ready, run, sleep } from './lib.mjs';

/**
 * The upgrade of a real installation: the published 1.0.2 with visitors, purchases, corrections, manual rates and an administrator with an open session;
 * backup, candidate, rollback, and the upgrade again.
 *
 *   node tests/release/upgrade.mjs <image of 1.0.2> <image of the candidate>
 *
 * The first version runs with the `compose.yaml` of its own tag, and the candidate with `docs/operations/portainer/compose.yaml`, given to Compose on its
 * standard input as Portainer does. The data are compared with the commands of RUNBOOK.md, section 5.4, taken from the document itself.
 */

const [OLD, NEW] = process.argv.slice(2);
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const PROJECT = `sc-rel-up-${process.pid}`;
const [DATA, BACKUPS] = [`${PROJECT}_sacacuenta-data`, `${PROJECT}_sacacuenta-backups`];
const PORT = 41101;
const ORIGIN = `http://127.0.0.1:${PORT}`;
const work = mkdtempSync(join(tmpdir(), 'sc-rel-'));
const HASH = passwordHash();
const SECRET = randomBytes(32).toString('hex');

const envFile = join(work, 'stack.env');
const configure = (extra) => writeFileSync(envFile, Object.entries({ COOKIE_SECRET: SECRET, RATE_PROVIDER: 'manual', ADMIN_USERNAME: 'dueno', ADMIN_PASSWORD_HASH: `'${HASH}'`, ...extra }).map(([k, v]) => `${k}=${v}\n`).join(''));
const oldFile = join(work, 'old.yaml');
const override = join(work, 'override.yaml');
const oldCompose = (...args) => run('docker', ['compose', '-p', PROJECT, '--env-file', envFile, '-f', oldFile, '-f', override, ...args], { env: { ...process.env, SACACUENTA_VERSION: '1.0.2' } });
const newCompose = (...args) => run('docker', ['compose', '-p', PROJECT, '--env-file', envFile, '-f', '-', ...args], { input: readFileSync(join(ROOT, 'docs/operations/portainer/compose.yaml')) });
const app = () => docker('ps', '-q', '--filter', `label=com.docker.compose.project=${PROJECT}`);

const runbook = readFileSync(join(ROOT, 'docs/operations/RUNBOOK.md'), 'utf8');
const PRINT = /SC_FP_JS='([^']+)'/.exec(runbook)[1];
const printed = (file = '/data/sacacuenta.sqlite') => docker('exec', app(), 'node', '-e', PRINT, file).split('\n');
/** `sc_changed` of the runbook. */
const changed = (before, after) => before.filter((line) => /^(table|column|migration) /.test(line) && !after.includes(line)).map((line) => line.split(' ').slice(0, 2).join(' '));
const sql = (text) => docker('exec', app(), 'node', '-e', 'const{DatabaseSync}=require("node:sqlite");const d=new DatabaseSync("/data/sacacuenta.sqlite",{timeout:5000});const s=d.prepare(process.argv[1]);console.log(JSON.stringify(/^select/i.test(process.argv[1])?s.all():s.run()))', text);
/** Everything that was there, with the same value. The age of a rate is the only thing that time changes. */
const differences = (before, after, path = '') => {
  if (before !== null && typeof before === 'object' && after !== null && typeof after === 'object') return Object.keys(before).filter((key) => key !== 'ageSeconds' && key !== 'generatedAt').flatMap((key) => differences(before[key], after[key], `${path}.${key}`));
  return isDeepStrictEqual(before, after) ? [] : [`${path}: ${JSON.stringify(before)} -> ${JSON.stringify(after)}`];
};
const signIn = async (client) => (await client.send('POST', '/api/admin/session', { username: 'dueno', password: PASSWORD })).status;
const backup = () => /backup: (\S+)/.exec(docker('exec', app(), 'sh', '/ops/backup.sh', '--backup-dir', '/backups'))[1];

/** The products of a visitor by the interface that both versions have, a page at a time. */
async function productsOf(client) {
  const found = [];
  let cursor = null;
  do {
    const { json } = await client.get(`/api/products?limit=50${cursor === null ? '' : `&cursor=${encodeURIComponent(cursor)}`}`);
    found.push(...json.data);
    cursor = json.meta?.nextCursor ?? null;
  } while (cursor !== null);
  const whole = [];
  for (const { id } of found) whole.push((await client.get(`/api/products/${id}`)).json.data);
  return whole;
}

const visitors = Array.from({ length: 4 }, () => new Client(ORIGIN));
const owner = new Client(ORIGIN);

async function fill() {
  await signIn(owner).then((status) => check('1.0.2: the administrator signs in', status < 300, String(status)));
  const later = new Date(Date.now() + 30 * 86_400_000).toISOString();
  const rate = (code, mode, cupPerUnit, expiresAt = null) => owner.ok('POST', '/api/admin/rates/manual', { code, mode, cupPerUnit, reason: 'Ensayo', expiresAt });
  await rate('USD', 'OVERRIDE', '512.345678');
  await rate('EUR', 'FALLBACK', '560.5', later);
  await rate('MLC', 'OVERRIDE', '400');
  const { manualRate } = await rate('MXN', 'OVERRIDE', '25.5');
  await owner.ok('POST', `/api/admin/rates/manual/${manualRate.id}/revoke`, {});
  const made = [];
  for (const [v, visitor] of visitors.slice(0, 3).entries()) {
    for (const [i, [body, corrections]] of [
      [product('Café ñ 😀', purchase('12.50', 'USD', 24, '2026-03-01', '355.500000'), { notes: 'Nota\nde dos líneas' }), 0],
      [product('Arroz', purchase('710.00', 'EUR', 10, '2026-02-10', '401.123456', 'PER_LOT'), { marginMode: 'MARGIN_ON_PRICE', marginPercent: '20.50', roundingMode: 'UP', roundingStep: '5', additionalCosts: [{ label: 'Flete', amount: '5.00', currency: 'CUP', basis: 'PER_LOT' }, { label: 'Bolsa', amount: '0.10', currency: 'USD', basis: 'PER_UNIT' }] }), 2],
      [product('Jabón', purchase('150', 'CUP', 100, '2026-04-02')), 0],
      [product('Aceite', purchase('3.333333', 'MLC', 7, '2026-05-02')), 1],
      [product('Sin tasa hoy', purchase('90', 'MXN', 3, '2026-05-03', '24')), 0],
      [product('Borrado', purchase('1', 'USD', 1, '2026-01-02', '350')), 0],
    ].entries()) {
      const { id } = await visitor.ok('POST', '/api/products', { ...body, name: `${body.name} ${v}` });
      for (let n = 0; n < corrections; n += 1) await visitor.ok('POST', `/api/products/${id}/corrections`, { reason: `Corrección ${n}`, acquisition: { ...body.acquisition, purchaseAmount: String(700 + n) } });
      if (i === 0) await visitor.ok('PATCH', `/api/products/${id}`, { quantityOnHand: 5, marginPercent: '45.25' });
      if (i === 5) await visitor.ok('DELETE', `/api/products/${id}`);
      made.push(id);
    }
  }
  await visitors[3].get('/api/session'); // a visitor without products
  // As 1.0.2 stored what elTOQUE sent.
  const at = new Date(Date.now() - 3_600_000).toISOString();
  for (const [n, [code, value]] of [['USD', '500.00'], ['EUR', '555.00'], ['CAD', '350.25']].entries()) sql(`INSERT INTO rate_snapshots (id, set_id, code, cup_per_unit, observed_at, fetched_at, source, source_ref, is_mock, created_at) VALUES ('00000000-0000-4000-8000-00000000000${n}', '00000000-0000-4000-9000-000000000000', '${code}', '${value}', '${at}', '${at}', 'eltoque', NULL, 0, '${at}')`);
  return made.length;
}
const everything = async () => ({ products: await Promise.all(visitors.map(productsOf)), rates: (await visitors[3].get('/api/rates')).json });

try {
  writeFileSync(oldFile, run('git', ['-C', ROOT, 'show', 'v1.0.2:compose.yaml']).replace(/image: sacacuenta:.*/, `image: ${OLD}`).replace(/ {4}build:\n(?: {6}.*\n)+/, ''));
  mkdirSync(join(work, 'secrets'), { mode: 0o755 });
  writeFileSync(override, `services:\n  app:\n    ports: !override ["127.0.0.1:${PORT}:3000"]\n    environment: {ADMIN_USERNAME: "\${ADMIN_USERNAME}", ADMIN_PASSWORD_HASH: "\${ADMIN_PASSWORD_HASH}"}\n    volumes: ["sacacuenta-backups:/backups", "${ROOT}/scripts:/ops:ro"]\nvolumes:\n  sacacuenta-backups:\n`);
  configure({});
  oldCompose('up', '-d', '--no-build', '--pull', 'never');
  await ready(owner);
  docker('run', '--rm', '-u', '0', '--network', 'none', '--entrypoint', 'sh', '-v', `${BACKUPS}:/backups`, OLD, '-c', 'chown 10001:10001 /backups && chmod 700 /backups');
  check('1.0.2 runs from the published image', (await owner.get('/version')).json.version === '1.0.2', docker('inspect', app(), '--format', '{{.Image}}'));
  note(`${await fill()} products created, one of each visitor deleted`);
  const before = await everything();
  const saved = backup();
  const printBefore = printed();
  check('the backup equals the live database', changed(printBefore, printed(saved)).length === 0, saved);

  console.log('\nUpgrade, with nothing about the second step configured');
  const stack = { SACACUENTA_IMAGE: NEW, SACACUENTA_PUBLISH: `127.0.0.1:${PORT}`, SACACUENTA_SCRIPTS: join(ROOT, 'scripts'), SACACUENTA_SECRETS: join(work, 'secrets') };
  configure(stack);
  const started = Date.now();
  newCompose('up', '-d', '--pull', 'never', '--remove-orphans');
  await ready(owner);
  note(`replaced and ready in ${((Date.now() - started) / 1000).toFixed(1)} s`);
  const printAfter = printed();
  note(`changed in the comparison of the runbook: ${changed(printBefore, printAfter).join(', ')}`);
  check('only the log and the closed sessions of the administrator changed', changed(printBefore, printAfter).every((line) => /^(table admin_audit|column admin_audit\.\w+|column admin_sessions\.revoked_at)$/.test(line)));
  check('the ten new migrations were applied', printAfter.filter((line) => line.startsWith('migration ')).length === 20);
  const after = await everything();
  const lost = differences(before.products, after.products);
  check(`every product, purchase, correction, cost, quantity and setting of every visitor is as it was`, lost.length === 0, `${before.products.flat().length} products`);
  for (const line of lost.slice(0, 20)) note(line);
  const moved = differences(before.rates, after.rates);
  check('the public rates are the same', moved.length === 0, moved.join('; '));
  const manual = (rates) => rates.data.rates.filter(({ source }) => source === 'manual').map(({ code, cupPerUnit, status }) => [code, cupPerUnit, status]);
  check('the manual rates apply as before', manual(before.rates).length > 0 && isDeepStrictEqual(manual(before.rates), manual(after.rates)), JSON.stringify(manual(after.rates)));
  const origins = JSON.parse(sql('SELECT rate_snapshot_source AS source, count(*) AS n FROM product_acquisition_versions GROUP BY 1'));
  check('no old purchase gained an origin that nobody recorded', !origins.some(({ source }) => source === 'eltoque' || source === 'manual'), JSON.stringify(origins));
  check('the earlier session of the administrator is closed', (await owner.get('/api/admin/session')).status === 401);
  check('nobody signs in without the second step or ADMIN_ACCESS=private', (await signIn(owner)) === 503);
  check('advertising is off', (await owner.get('/api/ads')).status === 404);

  console.log('\nWith ADMIN_ACCESS=private');
  configure({ ...stack, ADMIN_ACCESS: 'private' });
  newCompose('up', '-d', '--pull', 'never');
  await ready(owner);
  check('the same user and password enter', (await signIn(owner)) < 300);
  const panel = (await owner.get('/api/admin/rates')).json.data;
  check('the panel has the manual rates with their mode and end date', panel.manualRates.length === 3 && panel.manualRates.filter(({ expiresAt }) => expiresAt !== null).length === 1);
  const one = after.products[0].find(({ name }) => name.startsWith('Jabón'));
  await visitors[0].ok('POST', `/api/products/${one.id}/purchases`, { acquisition: purchase('160', 'CUP', 50, '2026-06-01'), seen: { version: 1, quantityOnHand: one.quantityOnHand } });
  check('an old product takes another purchase', (await visitors[0].get(`/api/products/${one.id}`)).json.data.quantityOnHand === 150);
  const copy = (await visitors[1].get('/api/products/backup')).json;
  const other = new Client(ORIGIN);
  const { plan } = await other.ok('POST', '/api/products/import/preview', { backup: copy });
  await other.ok('POST', '/api/products/import', { backup: copy, plan });
  check('a copy of old products opens in another browser', (await productsOf(other)).length === copy.products.length && copy.products.length === 5);
  backup();
  check('the panel tells the verified backup', (await owner.get('/api/admin/system')).json.data.backup.state === 'VERIFIED');
  await sleep(200);
  for (let n = 0; n < 40 && docker('inspect', app(), '--format', '{{.State.Health.Status}}') !== 'healthy'; n += 1) await sleep(1000);
  check('Docker reports it healthy', docker('inspect', app(), '--format', '{{.State.Health.Status}}') === 'healthy');

  console.log('\nRollback');
  newCompose('down');
  configure({});
  const refused = quiet('run', '--rm', '--network', 'none', '-e', `COOKIE_SECRET=${SECRET}`, '-e', 'RATE_PROVIDER=manual', '-v', `${DATA}:/data`, OLD);
  check('1.0.2 refuses the database of 1.1.0', refused.status !== 0 && /not in the migration set/.test(refused.stderr + refused.stdout), `exit ${refused.status}`);
  const restore = (image, file) => quiet('run', '--rm', '--network', 'none', '--read-only', '--tmpfs', '/tmp', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--entrypoint', 'sh', '-v', `${DATA}:/data`, '-v', `${BACKUPS}:/backups:ro`, '-v', `${ROOT}/scripts:/ops:ro`, image, '/ops/restore.sh', file);
  const restored = restore(OLD, saved);
  check('the backup is restored with the image of 1.0.2', restored.status === 0 && /integrity_check: ok/.test(restored.stdout), restored.stderr.trim());
  oldCompose('up', '-d', '--no-build', '--pull', 'never');
  await ready(owner);
  check('the database is exactly the one of before', changed(printBefore, printed()).length === 0 && changed(printed(), printBefore).length === 0);
  check('every visitor has their products', differences(before.products, (await everything()).products).length === 0);
  check('the administrator signs in to 1.0.2', (await signIn(owner)) < 300);

  console.log('\nUpgrade again, and the restore of 1.1.0');
  oldCompose('down');
  configure({ ...stack, ADMIN_ACCESS: 'private' });
  newCompose('up', '-d', '--pull', 'never');
  await ready(owner);
  check('every visitor has their products', differences(before.products, (await everything()).products).length === 0);
  await signIn(owner);
  const current = backup();
  const printCurrent = printed();
  await visitors[2].ok('POST', '/api/products', product('Después de la copia', purchase('1', 'CUP', 1, '2026-06-01')));
  const stop = restore(NEW, current);
  check('restore refuses while the application runs', stop.status === 3, `exit ${stop.status}`);
  newCompose('down');
  check('the backup is restored with the candidate', restore(NEW, current).status === 0);
  newCompose('up', '-d', '--pull', 'never');
  await ready(owner);
  check('what was written after the backup is not there', (await productsOf(visitors[2])).length === before.products[2].length);
  check('the session in the backup does not work', (await owner.get('/api/admin/session')).status === 401);
  check('nothing else changed, except the count of what this rehearsal looked at', changed(printCurrent, printed()).every((line) => /admin_audit|admin_sessions\.revoked_at|daily_counters/.test(line)), changed(printCurrent, printed()).join(', '));
} catch (error) {
  check('the rehearsal ended', false, String(error.stderr ?? error.stack));
} finally {
  if (process.env.KEEP === undefined) {
    quiet('rm', '-f', ...docker('ps', '-aq', '--filter', `label=com.docker.compose.project=${PROJECT}`).split('\n').filter(Boolean));
    quiet('volume', 'rm', DATA, BACKUPS);
    quiet('network', 'rm', `${PROJECT}_default`);
    rmSync(work, { recursive: true, force: true });
  }
}
finish();
