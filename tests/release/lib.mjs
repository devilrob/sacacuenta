/** Author: Roberto Martin — www.getconnection.us */
import { execFileSync, spawnSync } from 'node:child_process';
import { randomBytes, scryptSync } from 'node:crypto';
import { request as http } from 'node:http';
import { request as https } from 'node:https';

/**
 * What the release rehearsals share. They use only their own containers, volumes and networks, all named with `sc-rel-`, publish only on this machine's
 * loopback, and remove what they created. They need Docker with Compose, and the images already present.
 */

export const run = (file, args, options = {}) => execFileSync(file, args, { encoding: 'utf8', maxBuffer: 1 << 28, stdio: ['pipe', 'pipe', 'pipe'], ...options });
export const docker = (...args) => run('docker', args).trim();
export const quiet = (...args) => spawnSync('docker', args, { encoding: 'utf8' });
export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let failed = 0;
export function check(what, ok, detail = '') {
  if (!ok) failed += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${what}${detail === '' ? '' : `  (${detail})`}`);
  return ok;
}
export const note = (text) => console.log(`      ${text}`);
export const finish = () => {
  console.log(failed === 0 ? 'RESULT PASS' : `RESULT FAIL (${failed})`);
  process.exitCode = failed === 0 ? 0 : 1;
};

export const PASSWORD = `test-only-${randomBytes(12).toString('hex')}`;
export function passwordHash(password = PASSWORD) {
  const salt = randomBytes(16);
  const b64 = (bytes) => bytes.toString('base64').replace(/=+$/, '');
  return `$scrypt$ln=17,r=8,p=1$${b64(salt)}$${b64(scryptSync(password, salt, 32, { N: 2 ** 17, r: 8, p: 1, maxmem: 2 ** 28 + 2 ** 20 }))}`;
}

/** One browser: keeps its cookies and sends the headers of a page of the site. `at` is where to connect when the name of the origin does not resolve. */
export class Client {
  constructor(origin, { at, agent } = {}) {
    Object.assign(this, { origin, at, agent, cookies: new Map() });
  }

  /** As a browser does, a request on a connection that the server had just closed for being idle is sent again on a new one. */
  async send(method, path, body, headers = {}) {
    try {
      return await this.once(method, path, body, headers);
    } catch (error) {
      if (error.reused !== true || error.code !== 'ECONNRESET') throw error;
      Client.again += 1;
      return this.once(method, path, body, headers);
    }
  }

  async once(method, path, body, headers) {
    const url = new URL(path, this.origin);
    const text = body === undefined ? undefined : typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body);
    const options = {
      method,
      host: this.at?.host ?? url.hostname,
      port: this.at?.port ?? (url.port === '' ? undefined : url.port),
      path: url.pathname + url.search,
      servername: url.hostname,
      rejectUnauthorized: false,
      agent: this.agent,
      headers: {
        host: url.host,
        ...(this.cookies.size > 0 ? { cookie: [...this.cookies].map(([name, value]) => `${name}=${value}`).join('; ') } : {}),
        ...(method === 'GET' ? {} : { origin: this.origin, 'content-type': 'application/json' }),
        ...(text === undefined ? {} : { 'content-length': Buffer.byteLength(text) }),
        ...headers,
      },
    };
    return new Promise((resolve, reject) => {
      const outgoing = (url.protocol === 'https:' ? https : http)(options, (answer) => {
        const chunks = [];
        answer.on('data', (chunk) => chunks.push(chunk));
        answer.on('error', reject);
        answer.on('end', () => {
          for (const cookie of answer.headers['set-cookie'] ?? []) {
            const [, name, value] = /^([^=]+)=([^;]*)/.exec(cookie);
            if (value === '' || /max-age=0/i.test(cookie)) this.cookies.delete(name);
            else this.cookies.set(name, value);
          }
          const raw = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = JSON.parse(raw);
          } catch {
            /* a page */
          }
          resolve({ status: answer.statusCode, headers: answer.headers, text: raw, json });
        });
      });
      outgoing.on('error', (error) => reject(Object.assign(error, { reused: outgoing.reusedSocket })));
      outgoing.end(text);
    });
  }

  static again = 0;

  get(path, headers) {
    return this.send('GET', path, undefined, headers);
  }

  /** A change that has to work. */
  async ok(method, path, body) {
    const answer = await this.send(method, path, body);
    if (answer.status >= 300) throw new Error(`${method} ${path}: ${answer.status} ${answer.text.slice(0, 400)}`);
    return answer.json?.data ?? null;
  }
}

export async function ready(client, { seconds = 60 } = {}) {
  const start = Date.now();
  while (Date.now() - start < seconds * 1000) {
    try {
      const answer = await client.get('/ready');
      if (answer.status === 200) return Date.now() - start;
    } catch {
      /* not listening yet */
    }
    await sleep(100);
  }
  throw new Error('the application was not ready in time');
}

export const purchase = (purchaseAmount, purchaseCurrency, quantityPurchased, purchasedAt, cupPerUnit = null, amountBasis = 'PER_UNIT') => ({
  purchaseAmount, purchaseCurrency, amountBasis, quantityPurchased, purchasedAt, rateSnapshot: cupPerUnit === null ? null : { cupPerUnit },
});
export const product = (name, acquisition, more = {}) => ({ name, quantityOnHand: acquisition.quantityPurchased, marginMode: 'MARKUP_ON_COST', marginPercent: '30', acquisition, additionalCosts: [], ...more });
