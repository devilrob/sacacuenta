/** Author: Roberto Martin — www.getconnection.us */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { Agent } from 'node:http';
import { Agent as SecureAgent } from 'node:https';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import { check, Client, docker, finish, note, product, purchase, quiet, ready, sleep } from './lib.mjs';

/**
 * Bounded measurements of one image, whose process uses only two CPUs, on this machine's loopback. With the image of nginx, `users` goes through it and TLS.
 *
 *   node tests/release/load.mjs <image> users|sqlite|copy|recovery [<nginx image>]
 *
 * They tell what this machine did with this workload, not what another one will do.
 */

const [IMAGE, WHAT, NGINX] = process.argv.slice(2);
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const NAME = `sc-rel-${WHAT}-${process.pid}`;
const PORT = { users: 41111, sqlite: 41112, copy: 41113, recovery: 41114 }[WHAT];
const ORIGIN = `http://127.0.0.1:${PORT}`;
const work = mkdtempSync(join(tmpdir(), 'sc-rel-'));
const agent = new Agent({ keepAlive: true, maxSockets: 512 });
const secure = new SecureAgent({ keepAlive: true, maxSockets: 512 });
const client = () => new Client(ORIGIN, { agent });
const visitor = () => (NGINX === undefined ? client() : new Client('https://sacacuenta.example.com', { agent: secure, at: { host: '127.0.0.1', port: PORT + 100 } }));
const start = (...more) => {
  docker('run', '-d', '--name', NAME, '--read-only', '--tmpfs', '/tmp', '--cap-drop', 'ALL', '-p', `127.0.0.1:${PORT}:3000`, '-v', `${ROOT}/scripts:/ops:ro`,
    '-e', `COOKIE_SECRET=${randomBytes(32).toString('hex')}`, '-e', 'RATE_PROVIDER=manual', '-e', 'ADS_ENABLED=false', ...(more.length > 0 ? more : ['-v', `${NAME}:/data`]), IMAGE);
  twoCpus();
};
/** Limits of memory and CPU need cgroups, which Docker without root does not always have; this works everywhere. */
const twoCpus = () => docker('exec', NAME, 'taskset', '-acp', '0,1', '1');
const inside = (code, ...args) => docker('exec', NAME, 'node', '-e', code, ...args);
const megabytes = (bytes) => `${Math.round(bytes / 1e6)} MB`;
const usage = () => {
  const [peak, now, ticks] = inside('const r=(f)=>require("fs").readFileSync("/proc/1/"+f,"utf8"),k=(n)=>r("status").match(new RegExp(n+":[^0-9]*([0-9]+)"))[1]*1024;const t=r("stat").split(") ")[1].split(" ");console.log(k("VmHWM"),k("VmRSS"),Number(t[11])+Number(t[12]))').split(' ').map(Number);
  return { peak, now, cpu: ticks / 100 };
};
const rows = (sql) => JSON.parse(inside('const{DatabaseSync}=require("node:sqlite");const d=new DatabaseSync("/data/sacacuenta.sqlite",{readOnly:true});console.log(JSON.stringify(d.prepare(process.argv[1]).all()))', sql));
const errorsLogged = () => (quiet('logs', NAME).stdout + quiet('logs', NAME).stderr).split('\n').filter((line) => line.includes('"level":"error"')).length;

const quantile = (sorted, q) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))] ?? 0;
const summary = (times) => {
  const sorted = times.toSorted((a, b) => a - b);
  return `median ${quantile(sorted, 0.5).toFixed(0)} ms, 95 % ${quantile(sorted, 0.95).toFixed(0)}, 99 % ${quantile(sorted, 0.99).toFixed(0)}, longest ${(sorted.at(-1) ?? 0).toFixed(0)}`;
};
class Meter {
  times = new Map();
  bad = [];
  async do(kind, action, expected = (status) => status < 300) {
    const from = performance.now();
    let status;
    let answer = null;
    try {
      answer = await action();
      status = answer.status;
    } catch (error) {
      status = String(error.code ?? error);
    }
    this.times.set(kind, [...(this.times.get(kind) ?? []), performance.now() - from]);
    if (!expected(status)) this.bad.push(`${kind} ${status}`);
    return answer;
  }
  get all() {
    return [...this.times.values()].flat();
  }
}
const add = (who, name) => who.ok('POST', '/api/products', product(name, purchase('12.5', 'USD', 10, '2026-05-01', '410')));

