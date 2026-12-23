/** Author: Roberto Martin — www.getconnection.us */
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as health from '../../src/app/health/route';
import * as ready from '../../src/app/ready/route';
import * as version from '../../src/app/version/route';
import { DatabaseSync } from 'node:sqlite';
import { closeDatabase } from '../../src/server/db';
import { migrateOnStartup } from '../../src/server/db/migrate';
import { getReadiness, getVersion, probeDataDir } from '../../src/server/ops';

/**
 * Route-level behaviour of the operational endpoints (ARC-API-1, ARC-OBS-3): minimal bodies,
 * no-store, 405 for every other method, and a side-effect-free readiness probe. The real-server HTTP
 * evidence lives in tests/config/startup-process.test.ts (one file, so one `next build`).
 */

const root = fileURLToPath(new URL('../..', import.meta.url));
/** Code without comments, so the guards inspect what runs and not the prose that documents it. */
const code = (text: string): string => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
const temps: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'sacacuenta-ops-'));
  temps.push(dir);
  return dir;
}

afterEach(() => {
  vi.unstubAllEnvs();
  closeDatabase(); // the readiness check shares one process-wide connection; release it before deleting the dir
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const routes = { '/health': health, '/ready': ready, '/version': version } as const;
const OTHER_METHODS = ['HEAD', 'OPTIONS', 'POST', 'PUT', 'PATCH', 'DELETE'] as const;

function expectOperationalHeaders(response: Response): void {
  expect(response.headers.get('cache-control')).toBe('no-store');
  expect(response.headers.get('content-type')).toBe('application/json');
  expect(response.headers.get('set-cookie')).toBeNull();
  expect(response.headers.get('x-request-id')).toBeNull();
}

describe('GET /health (ARC-OBS-3: process alive, no dependencies)', () => {
  it('answers 200 {"status":"ok"} with no-store JSON, without touching configuration or the filesystem', async () => {
    vi.stubEnv('DATA_DIR', join(tmpdir(), 'sacacuenta-does-not-exist', 'x'));
    vi.stubEnv('APP_VERSION', 'not valid!');
    const response = await health.GET();
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: 'ok' });
    expectOperationalHeaders(response);
  });

  it('is evaluated per request (never prerendered)', () => {
    for (const route of Object.values(routes)) {
      expect(route.dynamic).toBe('force-dynamic');
      expect(route.runtime).toBe('nodejs');
    }
  });
});

/** Applies the repository's real migrations (cwd is the repository root under vitest), as the startup gate does. */
async function migrated(dir: string): Promise<string> {
  expect(await migrateOnStartup({ dataDir: dir })).toMatchObject({ status: 'complete' });
  return dir;
}

