/** Author: Roberto Martin — www.getconnection.us */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { createServer } from 'node:https';
import { join, resolve } from 'node:path';

/**
 * A simulated elTOQUE API v2 for tests and demonstrations: HTTPS on 127.0.0.1, INVENTED values, no contact with the real service.
 *
 *   node tests/support/eltoque-simulator.mjs --port 41443 --dir /tmp/simulated-eltoque --key simulated-key
 *
 * It creates a throwaway self-signed certificate in `--dir`, unless one is there. Start SacaCuenta with `NODE_EXTRA_CA_CERTS=<dir>/cert.pem` and
 * `ELTOQUE_BASE_URL=https://127.0.0.1:<port>`: the application still accepts only https. Add `ELTOQUE_SIMULATED=true`, so that every page says the
 * rates are invented. `ELTOQUE_SYNC_INTERVAL_SECONDS=60` shows changes sooner than the default of 600, which production keeps.
 *
 * Scenario: `POST /_scenario` with one of `SCENARIOS`. Counters: `GET /_requests`.
 */

export const SCENARIOS = ['ok', 'changed', 'new-currency', 'unpublished', 'malformed-rate', 'conflicting', 'invalid', 'future', 'unauthorized', 'limited', 'limited-negative', 'down', 'silent'];

const HAVANA = new Intl.DateTimeFormat('sv-SE', { timeZone: 'America/Havana', dateStyle: 'short', timeStyle: 'medium' });

/** The answer of `/v2/tasas` at an instant, in the documented shape. */
export function simulatedAnswer(scenario = 'ok', now = new Date()) {
  const text = (ms) => HAVANA.format(new Date(ms));
  const [fecha, hora] = text(now.getTime() + (scenario === 'future' ? 3_600_000 : 0)).split(' ');
  const rate = (moneda, nombre, tipo, valor, calculo = 'mediana') => ({ moneda, nombre, tipo, valor, calculo });
  const usd = scenario === 'changed' || scenario === 'new-currency' || scenario === 'unpublished' ? 512.5 : 501;
  const tasas = [
    rate('USD', 'Dólar estadounidense', 'divisa', scenario === 'malformed-rate' ? 'quinientos' : usd),
    rate('EUR', 'Euro', 'divisa', 560),
    ...(scenario === 'unpublished' ? [] : [rate('CAD', 'Dólar canadiense', 'divisa', 350.25, 'ema')]),
    rate('MXN', 'Peso mexicano', 'divisa', 25.5, 'ema'),
    rate('ZELLE', 'Zelle', 'metodo_pago', 495),
    rate('CLA', 'Tarjeta Clásica', 'metodo_pago', 470),
    rate('BTC', 'Bitcoin', 'cripto', 480.1),
    rate('USDT_TRC20', 'Tether', 'cripto', 540),
    // Two entries of the same currency that contradict each other: both are discarded.
    ...(scenario === 'conflicting' ? [rate('MLC', 'MLC', 'metodo_pago', 210), rate('MLC', 'MLC', 'metodo_pago', 260)] : []),
    ...(scenario === 'new-currency' ? [rate('GBP', 'Libra esterlina', 'divisa', 640)] : []),
  ];
  return { fecha, hora, zona_horaria: 'America/Havana', ventana: { desde: text(now.getTime() - 86_400_000), hasta: text(now.getTime()) }, tasas: scenario === 'invalid' ? {} : tasas };
}

export function createCertificate(dir) {
  mkdirSync(dir, { recursive: true });
  const [key, cert] = [join(dir, 'key.pem'), join(dir, 'cert.pem')];
  if (!existsSync(key) || !existsSync(cert)) execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '30', '-subj', '/CN=simulated-eltoque', '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', key, '-out', cert], { stdio: 'ignore' });
  return { key, cert };
}

export async function startSimulator({ port = 0, dir, key }) {
  const files = createCertificate(dir);
  const state = { scenario: 'ok', requests: 0 };
  const server = createServer({ key: readFileSync(files.key), cert: readFileSync(files.cert) }, (request, response) => {
    const send = (status, body, headers = {}) => {
      response.writeHead(status, { 'Content-Type': 'application/json', ...headers });
      response.end(JSON.stringify(body));
    };
    if (request.url === '/_requests') return send(200, { requests: state.requests, scenario: state.scenario });
    if (request.url === '/_scenario' && request.method === 'POST') {
      let text = '';
      request.on('data', (chunk) => (text += chunk));
      request.on('end', () => {
        if (!SCENARIOS.includes(text.trim())) return send(400, { scenarios: SCENARIOS });
        state.scenario = text.trim();
        return send(200, { scenario: state.scenario });
      });
      return undefined;
    }
    if (request.method !== 'GET' || request.url !== '/v2/tasas') return send(404, { error: 'not found' });
    state.requests += 1;
    if (state.scenario === 'silent') return undefined;
    if (state.scenario === 'down') return send(503, { error: 'simulated outage' });
    if (state.scenario === 'unauthorized' || request.headers.authorization !== `Bearer ${key}`) return send(401, { error: 'simulated: key rejected' });
    if (state.scenario === 'limited') return send(429, { error: 'simulated limit', limit: '60 per 1 minute' }, { 'Retry-After': '90', 'X-RateLimit-Limit': '60', 'X-RateLimit-Remaining': '0' });
    if (state.scenario === 'limited-negative') return send(429, { error: 'simulated limit', limit: '60 per 1 minute' }, { 'Retry-After': '-3' });
    return send(200, simulatedAnswer(state.scenario), { 'X-RateLimit-Limit': '60', 'X-RateLimit-Remaining': String(Math.max(0, 60 - state.requests)), 'X-RateLimit-Reset': '30' });
  });
  await new Promise((done, fail) => {
    server.once('error', fail);
    server.listen(port, '127.0.0.1', done);
  });
  return {
    url: `https://127.0.0.1:${server.address().port}`,
    cert: files.cert,
    state,
    close: () =>
      new Promise((done) => {
        server.close(done);
        server.closeAllConnections();
      }),
  };
}

// Run directly, not imported. No `import.meta` or top-level await: Playwright loads this file as CommonJS.
if (process.argv[1]?.endsWith('eltoque-simulator.mjs')) {
  const option = (name, fallback) => {
    const at = process.argv.indexOf(`--${name}`);
    return at === -1 ? fallback : process.argv[at + 1];
  };
  void startSimulator({ port: Number(option('port', '41443')), dir: resolve(option('dir', 'simulated-eltoque')), key: option('key', 'simulated-key') }).then((simulator) => {
    console.log(`Simulated elTOQUE API v2 (invented values): ${simulator.url}\nCertificate: ${simulator.cert}\nScenarios: ${SCENARIOS.join(', ')}`);
  });
}
