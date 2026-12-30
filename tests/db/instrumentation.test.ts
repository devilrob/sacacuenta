/** Author: Roberto Martin — www.getconnection.us */
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { register } from '../../src/instrumentation';
import { closeDatabase } from '../../src/server/db';

/**
 * The startup migration gate (`src/instrumentation.ts` 3): Node runtime only, awaited,
 * failure propagates and ends the process, and it does NOT re-validate configuration or touch PORT, so it cannot
 * recreate the defect that caused the removal of the earlier instrumentation hook. The real-process (production
 * `npm start`) evidence is in tests/config/startup-process.test.ts; these tests exercise `register()` directly.
 */

const root = fileURLToPath(new URL('../..', import.meta.url));
const temps: string[] = [];
const previousCwd = process.cwd();

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'sacacuenta-instr-'));
  temps.push(dir);
  return dir;
}

function tables(dataDir: string): string[] {
  const db = new DatabaseSync(join(dataDir, 'sacacuenta.sqlite'));
  try {
    return db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all().map((row) => String(row['name']));
  } finally {
    db.close();
  }
}

/**
 * A failed `register()` schedules a REAL `setTimeout(() => process.exit(1), 100)` (src/instrumentation.ts: Next 16.3.5 keeps
 * answering 500 after a rejected `register()`, so the hook ends the process itself). If that timer were real, it would fire
 * after the test's `process.exit` mock was restored, on a slow machine, and the run would report "process.exit unexpectedly
 * called" (or end the worker). So timers are FAKE for every test in this file: a scheduled exit can never outlive its test,
 * each refusal test flushes it explicitly and asserts the exit, and `afterEach` fails a test that leaves one pending.
 */
beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  const pendingTimers = vi.isFakeTimers() ? vi.getTimerCount() : 0;
  closeDatabase();
  process.chdir(previousCwd);
  process.exitCode = undefined;
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
  expect(pendingTimers, 'a timer (the 100 ms process.exit of a failed register()) was left pending by the test').toBe(0);
});

describe('register(): Node runtime guard (Next.js instrumentation contract)', () => {
  it.each(['edge', undefined])('does nothing and never loads the database when NEXT_RUNTIME is %s', async (runtime) => {
    const dataDir = tempDir();
    vi.stubEnv('DATA_DIR', dataDir);
    vi.stubEnv('NEXT_RUNTIME', runtime as string);
    await expect(register()).resolves.toBeUndefined();
    expect(readdirSync(dataDir)).toEqual([]);
  });

  it('on the nodejs runtime it applies the migrations and only then resolves (awaited)', async () => {
    const dataDir = tempDir();
    vi.stubEnv('DATA_DIR', dataDir);
    vi.stubEnv('NEXT_RUNTIME', 'nodejs');
    const pending = register();
    expect(pending).toBeInstanceOf(Promise);
    await pending;
    // By the time the promise settled the schema is complete: this is what "before serving" relies on.
    expect(tables(dataDir)).toEqual(['ad_clicks', 'ad_impressions', 'ad_slots', 'ad_tracking_uses', 'admin_audit', 'admin_sessions', 'advertisers', 'campaign_slots', 'campaigns', 'creatives', 'daily_counters', 'import_parts', 'import_transfers', 'manual_rates', 'product_acquisition_versions', 'product_additional_costs', 'products', 'provider_health', 'provider_instruments', 'provider_rejections', 'provider_sync_state', 'rate_snapshots', 'schema_migrations', 'sessions', 'users']);
  });

  it('is idempotent: a second start on an already migrated database resolves without error', async () => {
    const dataDir = tempDir();
    vi.stubEnv('DATA_DIR', dataDir);
    vi.stubEnv('NEXT_RUNTIME', 'nodejs');
    await register();
    closeDatabase();
    await expect(register()).resolves.toBeUndefined();
    expect(tables(dataDir)).toEqual(['ad_clicks', 'ad_impressions', 'ad_slots', 'ad_tracking_uses', 'admin_audit', 'admin_sessions', 'advertisers', 'campaign_slots', 'campaigns', 'creatives', 'daily_counters', 'import_parts', 'import_transfers', 'manual_rates', 'product_acquisition_versions', 'product_additional_costs', 'products', 'provider_health', 'provider_instruments', 'provider_rejections', 'provider_sync_state', 'rate_snapshots', 'schema_migrations', 'sessions', 'users']);
  });
});

describe('register(): an unavailable database does not stop the server (readiness reports it)', () => {
  it('logs one redacted line (code only, no path) and resolves; the process is not ended', async () => {
    const missing = join(tempDir(), 'absent');
    vi.stubEnv('DATA_DIR', missing);
    vi.stubEnv('NEXT_RUNTIME', 'nodejs');
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    const write = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    await expect(register()).resolves.toBeUndefined();
    expect(exit).not.toHaveBeenCalled();
    const lines = write.mock.calls.map((call) => String(call[0]));
    expect(lines).toHaveLength(1);
    // The line now comes from the shared logger as a `system` record (ts, level, msg, scope, code); no requestId.
    expect(JSON.parse(lines[0] as string)).toEqual({ ts: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/), level: 'error', msg: 'startup migrations skipped: database unavailable', scope: 'system', code: 'DATA_DIR_UNUSABLE' });
    expect(lines[0]).not.toContain(missing);
  });
});