describe('GET /ready (ARC-OBS-3: config + dataDir + database + migrations booleans only)', () => {
  it('200 ready when DATA_DIR accepts a probe file, the database opens and the migrations are applied; no probe artifact is left', async () => {
    const dir = await migrated(tempDir());
    vi.stubEnv('DATA_DIR', dir);
    const response = await ready.GET();
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: 'ready', checks: { config: true, dataDir: true, database: true, migrations: true } });
    expectOperationalHeaders(response);
    // The database file is at its ARC-DB-1 path; nothing else (in particular no `.ready-probe-*`) is left.
    expect(readdirSync(dir).filter((name) => !/^sacacuenta\.sqlite(-wal|-shm)?$/.test(name))).toEqual([]);
    expect(readdirSync(dir)).toContain('sacacuenta.sqlite');
  });

  it('503 not_ready with dataDir, database and migrations all false when DATA_DIR does not exist, and the directory is NOT created', async () => {
    const missing = join(tempDir(), 'absent');
    vi.stubEnv('DATA_DIR', missing);
    const response = await ready.GET();
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ status: 'not_ready', checks: { config: true, dataDir: false, database: false, migrations: false } });
    expectOperationalHeaders(response);
    expect(() => statSync(missing)).toThrow();
  });

  it('503 when DATA_DIR is a regular file (cannot hold a probe or a database)', async () => {
    const file = join(tempDir(), 'a-file');
    writeFileSync(file, 'x');
    vi.stubEnv('DATA_DIR', file);
    const response = await ready.GET();
    expect(response.status).toBe(503);
    expect((await response.json()).checks).toEqual({ config: true, dataDir: false, database: false, migrations: false });
    expect(readFileSync(file, 'utf8')).toBe('x');
  });

  it('503 with database=false when the database cannot open although DATA_DIR is writable and config is fine (ARC-DB-1, ARC-OBS-3)', async () => {
    const dir = tempDir();
    mkdirSync(join(dir, 'sacacuenta.sqlite')); // a directory where the database file must be
    vi.stubEnv('DATA_DIR', dir);
    const response = await ready.GET();
    expect(response.status).toBe(503);
    const body = await response.json();
    expect(body).toEqual({ status: 'not_ready', checks: { config: true, dataDir: true, database: false, migrations: false } });
    expectOperationalHeaders(response);
    // The process keeps serving: /health is unaffected, and the body reveals no path or driver message.
    expect((await health.GET()).status).toBe(200);
    expect(JSON.stringify(body)).not.toMatch(/sqlite|unable|open|\//i);
    expect(readdirSync(dir)).toEqual(['sacacuenta.sqlite']);
  });

  it('503 with database=false when the file at the database path is not a SQLite database, and the file is untouched', async () => {
    const dir = tempDir();
    const junk = 'definitely not a sqlite database '.repeat(10);
    writeFileSync(join(dir, 'sacacuenta.sqlite'), junk);
    vi.stubEnv('DATA_DIR', dir);
    const response = await ready.GET();
    expect(response.status).toBe(503);
    expect((await response.json()).checks).toEqual({ config: true, dataDir: true, database: false, migrations: false });
    expect(readFileSync(join(dir, 'sacacuenta.sqlite'), 'utf8')).toBe(junk);
  });

  it('recovers without a restart: once the database path is usable and migrated again, /ready is 200', async () => {
    const dir = tempDir();
    mkdirSync(join(dir, 'sacacuenta.sqlite'));
    vi.stubEnv('DATA_DIR', dir);
    expect((await ready.GET()).status).toBe(503);
    rmSync(join(dir, 'sacacuenta.sqlite'), { recursive: true });
    // The database opens again but has not been migrated (only the startup gate migrates): still not ready.
    const midway = await ready.GET();
    expect(midway.status).toBe(503);
    expect((await midway.json()).checks).toEqual({ config: true, dataDir: true, database: true, migrations: false });
    await migrated(dir);
    const response = await ready.GET();
    expect(response.status).toBe(200);
    expect((await response.json()).checks).toEqual({ config: true, dataDir: true, database: true, migrations: true });
  });

  it('503 with migrations=false ONLY when the database is fine but has not been migrated (config, dataDir, database true)', async () => {
    const dir = tempDir();
    vi.stubEnv('DATA_DIR', dir);
    const response = await ready.GET();
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ status: 'not_ready', checks: { config: true, dataDir: true, database: true, migrations: false } });
    expectOperationalHeaders(response);
    expect((await health.GET()).status).toBe(200);
  });

  it('503 with migrations=false when an applied migration was tampered with, and the public body leaks nothing internal', async () => {
    const dir = await migrated(tempDir());
    vi.stubEnv('DATA_DIR', dir);
    expect((await ready.GET()).status).toBe(200);
    const checksum = '0'.repeat(64);
    const raw = new DatabaseSync(join(dir, 'sacacuenta.sqlite'));
    try {
      raw.prepare('UPDATE schema_migrations SET checksum = ? WHERE id = 1').run(checksum);
    } finally {
      raw.close();
    }
    const response = await ready.GET();
    expect(response.status).toBe(503);
    const text = await response.text();
    expect(JSON.parse(text)).toEqual({ status: 'not_ready', checks: { config: true, dataDir: true, database: true, migrations: false } });
    expectOperationalHeaders(response);
    // Error hygiene: no checksum, migration or table name, file name, SQL, path or driver text in the public output.
    for (const forbidden of [checksum, 'identity', '0001', 'schema_migrations', 'sacacuenta.sqlite', '.sql', 'CHECKSUM', 'mismatch', dir, 'SELECT']) {
      expect(text).not.toContain(forbidden);
    }
    expect(await migrateOnStartup({ dataDir: dir }).catch((e: { code: string }) => e.code)).toBe('CHECKSUM_MISMATCH');
  });

  it('503 with migrations=false when the migration directory is missing (cwd without migrations/)', async () => {
    const dir = await migrated(tempDir());
    vi.stubEnv('DATA_DIR', dir);
    const previous = process.cwd();
    process.chdir(tempDir());
    try {
      const response = await ready.GET();
      expect(response.status).toBe(503);
      expect((await response.json()).checks).toEqual({ config: true, dataDir: true, database: true, migrations: false });
    } finally {
      process.chdir(previous);
    }
  });

  it.skipIf(process.getuid?.() === 0)('503 when DATA_DIR is not writable, and no probe remains', async () => {
    const dir = tempDir();
    const locked = join(dir, 'locked');
    mkdirSync(locked, { mode: 0o500 });
    expect(await probeDataDir(locked)).toBe(false);
    expect(readdirSync(locked)).toEqual([]);
  });

  it('body is exactly status + checks: no values, no paths, no extra fields', async () => {
    const dir = tempDir();
    const readiness = await getReadiness(dir);
    expect(Object.keys(readiness).sort()).toEqual(['checks', 'status']);
    expect(Object.keys(readiness.checks).sort()).toEqual(['config', 'database', 'dataDir', 'migrations'].sort());
    expect(JSON.stringify(readiness)).not.toContain(dir);
  });

  it('probe files are unique per call, so concurrent readiness checks do not collide or leak', async () => {
    const dir = tempDir();
    const results = await Promise.all(Array.from({ length: 25 }, () => probeDataDir(dir)));
    expect(results.every(Boolean)).toBe(true);
    expect(readdirSync(dir)).toEqual([]);
  });

  it('takes DATA_DIR from the runtime reader: no env read, NODE_ENV branch or default path is re-derived in ops code', () => {
    const source = readdirSync(join(root, 'src/server/ops'))
      .map((name) => code(readFileSync(join(root, 'src/server/ops', name), 'utf8')))
      .join('\n');
    expect(source).not.toMatch(/process\.env|NODE_ENV|'\/data'|'\.\/data'/);
  });
});