/** What a merchant does: looks at the calculator and the rates, opens the list and a product, and now and then writes. */
async function visit(who, mine, meter, until, think) {
  for (let turn = Math.floor(Math.random() * 8); performance.now() < until; turn += 1) {
    if (think) await sleep(500 + Math.random() * 2000);
    if (performance.now() >= until) return;
    const id = mine[Math.floor(Math.random() * mine.length)];
    if (turn % 8 === 0) await meter.do('calculator page', () => who.get('/'));
    else if (turn % 8 === 1) await meter.do('rates', () => who.get('/api/rates'));
    else if (turn % 8 === 2 || turn % 8 === 5) await meter.do('product list', () => who.get('/api/products/overview'));
    else if (turn % 8 === 3) await meter.do('product', () => who.get(`/api/products/${id}`));
    else if (turn % 8 === 4) await meter.do('rates page', () => who.get('/rates'));
    else if (turn % 8 === 6) await meter.do('change a product', () => who.send('PATCH', `/api/products/${id}`, { marginPercent: String(20 + (turn % 30)) }));
    else await meter.do('new product', () => who.send('POST', '/api/products', product(`Nuevo ${turn}`, purchase('12.5', 'USD', 10, '2026-05-01', '410'))));
  }
}

/** The reference configuration, with a certificate of this moment. */
async function throughNginx() {
  docker('network', 'create', NAME);
  docker('network', 'connect', '--alias', 'app', NAME, NAME);
  const tls = join(work, 'tls');
  spawnSync('sh', ['-c', 'umask 022; mkdir "$1" && openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj /CN=sacacuenta.example.com -keyout "$1/privkey.pem" -out "$1/fullchain.pem" && chmod 644 "$1"/* && chmod 755 "$1" "$1/.."', 'sh', tls]);
  writeFileSync(join(work, 'default.conf'), readFileSync(join(ROOT, 'docs/operations/nginx/sacacuenta.conf'), 'utf8').replace('sacacuenta-app:3000', 'app:3000'));
  docker('run', '-d', '--name', `${NAME}-nginx`, '--network', NAME, '-p', `127.0.0.1:${PORT + 100}:443`, '-v', `${work}/default.conf:/etc/nginx/conf.d/default.conf:ro`, '-v', `${tls}:/etc/nginx/tls:ro`, NGINX);
  await ready(visitor());
}