describe('register(): a migration failure propagates and ends the process (refusal to start)', () => {
  function failingApp(): { cwd: string; dataDir: string } {
    const cwd = tempDir();
    mkdirSync(join(cwd, 'migrations'));
    writeFileSync(join(cwd, 'migrations', '0001_first.sql'), 'CREATE TABLE first_table (x TEXT NOT NULL) STRICT;\n');
    writeFileSync(join(cwd, 'migrations', '0002_boom.sql'), "CREATE TABLE half (x TEXT);\nINSERT INTO does_not_exist VALUES (1);\n");
    return { cwd, dataDir: tempDir() };
  }

  it('rejects with the MigrationError (not swallowed), schedules a non-zero exit, and leaves nothing half-applied', async () => {
    const { cwd, dataDir } = failingApp();
    process.chdir(cwd);
    vi.stubEnv('DATA_DIR', dataDir);
    vi.stubEnv('NEXT_RUNTIME', 'nodejs');
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    await expect(register()).rejects.toMatchObject({ name: 'MigrationError', code: 'MIGRATION_FAILED', file: '0002_boom.sql' });
    expect(process.exitCode).toBe(1);
    expect(exit).not.toHaveBeenCalled(); // Next gets a moment to log the propagated error first
    vi.advanceTimersByTime(99);
    expect(exit).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(exit).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(1);
    closeDatabase();
    expect(tables(dataDir)).toEqual(['first_table', 'schema_migrations']); // 0002 rolled back completely
  });

  it('a checksum mismatch and an invalid set are refused the same way', async () => {
    const { cwd, dataDir } = failingApp();
    writeFileSync(join(cwd, 'migrations', '0002_boom.sql'), 'CREATE TABLE fine (x TEXT NOT NULL) STRICT;\n');
    process.chdir(cwd);
    vi.stubEnv('DATA_DIR', dataDir);
    vi.stubEnv('NEXT_RUNTIME', 'nodejs');
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    await register();
    expect(exit).not.toHaveBeenCalled(); // a successful start schedules nothing
    closeDatabase();
    writeFileSync(join(cwd, 'migrations', '0001_first.sql'), 'CREATE TABLE first_table (x TEXT NOT NULL, y TEXT) STRICT;\n');
    await expect(register()).rejects.toMatchObject({ code: 'CHECKSUM_MISMATCH', file: '0001_first.sql' });
    expect(process.exitCode).toBe(1);
    vi.advanceTimersByTime(100);
    expect(exit).toHaveBeenCalledTimes(1);
    closeDatabase();
    process.exitCode = undefined;
    writeFileSync(join(cwd, 'migrations', '0004_gap.sql'), 'SELECT 1;\n');
    await expect(register()).rejects.toMatchObject({ code: 'GAP' });
    expect(process.exitCode).toBe(1);
    vi.advanceTimersByTime(100);
    expect(exit).toHaveBeenCalledTimes(2);
    expect(exit).toHaveBeenLastCalledWith(1);
  });
});

describe('register() does not recreate the defect (double config validation, PORT normalisation)', () => {
  it('with an INVALID configuration (bad PORT and LOG_LEVEL) it still just migrates: no validation, no exit, no environment change', async () => {
    const dataDir = tempDir();
    vi.stubEnv('DATA_DIR', dataDir);
    vi.stubEnv('NEXT_RUNTIME', 'nodejs');
    vi.stubEnv('PORT', '3216x');
    vi.stubEnv('LOG_LEVEL', 'not-a-level');
    vi.stubEnv('ADS_ENABLED', 'TRUE');
    const before = { ...process.env };
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    const write = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    await register();
    // The earlier hook ran loadConfigOrExit here, which would have called process.exit(1) with a redacted line.
    expect(exit).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
    expect(process.env).toEqual(before);
    expect(process.env['PORT']).toBe('3216x');
    expect(tables(dataDir)).toEqual(['ad_clicks', 'ad_impressions', 'ad_slots', 'ad_tracking_uses', 'admin_audit', 'admin_sessions', 'advertisers', 'campaign_slots', 'campaigns', 'creatives', 'daily_counters', 'import_parts', 'import_transfers', 'manual_rates', 'product_acquisition_versions', 'product_additional_costs', 'products', 'provider_health', 'provider_instruments', 'provider_rejections', 'provider_sync_state', 'rate_snapshots', 'schema_migrations', 'sessions', 'users']);
  });

  const source = readFileSync(join(root, 'src/instrumentation.ts'), 'utf8');
  const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

  it('the source has the supported shape: async register(), NEXT_RUNTIME === "nodejs" guard, awaited lazy imports and gate', () => {
    expect(code).toMatch(/export async function register\(\)/);
    expect(code).toContain("process.env.NEXT_RUNTIME === 'nodejs'");
    expect(code).toMatch(/await import\('\.\/server\/config'\)/);
    expect(code).toMatch(/await import\('\.\/server\/db\/migrate'\)/);
    expect(code).toMatch(/await migrateOnStartup\(/);
    expect(code).not.toMatch(/^import /m); // nothing is loaded outside the Node-only branch (the Edge bundle stays SQLite-free)
    expect(code).toMatch(/throw error/);
  });

  it('the source validates no configuration, reads no variable but NEXT_RUNTIME, and contains no SQL', () => {
    expect(code).not.toMatch(/loadConfig|loadConfigOrExit|preflight|validate/i);
    expect(code.match(/process\.env\.\w+|process\.env\[/g)).toEqual(['process.env.NEXT_RUNTIME', 'process.env.NEXT_RUNTIME']); // register() and the onRequestError guard; no other variable
    expect(code).not.toMatch(/\bPORT\b/);
    expect(code).not.toMatch(/\b(SELECT|INSERT|UPDATE|DELETE|CREATE|ALTER|DROP|PRAGMA)\b\s/i);
    expect(code).not.toMatch(/node:sqlite|DatabaseSync|schema_migrations/);
  });
});