describe('GET /version (build metadata only)', () => {
  it('is exactly {name, version, commit, buildTime}, with `unknown` for absent values', async () => {
    for (const name of ['APP_VERSION', 'BUILD_SHA', 'BUILD_TIME']) vi.stubEnv(name, undefined as unknown as string);
    const response = version.GET();
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ name: 'sacacuenta', version: 'unknown', commit: 'unknown', buildTime: 'unknown' });
    expectOperationalHeaders(response);
  });

  it('empty values are `unknown` too (E≡U); set values are reported verbatim', async () => {
    for (const name of ['APP_VERSION', 'BUILD_SHA', 'BUILD_TIME']) vi.stubEnv(name, '');
    expect(await version.GET().json()).toEqual({ name: 'sacacuenta', version: 'unknown', commit: 'unknown', buildTime: 'unknown' });
    vi.stubEnv('APP_VERSION', '0.0.0-dev');
    vi.stubEnv('BUILD_SHA', 'abc1234');
    vi.stubEnv('BUILD_TIME', '2026-09-20T18:00:00Z');
    expect(await version.GET().json()).toEqual({
      name: 'sacacuenta',
      version: '0.0.0-dev',
      commit: 'abc1234',
      buildTime: '2026-09-20T18:00:00Z',
    });
  });

  it('never exposes anything else from the environment or the filesystem', async () => {
    vi.stubEnv('COOKIE_SECRET', 'canary-not-a-secret-value');
    vi.stubEnv('DATA_DIR', '/canary/path');
    const body = JSON.stringify(getVersion());
    expect(body).not.toContain('canary');
    expect(Object.keys(getVersion()).sort()).toEqual(['buildTime', 'commit', 'name', 'version']);
  });
});

describe('every other method is 405 (ARC-API-1, ARC-API-6: with Allow)', () => {
  const cases = Object.entries(routes).flatMap(([path, module]) => OTHER_METHODS.map((method) => [path, method, module] as const));

  it.each(cases)('%s %s -> 405, Allow: GET, no-store, empty body', async (_path, method, module) => {
    const response = await module[method]();
    expect(response.status).toBe(405);
    expect(response.headers.get('allow')).toBe('GET');
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('set-cookie')).toBeNull();
    expect(await response.text()).toBe('');
  });
});

describe('boundaries: no identity, no domain, no client exposure (ARC-ID-7)', () => {
  it('the routes and ops code never mention cookies, sessions, DB, providers or the UI config path', () => {
    const files = [
      ...readdirSync(join(root, 'src/server/ops')).map((n) => join(root, 'src/server/ops', n)),
      ...['health', 'ready', 'version'].map((n) => join(root, 'src/app', n, 'route.ts')),
    ];
    for (const file of files) {
      const text = code(readFileSync(file, 'utf8'));
      expect(text, file).not.toMatch(/cookie|session|sqlite|eltoque|provider|NextResponse|requestId|X-Request-Id/i);
      expect(text, file).not.toContain('server/config');
    }
  });
});
