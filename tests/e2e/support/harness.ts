/** Author: Roberto Martin — www.getconnection.us */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

/**
 * e2e harness (project test-harness ruling; tests only).
 *
 * It runs the ALREADY-BUILT application (`npm run build` → `.next/standalone`), never `next dev`, in an isolated
 * temporary working directory: the standalone output, its static assets and a COPY of the development mock fixture
 * (`fixtures/rates/mock-rates.dev.json`, which the rate layer reads from the working directory in mock mode). The
 * server is started directly as `node server.js` with `RATE_PROVIDER=mock`. That bypasses the production start gate
 * (`npm start` runs the preflight, where CFG-X2 forbids mock under `NODE_ENV=production`, which `server.js` forces):
 * this is the project's narrow ruling for this harness only. CFG-X2, the preflight and production startup are unchanged,
 * and `validateConfig()` still runs the real preflight on the same environment under `NODE_ENV=test` to show that
 * every other setting is valid.
 *
 * The database lives in a temporary `DATA_DIR`; the server migrates it at start (`src/instrumentation.ts`). A mock
 * rate change edits only the temporary fixture copy and restarts this isolated server (the rate layer reads the
 * fixture once per process). Nothing tracked in the repository is modified.
 */

const ROOT = process.cwd();
const STANDALONE = join(ROOT, '.next', 'standalone');
const FIXTURE = join(ROOT, 'fixtures', 'rates', 'mock-rates.dev.json');

/** Rate configuration of one server start (the ARC-CFG registry variables, default values unless overridden). */
export type RatesEnv = {
  readonly RATES_FRESH_MAX_AGE_SECONDS?: string;
  readonly RATES_STALE_MAX_AGE_SECONDS?: string;
  readonly RATES_REFRESH_MIN_INTERVAL_SECONDS?: string;
};

async function freePort(host = '127.0.0.1'): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, host, () => {
      const address = server.address();
      server.close(() => (typeof address === 'object' && address !== null ? resolve(address.port) : reject(new Error('no port'))));
    });
  });
}

/**
 * Provider-outage configuration (the scenario): `RATE_PROVIDER=eltoque` with a visibly fake test-only token and an
 * `https://` base URL on a CLOSED loopback port, so the provider is unreachable without any external network, any committed TLS
 * key or any change to the HTTPS requirement. Nothing here reaches the real provider.
 */
export type ProviderEnv = {
  readonly RATE_PROVIDER: 'eltoque' | 'manual';
  readonly ELTOQUE_API_TOKEN?: string;
  readonly ELTOQUE_API_TOKEN_FILE?: string;
  readonly ELTOQUE_BASE_URL: string;
  readonly ELTOQUE_SIMULATED?: 'true';
  /** The throwaway certificate of the simulated elTOQUE (tests/support/eltoque-simulator.mjs). */
  readonly NODE_EXTRA_CA_CERTS?: string;
};

/** Test-only admin credentials of one server start; without them the admin area does not exist. */
export type AdminEnv = { readonly ADMIN_USERNAME: string; readonly ADMIN_PASSWORD_HASH: string; readonly ADMIN_ACCESS?: string; readonly ADMIN_TOTP_SECRET?: string };

/** A loopback TCP port nothing listens on (found by binding and releasing it): connecting is refused immediately. */
export async function closedLoopbackPort(): Promise<number> {
  return freePort();
}

/** One snapshot to seed: `source` is always `eltoque`; observed and fetched `ageSeconds` before now. */
export type SeedRate = { readonly code: string; readonly cupPerUnit: string; readonly ageSeconds: number };

export class TestServer {
  readonly dir: string;
  readonly appDir: string;
  readonly dataDir: string;
  readonly fixture: string;
  /** A per-run test value for COOKIE_SECRET, visibly fake (E-SEC-3); never a real secret. */
  readonly secret = `test-only-not-a-secret-${randomBytes(24).toString('base64url')}`;
  port = 0;
  #child: ChildProcess | null = null;
  #log: string[] = [];

  private constructor(
    /** The one address the server listens on. */
    readonly host: string,
    /** Behind a proxy of the test that ends TLS. */
    readonly trustProxy: boolean,
  ) {
    if (!existsSync(join(STANDALONE, 'server.js'))) throw new Error('No standalone build: run `npm run build` first (`npm run test:e2e` does).');
    this.dir = mkdtempSync(join(tmpdir(), 'sacacuenta-e2e-'));
    this.appDir = join(this.dir, 'app');
    this.dataDir = join(this.dir, 'data');
    this.fixture = join(this.appDir, 'fixtures', 'rates', 'mock-rates.dev.json');
    cpSync(STANDALONE, this.appDir, { recursive: true });
    cpSync(join(ROOT, '.next', 'static'), join(this.appDir, '.next', 'static'), { recursive: true });
    if (existsSync(join(ROOT, 'public'))) cpSync(join(ROOT, 'public'), join(this.appDir, 'public'), { recursive: true });
    mkdirSync(join(this.appDir, 'fixtures', 'rates'), { recursive: true });
    cpSync(FIXTURE, this.fixture);
    mkdirSync(this.dataDir);
  }

  static async create({ host = '127.0.0.1', trustProxy = false } = {}): Promise<TestServer> {
    const server = new TestServer(host, trustProxy);
    server.port = await freePort(host);
    return server;
  }

  get baseURL(): string {
    return `http://${this.host}:${this.port}`;
  }