const measure = {
  async users() {
    start(...(NGINX === undefined ? [] : ['-e', 'TRUST_PROXY=true', '-v', `${NAME}:/data`]));
    const first = await ready(client());
    if (NGINX !== undefined) await throughNginx();
    note(`ready ${first} ms after the container started, with an empty database; memory ${megabytes(usage().now)}`);
    const people = [];
    for (let n = 0; n < 200; n += 1) {
      const who = visitor();
      await add(who, 'Semilla');
      const seed = (await who.get('/api/products/backup')).json;
      const backup = { ...seed, products: Array.from({ length: 14 }, (_, i) => ({ ...seed.products[0], id: `00000000-0000-4000-8000-${(n * 100 + i).toString(16).padStart(12, '0')}`, name: `Producto ${i}` })) };
      await who.ok('POST', '/api/products/import', { backup, plan: (await who.ok('POST', '/api/products/import/preview', { backup })).plan });
      people.push({ who, mine: (await who.get('/api/products?limit=50')).json.data.map(({ id }) => id) });
    }
    for (const [count, think, seconds] of [[10, true, 10], [50, true, 10], [200, true, 15], [32, false, 10]]) {
      const [meter, before, from] = [new Meter(), usage(), performance.now()];
      const until = from + seconds * 1000;
      await Promise.all(people.slice(0, count).map(({ who, mine }) => visit(who, mine, meter, until, think)));
      const [took, after] = [(performance.now() - from) / 1000, usage()];
      check(`${count} people ${think ? 'with pauses of 0.5 to 2.5 s' : 'without any pause'}: no error`, meter.bad.length === 0, meter.bad.slice(0, 5).join(', '));
      note(`${(meter.all.length / took).toFixed(0)} requests/s; ${summary(meter.all)}; ${((after.cpu - before.cpu) / took).toFixed(2)} CPU; memory ${megabytes(after.now)}`);
      for (const [kind, times] of meter.times) note(`  ${kind}: ${times.length}; ${summary(times)}`);
    }
    note(`highest memory ${megabytes(usage().peak)}; ${errorsLogged()} errors in the log; ${Client.again} requests sent again on a new connection`);
  },

  async sqlite() {
    start();
    await ready(client());
    // The same product, from ten windows of one person: each purchase says what it saw, so exactly one of every ten can enter.
    const who = client();
    const { id } = await add(who, 'Disputado');
    let entered = 0;
    for (let round = 0; round < 20; round += 1) {
      const { quantityOnHand, acquisition } = (await who.get(`/api/products/${id}`)).json.data;
      const answers = await Promise.all(Array.from({ length: 10 }, () => who.send('POST', `/api/products/${id}/purchases`, { acquisition: purchase('13', 'USD', 2, '2026-05-02', '410'), seen: { version: acquisition.version, quantityOnHand } })));
      entered += answers.filter(({ status }) => status === 201).length;
      if (!answers.every(({ status }) => status === 201 || status === 409)) check('an unexpected answer', false, answers.map(({ status }) => status).join());
    }
    check('200 purchases of one product, ten at a time: one of each ten enters', entered === 20, `${entered}`);
    check('and the quantity is what entered', (await who.get(`/api/products/${id}`)).json.data.quantityOnHand === 10 + 2 * entered);
    // Forty people write at once, without pause, while backups are made one after another.
    const [meter, people] = [new Meter(), Array.from({ length: 40 }, client)];
    const until = performance.now() + 15_000;
    let made = 0;
    const writing = Promise.all(people.map(async (one) => {
      while (performance.now() < until) if ((await meter.do('write', () => one.send('POST', '/api/products', product('Paralelo', purchase('1', 'CUP', 1, '2026-05-01')))))?.status === 201) made += 1;
    }));
    let backups = 0;
    const { spawn } = await import('node:child_process');
    while (performance.now() < until) {
      const code = await new Promise((done) => spawn('docker', ['exec', NAME, 'sh', '/ops/backup.sh'], { stdio: 'ignore' }).on('close', done));
      if (code === 0) backups += 1;
      else check('a backup', false, `exit ${code}`);
    }
    await writing;
    check('40 people writing at once during backups: no error', meter.bad.length === 0 && backups > 0, `${made} products, ${backups} verified backups, ${meter.bad.slice(0, 3).join()}`);
    note(`${(meter.all.length / 15).toFixed(0)} writes/s; ${summary(meter.all)}`);
    check('every write that was confirmed is stored, and no other', rows("SELECT count(*) AS n FROM products WHERE name = 'Paralelo'")[0].n === made);
    check('the database is sound', rows('PRAGMA integrity_check')[0].integrity_check === 'ok');
  },

  async copy() {
    const { chromium } = await import('@playwright/test');
    start();
    await ready(client());
    const browser = await chromium.launch();
    try {
      for (const [count, notes] of [[500, 200], [5000, 200]]) {
        const who = client();
        await who.ok('POST', '/api/products', product('Semilla', purchase('10', 'USD', 3, '2026-01-10', '410')));
        const seed = (await who.get('/api/products/backup')).json;
        for (let from = 0; from < count - 1; from += 250) {
          const products = Array.from({ length: Math.min(250, count - 1 - from) }, (_, i) => ({ ...seed.products[0], id: `00000000-0000-4000-8000-${(count * 10_000 + from + i).toString(16).padStart(12, '0')}`, name: `Producto ${from + i}`, notes: 'x'.repeat(notes) }));
          const backup = { ...seed, products };
          await who.ok('POST', '/api/products/import', { backup, plan: (await who.ok('POST', '/api/products/import/preview', { backup })).plan });
        }
        const bystander = client();
        await add(bystander, 'Ajeno');
        const meter = new Meter();
        let busy = true;
        const watching = (async () => {
          while (busy) {
            await meter.do('another visitor', () => bystander.get('/api/products/overview'));
            await meter.do('health', () => bystander.get('/health'));
            await sleep(50);
          }
        })();
        const from = performance.now();
        const saved = await who.get('/api/products/backup');
        const exported = performance.now() - from;
        const list = performance.now();
        await who.get('/api/products/overview');
        note(`${count} products, ${(Buffer.byteLength(saved.text) / 1e6).toFixed(1)} MB: exported in ${exported.toFixed(0)} ms; the list opens in ${(performance.now() - list).toFixed(0)} ms`);
        const page = await (await browser.newContext({ viewport: { width: 390, height: 800 } })).newPage();
        await page.goto(`${ORIGIN}/products/backup`);
        const open = performance.now();
        await page.locator('input[type=file]').setInputFiles({ name: 'sacacuenta-copia.json', mimeType: 'application/json', buffer: Buffer.from(saved.text) });
        const bring = page.locator('.product-actions .button--main');
        await bring.waitFor({ timeout: 60_000 });
        const seen = performance.now();
        const answered = page.waitForResponse((r) => r.url().endsWith('/api/products/import') && r.request().method() === 'POST', { timeout: 60_000 });
        await bring.click();
        const status = (await answered).status();
        note(`opened by another browser: ${(seen - open).toFixed(0)} ms to see what it brings, ${(performance.now() - seen).toFixed(0)} ms to bring it`);
        busy = false;
        await watching;
        check(`${count} products arrive whole`, status < 300 && (await (await page.request.get(`${ORIGIN}/api/products/backup`)).json()).products.length === count, `HTTP ${status}`);
        check('meanwhile the others are served', meter.bad.length === 0, meter.bad.slice(0, 3).join());
        for (const [kind, times] of meter.times) note(`  ${kind}: ${summary(times)}`);
        const { peak, now } = usage();
        note(`memory ${megabytes(now)}, highest ${megabytes(peak)}`);
      }
    } finally {
      await browser.close();
    }
  },

  async recovery() {
    start();
    await ready(client());
    const people = Array.from({ length: 20 }, client);
    let confirmed = 0;
    let round = 0;
    for (; round < 3; round += 1) {
      let on = true;
      const writing = Promise.all(people.map(async (one) => {
        while (on) {
          try {
            if ((await one.send('POST', '/api/products', product('Confirmado', purchase('1', 'CUP', 1, '2026-05-01')))).status === 201) confirmed += 1;
          } catch {
            return;
          }
        }
      }));
      await sleep(1500 + Math.random() * 1000);
      docker('kill', '--signal', 'KILL', NAME);
      on = false;
      await writing;
      docker('start', NAME);
      note(`killed while 20 people wrote; ready again in ${await ready(client())} ms`);
      twoCpus();
      const stored = rows("SELECT count(*) AS n FROM products WHERE name = 'Confirmado'")[0].n;
      check('no confirmed write was lost, and the database is sound', stored >= confirmed && stored <= confirmed + 20 * (round + 1) && rows('PRAGMA integrity_check')[0].integrity_check === 'ok', `${confirmed} confirmed, ${stored} stored`);
      check('no product without its purchase', rows('SELECT count(*) AS n FROM products WHERE id NOT IN (SELECT product_id FROM product_acquisition_versions)')[0].n === 0);
    }
    // An import cut in the middle: it is one transaction, so all or nothing.
    const who = client();
    await add(who, 'Semilla');
    const seed = (await who.get('/api/products/backup')).json;
    const backup = { ...seed, products: Array.from({ length: 1500 }, (_, i) => ({ ...seed.products[0], id: `00000000-0000-4000-8000-${i.toString(16).padStart(12, '0')}`, name: `Cortado ${i}` })) };
    const { plan } = await who.ok('POST', '/api/products/import/preview', { backup });
    const cut = who.send('POST', '/api/products/import', { backup, plan }).then(({ status }) => status, () => 'cut');
    await sleep(60);
    docker('kill', '--signal', 'KILL', NAME);
    const how = await cut;
    docker('start', NAME);
    await ready(client());
    const arrived = rows("SELECT count(*) AS n FROM products WHERE name LIKE 'Cortado %'")[0].n;
    check('an import cut by a crash leaves all of it or nothing', arrived === 0 || arrived === 1500, `${how}: ${arrived}`);
    // A normal stop, as an update does.
    const from = Date.now();
    docker('stop', NAME);
    note(`docker stop took ${Date.now() - from} ms, exit ${docker('inspect', NAME, '--format', '{{.State.ExitCode}}')}`);
    // No space left.
    docker('rm', '-f', NAME);
    start('--tmpfs', '/data:size=3m,uid=10001,gid=10001');
    await ready(client());
    const filler = client();
    let last = null;
    let kept = 0;
    for (let n = 0; n < 4000; n += 1) {
      last = await filler.send('POST', '/api/products', product('Lleno', purchase('1', 'CUP', 1, '2026-05-01'), { notes: 'x'.repeat(1900) }));
      if (last.status !== 201) break;
      kept += 1;
    }
    check('with the disk full a write is refused, not half made', last.status === 503 || last.status === 500, `HTTP ${last.status} after ${kept} products`);
    check('and what was there can still be read', (await filler.get('/api/products?limit=1')).status === 200 && rows("SELECT count(*) AS n FROM products WHERE name = 'Lleno'")[0].n === kept);
    note(`/ready answers ${(await filler.get('/ready')).status}, /health ${(await filler.get('/health')).status}`);
  },
};

try {
  await measure[WHAT]();
} catch (error) {
  check('the measurement ended', false, String(error.stderr ?? error.stack));
  console.log(quiet('logs', '--tail', '5', NAME).stderr);
} finally {
  agent.destroy();
  secure.destroy();
  rmSync(work, { recursive: true, force: true });
  if (process.env.KEEP === undefined) {
    quiet('rm', '-f', NAME, `${NAME}-nginx`);
    quiet('volume', 'rm', NAME);
    quiet('network', 'rm', NAME);
  }
}
finish();