  /** The environment of the isolated server: an explicit list, nothing inherited except PATH and HOME. */
  env(rates: RatesEnv = {}, provider?: ProviderEnv): Record<string, string> {
    return {
      PATH: process.env['PATH'] ?? '',
      HOME: process.env['HOME'] ?? this.dir,
      PORT: `${this.port}`,
      HOSTNAME: this.host,
      DATA_DIR: this.dataDir,
      RATE_PROVIDER: 'mock',
      COOKIE_SECRET: this.secret,
      TRUST_PROXY: `${this.trustProxy}`,
      LOG_LEVEL: 'info',
      ADS_ENABLED: 'false',
      NEXT_TELEMETRY_DISABLED: '1',
      ...rates,
      ...(provider ?? {}),
    };
  }

  /** Runs the real configuration gate on this environment as `NODE_ENV=test` (where mock is allowed); exit code. */
  validateConfig(rates: RatesEnv = {}, provider?: ProviderEnv): number {
    const result = spawnSync(process.execPath, ['src/server/config/preflight.mts'], { cwd: ROOT, env: { ...this.env(rates, provider), NODE_ENV: 'test' } as NodeJS.ProcessEnv, encoding: 'utf8' });
    return result.status ?? -1;
  }

  async start(rates: RatesEnv = {}, provider?: ProviderEnv, admin?: AdminEnv): Promise<void> {
    if (this.#child !== null) throw new Error('already started');
    // server.js sets NODE_ENV=production itself; the harness passes no NODE_ENV.
    const child: ChildProcess = spawn(process.execPath, ['server.js'], { cwd: this.appDir, env: { ...this.env(rates, provider), ...admin } as NodeJS.ProcessEnv, stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout?.on('data', (chunk: Buffer) => this.#log.push(chunk.toString()));
    child.stderr?.on('data', (chunk: Buffer) => this.#log.push(chunk.toString()));
    this.#child = child;
    const deadline = Date.now() + 60_000;
    while (Date.now() < deadline) {
      if (child.exitCode !== null) throw new Error(`server exited early (${child.exitCode}):\n${this.#log.join('')}`);
      try {
        const ready = await fetch(`${this.baseURL}/ready`);
        if (ready.ok) return;
      } catch {
        // not listening yet
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    throw new Error(`server did not become ready:\n${this.#log.join('')}`);
  }

  async stop(): Promise<void> {
    const child = this.#child;
    this.#child = null;
    if (child === null || child.exitCode !== null) return;
    await new Promise<void>((resolve) => {
      child.once('exit', () => resolve());
      child.kill('SIGTERM');
      setTimeout(() => child.kill('SIGKILL'), 5_000);
    });
  }

  async restart(rates: RatesEnv = {}, provider?: ProviderEnv, admin?: AdminEnv): Promise<void> {
    await this.stop();
    await this.start(rates, provider, admin);
  }

  /** Everything the isolated server wrote to stdout/stderr so far. */
  logText(): string {
    return this.#log.join('');
  }

  /**
   * Seeds aged `eltoque` snapshots into the TEMPORARY database (the server must have started once, which migrates it; stop it
   * before seeding). The rows are what a successful provider fetch in the past would have left; `rate_snapshots` is append-only,
   * so this only inserts. Never touches a tracked file.
   */
  seedEltoqueSnapshots(rates: readonly SeedRate[], now: Date = new Date()): void {
    const db = new DatabaseSync(join(this.dataDir, 'sacacuenta.sqlite'));
    try {
      const insert = db.prepare(
        `INSERT INTO rate_snapshots (id, set_id, code, cup_per_unit, observed_at, fetched_at, source, source_ref, is_mock, created_at)
         VALUES (?, ?, ?, ?, ?, ?, 'eltoque', NULL, 0, ?)`,
      );
      for (const rate of rates) {
        const at = new Date(now.getTime() - rate.ageSeconds * 1000).toISOString();
        insert.run(randomUUID(), randomUUID(), rate.code, rate.cupPerUnit, at, at, at);
      }
    } finally {
      db.close();
    }
  }

  /** Sets one mock rate in the TEMPORARY fixture copy (effective after `restart`). */
  setMockRate(code: string, cupPerUnit: string): void {
    const fixture = JSON.parse(readFileSync(this.fixture, 'utf8')) as { rates: Record<string, string> };
    if (!(code in fixture.rates)) throw new Error(`unknown mock code ${code}`);
    fixture.rates[code] = cupPerUnit;
    writeFileSync(this.fixture, `${JSON.stringify(fixture, null, 2)}\n`);
  }

  mockRate(code: string): string {
    return (JSON.parse(readFileSync(this.fixture, 'utf8')) as { rates: Record<string, string> }).rates[code] as string;
  }

  /** Read-only `SELECT COUNT(*) FROM users` on this run's temporary database (session evidence). */
  users(): number {
    const db = new DatabaseSync(join(this.dataDir, 'sacacuenta.sqlite'), { readOnly: true });
    try {
      return (db.prepare('SELECT COUNT(*) AS n FROM users').get() as { n: number }).n;
    } finally {
      db.close();
    }
  }

  async dispose(): Promise<void> {
    await this.stop();
    rmSync(this.dir, { recursive: true, force: true });
  }
}

/** One machine-readable evidence line for the audit document (`EVIDENCE {...}` in the reporter output). */
export function evidence(name: string, value: unknown): void {
  console.log(`EVIDENCE ${JSON.stringify({ name, value })}`);
}
