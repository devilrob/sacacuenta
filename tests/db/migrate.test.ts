/** Author: Roberto Martin — www.getconnection.us */
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { closeDatabase, openDatabase } from '../../src/server/db';
import { createInstrumentRepository } from '../../src/server/db/instrument-repository';
import { migrationExecutor } from '../../src/server/db/connection';
import {
  MigrationError,
  areMigrationsCurrent,
  containsTransactionControl,
  discoverMigrations,
  migrateOnStartup,
  runMigrations,
  type MigrationErrorCode,
} from '../../src/server/db/migrate';

/**
 * The forward-only, checksummed migration runner and the identity schema. Contract-bearing tests name
 * the ARC-* IDs they verify: ARC-DB-2 (numbered files applied in a transaction, `schema_migrations`, checksum
 * mismatch refuses), ARC-DB-3 (an applied migration is never edited), ARC-DB-5 (UTC ISO-8601 millisecond `Z`
 * text timestamps), ARC-ENT-1/2/3 (entity conventions, users, sessions). Everything runs in temporary directories
 * against fixture migration sets; the repository's `migrations/0001_identity.sql` is only ever read or copied.
 */

const root = fileURLToPath(new URL('../..', import.meta.url));
const REAL_MIGRATIONS = join(root, 'migrations');
const REAL_FILE = '0001_identity.sql';
/** The repository's second real migration (ARC-ENT-5): added beside `REAL_FILE`, never replacing it. */
const REAL_FILE_2 = '0002_rate_snapshots.sql';
const temps: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'sacacuenta-mig-'));
  temps.push(dir);
  return dir;
}

/** A migration directory holding exactly the given files. */
function fixture(files: Record<string, string>): string {
  const dir = tempDir();
  for (const [name, sql] of Object.entries(files)) writeFileSync(join(dir, name), sql);
  return dir;
}

/** A copy of the repository's real migration set, safe to edit. */
function realCopy(): string {
  const dir = tempDir();
  cpSync(REAL_MIGRATIONS, dir, { recursive: true });
  return dir;
}

/**
 * A copy of ONLY the real `0001_identity.sql`, verbatim: the "identity schema 0001" tests below are a
 * pristine-schema proof for that one migration, not a test of the repository's complete migration set, which now
 * also includes `0002_rate_snapshots.sql`.
 */
function identityOnlyRealCopy(): string {
  const dir = tempDir();
  copyFileSync(join(REAL_MIGRATIONS, REAL_FILE), join(dir, REAL_FILE));
  return dir;
}

const sha256 = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex');

/** Independent read access to the database file (a brand-new raw connection, never the manager's). */
function inspect<T>(dataDir: string, work: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(join(dataDir, 'sacacuenta.sqlite'));
  try {
    return work(db);
  } finally {
    db.close();
  }
}

const tables = (dataDir: string): string[] =>
  inspect(dataDir, (db) => db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all().map((row) => String(row['name'])));

function expectMigrationError(work: () => unknown, code: MigrationErrorCode, fileName?: string): MigrationError {
  let caught: unknown;
  try {
    work();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(MigrationError);
  const error = caught as MigrationError;
  expect(error.code).toBe(code);
  if (fileName !== undefined) {
    expect(error.file).toBe(fileName);
    expect(error.message).toContain(fileName);
  }
  return error;
}

afterEach(() => {
  closeDatabase();
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const ONE = 'CREATE TABLE one (x TEXT NOT NULL) STRICT;\n';
const TWO = 'CREATE TABLE two (x TEXT NOT NULL) STRICT;\n';
const THREE = 'CREATE TABLE three (x TEXT NOT NULL) STRICT;\n';

describe('migration discovery (ARC-DB-2: numbered files, deterministic order)', () => {
  it('orders by number regardless of directory order, and checksums the exact file bytes with SHA-256', () => {
    const dir = fixture({ '0002_second.sql': TWO, '0001_first.sql': ONE, '0003_third_thing.sql': THREE });
    const found = discoverMigrations(dir);
    expect(found.map((m) => [m.id, m.name, m.fileName])).toEqual([
      [1, 'first', '0001_first.sql'],
      [2, 'second', '0002_second.sql'],
      [3, 'third_thing', '0003_third_thing.sql'],
    ]);
    expect(found[0]?.checksum).toBe(sha256(Buffer.from(ONE)));
    expect(found[0]?.checksum).toMatch(/^[0-9a-f]{64}$/);
    expect(found[1]?.sql).toBe(TWO);
  });

  it('ignores files that are not .sql, and refuses every .sql file that is not NNNN_name.sql', () => {
    expect(discoverMigrations(fixture({ '0001_a.sql': ONE, 'README.md': 'x', 'notes.txt': 'y' })).map((m) => m.id)).toEqual([1]);
    for (const bad of ['1_a.sql', '00001_a.sql', '0001_A.sql', '0001-a.sql', '0001_.sql', '0001_a b.sql', 'initial.sql', '0000_zero.sql']) {
      expectMigrationError(() => discoverMigrations(fixture({ '0001_ok.sql': ONE, [bad]: TWO })), 'INVALID_FILE_NAME', bad);
    }
  });

  it('refuses two files with the same number', () => {
    expectMigrationError(() => discoverMigrations(fixture({ '0001_a.sql': ONE, '0001_b.sql': TWO })), 'DUPLICATE_ID', '0001_b.sql');
  });

  it('refuses a gap in the numbers (0001, 0003) and a set that does not start at 0001', () => {
    expectMigrationError(() => discoverMigrations(fixture({ '0001_a.sql': ONE, '0003_c.sql': THREE })), 'GAP', '0003_c.sql');
    expectMigrationError(() => discoverMigrations(fixture({ '0002_b.sql': TWO })), 'GAP', '0002_b.sql');
  });

  it('an unreadable or missing directory is an error, not an empty set', () => {
    expectMigrationError(() => discoverMigrations(join(tempDir(), 'absent')), 'DIRECTORY_UNREADABLE');
  });
});

describe('runMigrations: fresh apply and clean re-run (ARC-DB-2, ARC-DB-5)', () => {
  it('applies the real migration set to a fresh database and records id, name, checksum and applied_at', () => {
    const dataDir = tempDir();
    const at = new Date('2026-09-21T01:02:03.456Z');
    const result = runMigrations(openDatabase({ dataDir }), { migrationsDir: REAL_MIGRATIONS, now: () => at });
    expect(result.applied).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20]);
    expect(tables(dataDir)).toEqual(['ad_clicks', 'ad_impressions', 'ad_slots', 'ad_tracking_uses', 'admin_audit', 'admin_sessions', 'advertisers', 'campaign_slots', 'campaigns', 'creatives', 'daily_counters', 'import_parts', 'import_transfers', 'manual_rates', 'product_acquisition_versions', 'product_additional_costs', 'products', 'provider_health', 'provider_instruments', 'provider_rejections', 'provider_sync_state', 'rate_snapshots', 'schema_migrations', 'sessions', 'users']);
    const rows = inspect(dataDir, (db) => db.prepare('SELECT id, name, checksum, applied_at FROM schema_migrations').all());
    expect(rows).toEqual([
      { id: 1, name: 'identity', checksum: sha256(readFileSync(join(REAL_MIGRATIONS, REAL_FILE))), applied_at: '2026-09-21T01:02:03.456Z' },
      { id: 2, name: 'rate_snapshots', checksum: sha256(readFileSync(join(REAL_MIGRATIONS, REAL_FILE_2))), applied_at: '2026-09-21T01:02:03.456Z' },
      { id: 3, name: 'manual_rates', checksum: sha256(readFileSync(join(REAL_MIGRATIONS, '0003_manual_rates.sql'))), applied_at: '2026-09-21T01:02:03.456Z' },
      { id: 4, name: 'inventory', checksum: sha256(readFileSync(join(REAL_MIGRATIONS, '0004_inventory.sql'))), applied_at: '2026-09-21T01:02:03.456Z' },
      { id: 5, name: 'ads', checksum: sha256(readFileSync(join(REAL_MIGRATIONS, '0005_ads.sql'))), applied_at: '2026-09-21T01:02:03.456Z' },
      { id: 6, name: 'ad_tracking_uses', checksum: sha256(readFileSync(join(REAL_MIGRATIONS, '0006_ad_tracking_uses.sql'))), applied_at: '2026-09-21T01:02:03.456Z' },
      { id: 7, name: 'admin_sessions', checksum: sha256(readFileSync(join(REAL_MIGRATIONS, '0007_admin_sessions.sql'))), applied_at: '2026-09-21T01:02:03.456Z' },
      { id: 8, name: 'admin_audit', checksum: sha256(readFileSync(join(REAL_MIGRATIONS, '0008_admin_audit.sql'))), applied_at: '2026-09-21T01:02:03.456Z' },
      { id: 9, name: 'provider_health', checksum: sha256(readFileSync(join(REAL_MIGRATIONS, '0009_provider_health.sql'))), applied_at: '2026-09-21T01:02:03.456Z' },
      { id: 10, name: 'daily_counters', checksum: sha256(readFileSync(join(REAL_MIGRATIONS, '0010_daily_counters.sql'))), applied_at: '2026-09-21T01:02:03.456Z' },
      { id: 11, name: 'provider_instruments', checksum: sha256(readFileSync(join(REAL_MIGRATIONS, '0011_provider_instruments.sql'))), applied_at: '2026-09-21T01:02:03.456Z' },
      { id: 12, name: 'instrument_decisions', checksum: sha256(readFileSync(join(REAL_MIGRATIONS, '0012_instrument_decisions.sql'))), applied_at: '2026-09-21T01:02:03.456Z' },
      { id: 13, name: 'provider_sync_state', checksum: sha256(readFileSync(join(REAL_MIGRATIONS, '0013_provider_sync_state.sql'))), applied_at: '2026-09-21T01:02:03.456Z' },
      { id: 14, name: 'withdrawal_provenance', checksum: sha256(readFileSync(join(REAL_MIGRATIONS, '0014_withdrawal_provenance.sql'))), applied_at: '2026-09-21T01:02:03.456Z' },
      { id: 15, name: 'observation_provenance', checksum: sha256(readFileSync(join(REAL_MIGRATIONS, '0015_observation_provenance.sql'))), applied_at: '2026-09-21T01:02:03.456Z' },
      { id: 16, name: 'purchase_rate_provenance', checksum: sha256(readFileSync(join(REAL_MIGRATIONS, '0016_purchase_rate_provenance.sql'))), applied_at: '2026-09-21T01:02:03.456Z' },
      { id: 17, name: 'portable_products', checksum: sha256(readFileSync(join(REAL_MIGRATIONS, '0017_portable_products.sql'))), applied_at: '2026-09-21T01:02:03.456Z' },
      { id: 18, name: 'additional_purchases', checksum: sha256(readFileSync(join(REAL_MIGRATIONS, '0018_additional_purchases.sql'))), applied_at: '2026-09-21T01:02:03.456Z' },
      { id: 19, name: 'import_parts', checksum: sha256(readFileSync(join(REAL_MIGRATIONS, '0019_import_parts.sql'))), applied_at: '2026-09-21T01:02:03.456Z' },
      { id: 20, name: 'import_transfers', checksum: sha256(readFileSync(join(REAL_MIGRATIONS, '0020_import_transfers.sql'))), applied_at: '2026-09-21T01:02:03.456Z' },
    ]);
  });

  it('applied_at is a UTC ISO-8601 timestamp with milliseconds and Z when the system clock is used (ARC-DB-5)', () => {
    const dataDir = tempDir();
    runMigrations(openDatabase({ dataDir }), { migrationsDir: fixture({ '0001_a.sql': ONE }) });
    const value = inspect(dataDir, (db) => String(db.prepare('SELECT applied_at FROM schema_migrations').get()?.['applied_at']));
    expect(value).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    expect(new Date(value).toISOString()).toBe(value);
  });

  it('a second run is a no-op: nothing is re-executed, rows and checksums and schema are unchanged, no error', () => {
    const dataDir = tempDir();
    const db = openDatabase({ dataDir });
    const dir = fixture({ '0001_one.sql': ONE, '0002_two.sql': TWO });
    runMigrations(db, { migrationsDir: dir, now: () => new Date('2026-09-21T00:00:00.000Z') });
    const before = inspect(dataDir, (d) => ({
      rows: d.prepare('SELECT * FROM schema_migrations ORDER BY id').all(),
      schema: d.prepare('SELECT type, name, sql FROM sqlite_master ORDER BY name').all(),
      version: d.prepare('PRAGMA schema_version').get(),
    }));
    // A re-executed CREATE TABLE would throw, so an empty `applied` plus equal state proves nothing ran again.
    expect(runMigrations(db, { migrationsDir: dir, now: () => new Date('2027-01-01T00:00:00.000Z') }).applied).toEqual([]);
    const after = inspect(dataDir, (d) => ({
      rows: d.prepare('SELECT * FROM schema_migrations ORDER BY id').all(),
      schema: d.prepare('SELECT type, name, sql FROM sqlite_master ORDER BY name').all(),
      version: d.prepare('PRAGMA schema_version').get(),
    }));
    expect(after).toEqual(before);
    expect(after.rows).toHaveLength(2);
  });

  it('applies only what is pending when a later migration is added, leaving earlier rows alone', () => {
    const dataDir = tempDir();
    const db = openDatabase({ dataDir });
    const dir = fixture({ '0001_one.sql': ONE });
    runMigrations(db, { migrationsDir: dir });
    writeFileSync(join(dir, '0002_two.sql'), TWO);
    expect(runMigrations(db, { migrationsDir: dir }).applied).toEqual([2]);
    expect(tables(dataDir)).toEqual(['one', 'schema_migrations', 'two']);
  });

  it('an empty migration set applies nothing and still creates the metadata table', () => {
    const dataDir = tempDir();
    expect(runMigrations(openDatabase({ dataDir }), { migrationsDir: tempDir() }).applied).toEqual([]);
    expect(tables(dataDir)).toEqual(['schema_migrations']);
  });
});

describe('an invalid migration set is refused before anything is applied', () => {
  it('a gap (0001, 0003) leaves the database without any migration table or effect', () => {
    const dataDir = tempDir();
    const db = openDatabase({ dataDir });
    expectMigrationError(() => runMigrations(db, { migrationsDir: fixture({ '0001_a.sql': ONE, '0003_c.sql': THREE }) }), 'GAP', '0003_c.sql');
    expect(tables(dataDir)).toEqual([]);
  });

  it('a recorded set that skips a number is a gap (0001 and 0003 applied, 0002 never)', () => {
    const dataDir = tempDir();
    const db = openDatabase({ dataDir });
    const dir = fixture({ '0001_a.sql': ONE, '0002_b.sql': TWO, '0003_c.sql': THREE });
    runMigrations(db, { migrationsDir: dir });
    inspect(dataDir, (d) => d.exec('DELETE FROM schema_migrations WHERE id = 2'));
    expectMigrationError(() => runMigrations(db, { migrationsDir: dir }), 'GAP', '0003_c.sql');
  });
});

describe('checksum mismatch (ARC-DB-2 refuse to start, ARC-DB-3 never edit an applied migration)', () => {
  it('refuses an edited copy of an applied migration, names the file, and leaves the database intact', () => {
    const dataDir = tempDir();
    const db = openDatabase({ dataDir });
    const copy = realCopy();
    runMigrations(db, { migrationsDir: copy });
    const original = inspect(dataDir, (d) => ({
      rows: d.prepare('SELECT * FROM schema_migrations').all(),
      schema: d.prepare('SELECT type, name, sql FROM sqlite_master ORDER BY name').all(),
    }));

    writeFileSync(join(copy, REAL_FILE), `${readFileSync(join(copy, REAL_FILE), 'utf8')}\n-- edited after it was applied\n`);
    expectMigrationError(() => runMigrations(db, { migrationsDir: copy }), 'CHECKSUM_MISMATCH', REAL_FILE);

    const after = inspect(dataDir, (d) => ({
      rows: d.prepare('SELECT * FROM schema_migrations').all(),
      schema: d.prepare('SELECT type, name, sql FROM sqlite_master ORDER BY name').all(),
    }));
    expect(after).toEqual(original);
    // The recorded checksum is still the ORIGINAL file's, not the edited copy's.
    expect(after.rows[0]).toMatchObject({ checksum: sha256(readFileSync(join(REAL_MIGRATIONS, REAL_FILE))) });
    expect(db.ping()).toBe(true);
  });

  it('a mismatch stops the run before a pending later migration is applied', () => {
    const dataDir = tempDir();
    const db = openDatabase({ dataDir });
    const dir = fixture({ '0001_one.sql': ONE });
    runMigrations(db, { migrationsDir: dir });
    writeFileSync(join(dir, '0001_one.sql'), `${ONE}-- edited\n`);
    writeFileSync(join(dir, '0002_two.sql'), TWO);
    expectMigrationError(() => runMigrations(db, { migrationsDir: dir }), 'CHECKSUM_MISMATCH', '0001_one.sql');
    expect(tables(dataDir)).toEqual(['one', 'schema_migrations']);
  });

  it('the authoritative migration files are never modified by these tests', () => {
    const discovered = discoverMigrations(REAL_MIGRATIONS);
    expect(sha256(readFileSync(join(REAL_MIGRATIONS, REAL_FILE)))).toBe(discovered[0]?.checksum);
    expect(sha256(readFileSync(join(REAL_MIGRATIONS, REAL_FILE_2)))).toBe(discovered[1]?.checksum);
    expect(readdirSync(REAL_MIGRATIONS)).toEqual([REAL_FILE, REAL_FILE_2, '0003_manual_rates.sql', '0004_inventory.sql', '0005_ads.sql', '0006_ad_tracking_uses.sql', '0007_admin_sessions.sql', '0008_admin_audit.sql', '0009_provider_health.sql', '0010_daily_counters.sql', '0011_provider_instruments.sql', '0012_instrument_decisions.sql', '0013_provider_sync_state.sql', '0014_withdrawal_provenance.sql', '0015_observation_provenance.sql', '0016_purchase_rate_provenance.sql', '0017_portable_products.sql', '0018_additional_purchases.sql', '0019_import_parts.sql', '0020_import_transfers.sql']);
  });
});

describe('applied migrations that do not match the set', () => {
  it('an applied migration that is absent from the set is refused, not ignored (UNKNOWN_APPLIED)', () => {
    const dataDir = tempDir();
    const db = openDatabase({ dataDir });
    runMigrations(db, { migrationsDir: fixture({ '0001_one.sql': ONE, '0002_two.sql': TWO }) });
    expectMigrationError(() => runMigrations(db, { migrationsDir: fixture({ '0001_one.sql': ONE }) }), 'UNKNOWN_APPLIED', '0002_two.sql');
    expect(tables(dataDir)).toEqual(['one', 'schema_migrations', 'two']);
  });

  it('a recorded migration with a number beyond the set (e.g. 0007) is refused', () => {
    const dataDir = tempDir();
    const db = openDatabase({ dataDir });
    const dir = fixture({ '0001_one.sql': ONE });
    runMigrations(db, { migrationsDir: dir });
    inspect(dataDir, (d) =>
      d.prepare('INSERT INTO schema_migrations (id, name, checksum, applied_at) VALUES (7, ?, ?, ?)').run('future', 'a'.repeat(64), '2026-09-21T00:00:00.000Z'),
    );
    expectMigrationError(() => runMigrations(db, { migrationsDir: dir }), 'UNKNOWN_APPLIED', '0007_future.sql');
  });

  it('a recorded migration whose name differs from the file with the same number is refused (NAME_MISMATCH)', () => {
    const dataDir = tempDir();
    const db = openDatabase({ dataDir });
    runMigrations(db, { migrationsDir: fixture({ '0001_one.sql': ONE }) });
    expectMigrationError(() => runMigrations(db, { migrationsDir: fixture({ '0001_renamed.sql': ONE }) }), 'NAME_MISMATCH', '0001_renamed.sql');
  });
});

describe('a failed migration rolls back completely (ARC-DB-2: transaction per migration)', () => {
  const failing = 'CREATE TABLE half (x TEXT NOT NULL) STRICT;\nINSERT INTO half (x) VALUES (\'kept?\');\nINSERT INTO does_not_exist (x) VALUES (1);\n';

  it('leaves no partial table or row, records nothing for it, and keeps the earlier migration', () => {
    const dataDir = tempDir();
    const db = openDatabase({ dataDir });
    const dir = fixture({ '0001_one.sql': ONE, '0002_boom.sql': failing, '0003_three.sql': THREE });
    const error = expectMigrationError(() => runMigrations(db, { migrationsDir: dir }), 'MIGRATION_FAILED', '0002_boom.sql');
    expect((error.cause as Error).message).toContain('does_not_exist');
    expect(tables(dataDir)).toEqual(['one', 'schema_migrations']); // 0001 committed; `half` and 0003 never happened
    expect(inspect(dataDir, (d) => d.prepare('SELECT id FROM schema_migrations').all())).toEqual([{ id: 1 }]);
    expect(db.ping()).toBe(true);
  });

  it('the database stays usable: a corrected set applies from where it stopped', () => {
    const dataDir = tempDir();
    const db = openDatabase({ dataDir });
    expectMigrationError(() => runMigrations(db, { migrationsDir: fixture({ '0001_one.sql': ONE, '0002_boom.sql': failing }) }), 'MIGRATION_FAILED');
    expect(runMigrations(db, { migrationsDir: fixture({ '0001_one.sql': ONE, '0002_boom.sql': TWO }) }).applied).toEqual([2]);
    expect(tables(dataDir)).toEqual(['one', 'schema_migrations', 'two']);
  });

  it('a migration that carries its own transaction control is refused BEFORE anything runs, so no half-migration can be committed', () => {
    // One database serves all eight statements (creating and configuring a new file costs ~10 fsyncs each and made this
    // test proportional to disk latency). Nothing may ever be created in it, so the "no tables at all" check after each
    // refusal is as strict as with a fresh file per statement: a table left by an earlier statement would fail the next check.
    const dataDir = tempDir();
    const db = openDatabase({ dataDir });
    for (const control of ['COMMIT', 'commit transaction', 'END', 'ROLLBACK', 'BEGIN', 'BEGIN IMMEDIATE', 'SAVEPOINT s', 'RELEASE s']) {
      expectMigrationError(() => runMigrations(db, { migrationsDir: fixture({ '0001_sneaky.sql': `${ONE}${control};\n` }) }), 'TRANSACTION_CONTROL', '0001_sneaky.sql');
      expect(tables(dataDir), control).toEqual([]); // not even the metadata table: nothing was touched
      expect(db.ping(), control).toBe(true); // and the connection is still healthy
    }
  });

  it('but words in comments and string literals are not transaction control, and a trigger body (BEGIN … END) is allowed', () => {
    const dataDir = tempDir();
    const sql = [
      '-- COMMIT; this comment must not matter',
      '/* BEGIN; ROLLBACK; */',
      "CREATE TABLE t (x TEXT NOT NULL, note TEXT NOT NULL DEFAULT 'COMMIT;') STRICT;",
      "INSERT INTO t (x, note) VALUES ('BEGIN', 'END;');",
      'CREATE TRIGGER t_no_delete BEFORE DELETE ON t BEGIN SELECT RAISE(ABORT, \'no deletes\'); END;',
      '',
    ].join('\n');
    expect(runMigrations(openDatabase({ dataDir }), { migrationsDir: fixture({ '0001_ok.sql': sql }) }).applied).toEqual([1]);
    expect(() => inspect(dataDir, (d) => d.exec('DELETE FROM t'))).toThrow(/no deletes/);
    expect(containsTransactionControl(sql)).toBe(false);
    expect(containsTransactionControl(`${sql}COMMIT;`)).toBe(true);
  });
});

describe('two runners in separate processes never double-apply (ARC-DB-2)', () => {
  const HELPER = join(root, 'tests/db/fixtures/migrate-process.mts');
  const SET = {
    '0001_a.sql': `${ONE}WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 60000) INSERT INTO one (x) SELECT 'row' || i FROM n;\n`,
    '0002_b.sql': `${TWO}WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 60000) INSERT INTO two (x) SELECT 'row' || i FROM n;\n`,
    '0003_c.sql': `${THREE}WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 60000) INSERT INTO three (x) SELECT 'row' || i FROM n;\n`,
  };

  interface Outcome {
    code: number | null;
    line: { status?: string; applied?: number[]; error?: string; code?: string };
    stderr: string;
  }

  /** Children still running: reaped (killed and awaited) after every test, so a timeout or a failed assertion leaves no orphan holding a database. */
  const children = new Set<ChildProcess>();

  afterEach(async () => {
    const live = [...children].filter((child) => child.exitCode === null && child.signalCode === null);
    for (const child of live) child.kill('SIGKILL');
    await Promise.all(live.map((child) => new Promise<void>((resolve) => child.once('close', () => resolve()))));
    children.clear();
  });

  function runChild(dataDir: string, migrationsDir: string, goAt: number): Promise<Outcome> {
    return new Promise((resolve) => {
      const child = spawn(process.execPath, [HELPER, dataDir, migrationsDir, String(goAt)], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
      children.add(child);
      let out = '';
      let err = '';
      child.stdout.on('data', (chunk: Buffer) => (out += chunk.toString()));
      child.stderr.on('data', (chunk: Buffer) => (err += chunk.toString()));
      // `close`, not `exit`: it fires only after both pipes are drained, so the final JSON line is never read half-delivered on a loaded machine.
      child.once('close', (code, signal) => {
        children.delete(child);
        const last = out.trim().split('\n').pop() ?? '';
        let line: Outcome['line'];
        try {
          line = JSON.parse(last || '{}') as Outcome['line'];
        } catch {
          line = { error: `unparsable child output: ${last.slice(0, 200)}` };
        }
        resolve({ code, line, stderr: `${err}${signal === null ? '' : ` [terminated by ${signal}]`}` });
      });
    });
  }

  it('over 8 rounds on fresh databases, each migration is applied by exactly one of the two processes', async () => {
    let roundsWithALoser = 0;
    for (let round = 0; round < 8; round += 1) {
      const dataDir = tempDir();
      const dir = fixture(SET);
      const goAt = Date.now() + 600;
      const [a, b] = await Promise.all([runChild(dataDir, dir, goAt), runChild(dataDir, dir, goAt)]);
      expect([a.code, b.code], `${a.stderr}${b.stderr}`).toEqual([0, 0]);
      expect([a.line, b.line]).toMatchObject([{ status: 'complete' }, { status: 'complete' }]);
      const applied = [...(a.line.applied ?? []), ...(b.line.applied ?? [])].sort();
      expect(applied, 'every migration applied exactly once across both processes').toEqual([1, 2, 3]);
      if ((a.line.applied ?? []).length < 3 && (b.line.applied ?? []).length < 3) roundsWithALoser += 1;

      inspect(dataDir, (db) => {
        expect(db.prepare('SELECT id FROM schema_migrations ORDER BY id').all()).toEqual([{ id: 1 }, { id: 2 }, { id: 3 }]);
        for (const table of ['one', 'two', 'three']) expect(db.prepare(`SELECT count(*) AS n FROM ${table}`).get()).toEqual({ n: 60000 });
        expect(db.prepare('PRAGMA integrity_check').get()).toEqual({ integrity_check: 'ok' });
      });
      expect(areMigrationsCurrent(dataDir, { migrationsDir: dir })).toBe(true);
      closeDatabase();
    }
    // Informational: rounds in which the work was actually split between the processes (timing dependent, not asserted).
    expect(roundsWithALoser).toBeGreaterThanOrEqual(0);
  }, 60_000);

  it('a loser that starts after the winner finished observes the completed state and applies nothing', async () => {
    const dataDir = tempDir();
    const dir = fixture(SET);
    const first = await runChild(dataDir, dir, Date.now());
    const second = await runChild(dataDir, dir, Date.now());
    expect(first.line).toEqual({ status: 'complete', applied: [1, 2, 3] });
    expect(second.line).toEqual({ status: 'complete', applied: [] });
  });
});

describe('areMigrationsCurrent (readiness helper, ARC-OBS-3)', () => {
  it('is false on a database that was never migrated, true once migrated, and false after a checksum edit', () => {
    const dataDir = tempDir();
    const copy = realCopy();
    expect(areMigrationsCurrent(dataDir, { migrationsDir: copy })).toBe(false);
    runMigrations(openDatabase({ dataDir }), { migrationsDir: copy });
    expect(areMigrationsCurrent(dataDir, { migrationsDir: copy })).toBe(true);
    writeFileSync(join(copy, REAL_FILE), `${readFileSync(join(copy, REAL_FILE), 'utf8')}-- edited\n`);
    expect(areMigrationsCurrent(dataDir, { migrationsDir: copy })).toBe(false);
  });

  it('is false when a newer migration is pending, when an applied one is unknown, and when the directory is missing', () => {
    const dataDir = tempDir();
    const dir = fixture({ '0001_one.sql': ONE });
    runMigrations(openDatabase({ dataDir }), { migrationsDir: dir });
    writeFileSync(join(dir, '0002_two.sql'), TWO);
    expect(areMigrationsCurrent(dataDir, { migrationsDir: dir })).toBe(false);
    expect(areMigrationsCurrent(dataDir, { migrationsDir: fixture({}) })).toBe(false);
    expect(areMigrationsCurrent(dataDir, { migrationsDir: join(tempDir(), 'absent') })).toBe(false);
  });

  it('never throws: a missing dataDir or an unopenable database is simply false', () => {
    expect(areMigrationsCurrent(join(tempDir(), 'absent'), { migrationsDir: REAL_MIGRATIONS })).toBe(false);
    const blocked = tempDir();
    mkdirSync(join(blocked, 'sacacuenta.sqlite'));
    expect(areMigrationsCurrent(blocked, { migrationsDir: REAL_MIGRATIONS })).toBe(false);
  });
});

describe('migrateOnStartup (the startup gate the instrumentation hook awaits)', () => {
  it('opens the database, applies everything and reports the applied ids', async () => {
    const dataDir = tempDir();
    expect(await migrateOnStartup({ dataDir, migrationsDir: REAL_MIGRATIONS })).toEqual({ status: 'complete', applied: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20] });
    expect(await migrateOnStartup({ dataDir, migrationsDir: REAL_MIGRATIONS })).toEqual({ status: 'complete', applied: [] });
  });

  it('an unavailable database is reported (readiness will say 503), never thrown', async () => {
    expect(await migrateOnStartup({ dataDir: join(tempDir(), 'absent'), migrationsDir: REAL_MIGRATIONS })).toEqual({
      status: 'database_unavailable',
      code: 'DATA_DIR_UNUSABLE',
    });
    const blocked = tempDir();
    mkdirSync(join(blocked, 'sacacuenta.sqlite'));
    expect(await migrateOnStartup({ dataDir: blocked, migrationsDir: REAL_MIGRATIONS })).toEqual({ status: 'database_unavailable', code: 'OPEN_FAILED' });
  });

  it('a migration problem rejects (checksum mismatch, invalid set): the start must not proceed', async () => {
    const dataDir = tempDir();
    const copy = realCopy();
    await migrateOnStartup({ dataDir, migrationsDir: copy });
    writeFileSync(join(copy, REAL_FILE), `${readFileSync(join(copy, REAL_FILE), 'utf8')}-- edited\n`);
    await expect(migrateOnStartup({ dataDir, migrationsDir: copy })).rejects.toMatchObject({ code: 'CHECKSUM_MISMATCH' });
    await expect(migrateOnStartup({ dataDir, migrationsDir: fixture({ '0001_a.sql': ONE, '0003_c.sql': THREE }) })).rejects.toMatchObject({ code: 'GAP' });
  });
});

describe('identity schema 0001 (ARC-ENT-1, ARC-ENT-2 users, ARC-ENT-3 sessions)', () => {
  const USER = '3f2b8c1e-9d4a-4b7e-8a61-0c5d7e9f1a23';
  const USER_2 = '9a1c5e7b-2d3f-4a6b-9c8d-1e2f3a4b5c6d';
  const SESSION = 'b7d1e3f5-a2c4-4e6f-8a0b-2c4d6e8f0a1b';
  const HASH = 'a'.repeat(64);
  const T = '2026-09-21T01:02:03.456Z';

  interface Column {
    name: string;
    type: string;
    notnull: number;
    pk: number;
  }

  /**
   * The schema tests each need a pristine database holding exactly what the real `migrations/0001_identity.sql` creates.
   * The real runner builds it ONCE (and the runner's own behaviour is tested elsewhere in this file); each test works on
   * a byte copy of that file. Applying the migration per test cost ~10 fsyncs each and made these tests proportional to
   * disk latency. The copy is mutated by the test, never the template.
   */
  let template = '';
  const templateDirs: string[] = [];

  beforeAll(() => {
    const dir = mkdtempSync(join(tmpdir(), 'sacacuenta-mig-template-'));
    templateDirs.push(dir);
    expect(runMigrations(openDatabase({ dataDir: dir }), { migrationsDir: identityOnlyRealCopy() }).applied).toEqual([1]);
    closeDatabase();
    expect(readdirSync(dir)).toEqual(['sacacuenta.sqlite']); // WAL folded in: this one file is a complete database
    template = join(dir, 'sacacuenta.sqlite');
  });

  afterAll(() => {
    for (const dir of templateDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  function withSchema<R>(work: (db: DatabaseSync) => R): R {
    const dataDir = tempDir();
    copyFileSync(template, join(dataDir, 'sacacuenta.sqlite'));
    return inspect(dataDir, (db) => {
      db.exec('PRAGMA foreign_keys = ON');
      return work(db);
    });
  }

  const columns = (db: DatabaseSync, table: string): Column[] =>
    db.prepare(`PRAGMA table_info(${table})`).all().map((c) => ({ name: String(c['name']), type: String(c['type']), notnull: Number(c['notnull']), pk: Number(c['pk']) }));

  const insertUser = (db: DatabaseSync, id = USER, status = 'ACTIVE', created = T, seen = T): void => {
    db.prepare('INSERT INTO users (id, created_at, last_seen_at, status) VALUES (?, ?, ?, ?)').run(id, created, seen, status);
  };
  const insertSession = (db: DatabaseSync, over: Partial<Record<'id' | 'user' | 'hash' | 'created' | 'seen' | 'expires' | 'revoked', string | null>> = {}): void => {
    const v = { id: SESSION, user: USER, hash: HASH, created: T, seen: T, expires: T, revoked: null, ...over };
    db.prepare('INSERT INTO sessions (id, user_id, token_hash, created_at, last_seen_at, expires_at, revoked_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
      v.id, v.user, v.hash, v.created, v.seen, v.expires, v.revoked,
    );
  };

  it('users has exactly id, created_at, last_seen_at, status: TEXT, NOT NULL, id is the primary key (ARC-ENT-2)', () => {
    withSchema((db) => {
      expect(columns(db, 'users')).toEqual([
        { name: 'id', type: 'TEXT', notnull: 1, pk: 1 },
        { name: 'created_at', type: 'TEXT', notnull: 1, pk: 0 },
        { name: 'last_seen_at', type: 'TEXT', notnull: 1, pk: 0 },
        { name: 'status', type: 'TEXT', notnull: 1, pk: 0 },
      ]);
    });
  });

  it('sessions has exactly the ARC-ENT-3 columns; only revoked_at is nullable; id is the primary key', () => {
    withSchema((db) => {
      expect(columns(db, 'sessions')).toEqual([
        { name: 'id', type: 'TEXT', notnull: 1, pk: 1 },
        { name: 'user_id', type: 'TEXT', notnull: 1, pk: 0 },
        { name: 'token_hash', type: 'TEXT', notnull: 1, pk: 0 },
        { name: 'created_at', type: 'TEXT', notnull: 1, pk: 0 },
        { name: 'last_seen_at', type: 'TEXT', notnull: 1, pk: 0 },
        { name: 'expires_at', type: 'TEXT', notnull: 1, pk: 0 },
        { name: 'revoked_at', type: 'TEXT', notnull: 0, pk: 0 },
      ]);
    });
  });

  it('declares one foreign key sessions.user_id -> users.id with no cascade, a UNIQUE token_hash and an index on user_id', () => {
    withSchema((db) => {
      const fks = db.prepare('PRAGMA foreign_key_list(sessions)').all();
      expect(fks).toHaveLength(1);
      expect(fks[0]).toMatchObject({ table: 'users', from: 'user_id', to: 'id', on_update: 'NO ACTION', on_delete: 'NO ACTION' });
      const indexes = db.prepare('PRAGMA index_list(sessions)').all().map((i) => ({ name: String(i['name']), unique: Number(i['unique']) }));
      // TEXT primary keys carry their own unique autoindex; the other unique index is the token_hash one.
      const uniqueColumns = indexes.filter((i) => i.unique === 1).map((i) => db.prepare(`PRAGMA index_info(${JSON.stringify(i.name)})`).all().map((c) => c['name']));
      expect(uniqueColumns.sort()).toEqual([['id'], ['token_hash']]);
      expect(indexes.find((i) => i.name === 'sessions_user_id_idx')).toEqual({ name: 'sessions_user_id_idx', unique: 0 });
      expect(db.prepare('PRAGMA index_info(sessions_user_id_idx)').all().map((c) => c['name'])).toEqual(['user_id']);
    });
  });

  it('creates only users, sessions, their indexes and schema_migrations: no other table, view or trigger, and no seed rows', () => {
    withSchema((db) => {
      expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all().map((r) => r['name'])).toEqual(['schema_migrations', 'sessions', 'users']);
      expect(db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type IN ('view', 'trigger')").get()).toEqual({ n: 0 });
      expect(db.prepare('SELECT count(*) AS n FROM users').get()).toEqual({ n: 0 });
      expect(db.prepare('SELECT count(*) AS n FROM sessions').get()).toEqual({ n: 0 });
      expect(db.prepare("SELECT strict FROM pragma_table_list WHERE name IN ('users', 'sessions', 'schema_migrations')").all()).toEqual([{ strict: 1 }, { strict: 1 }, { strict: 1 }]);
    });
  });

  it('accepts a valid user and session, with a NULL revoked_at and with a valid revoked_at', () => {
    withSchema((db) => {
      insertUser(db);
      insertUser(db, USER_2, 'DISABLED');
      insertSession(db);
      insertSession(db, { id: '0e1d2c3b-4a59-4687-b7a6-958473625140', hash: 'b'.repeat(64), revoked: '2026-09-22T00:00:00.000Z' });
      expect(db.prepare('SELECT count(*) AS n FROM sessions').get()).toEqual({ n: 2 });
    });
  });

  it('ids must be lowercase UUIDv4 (ARC-ENT-1a) in both tables', () => {
    withSchema((db) => {
      for (const bad of ['', 'user-1', USER.toUpperCase(), '3f2b8c1e-9d4a-1b7e-8a61-0c5d7e9f1a23', '3f2b8c1e-9d4a-4b7e-7a61-0c5d7e9f1a23', `${USER}0`, USER.replace(/-/g, '')]) {
        expect(() => insertUser(db, bad), `users.id ${bad}`).toThrow(/CHECK/);
      }
      insertUser(db);
      expect(() => insertSession(db, { id: 'not-a-uuid' })).toThrow(/CHECK/);
    });
  });

  it('status is ACTIVE or DISABLED only (ARC-ENT-1e)', () => {
    withSchema((db) => {
      for (const bad of ['active', 'ROOT', '', 'DELETED']) expect(() => insertUser(db, USER, bad), bad).toThrow(/CHECK/);
      insertUser(db, USER, 'ACTIVE');
      insertUser(db, USER_2, 'DISABLED');
    });
  });

  it('every timestamp is UTC ISO-8601 with milliseconds and Z, and a real date (ARC-DB-5, ARC-ENT-1b)', () => {
    withSchema((db) => {
      const bad = ['2026-09-21 01:02:03.456Z', '2026-09-21T01:02:03Z', '2026-09-21T01:02:03.456', '2026-09-21T01:02:03.456+00:00', '2026-13-21T01:02:03.456Z', '2026-02-30T01:02:03.456Z', 'yesterday', ''];
      for (const value of bad) {
        expect(() => insertUser(db, USER, 'ACTIVE', value), `users.created_at ${value}`).toThrow(/CHECK/);
        expect(() => insertUser(db, USER, 'ACTIVE', T, value), `users.last_seen_at ${value}`).toThrow(/CHECK/);
      }
      insertUser(db);
      for (const value of bad) {
        expect(() => insertSession(db, { created: value }), `sessions.created_at ${value}`).toThrow(/CHECK/);
        expect(() => insertSession(db, { seen: value }), `sessions.last_seen_at ${value}`).toThrow(/CHECK/);
        expect(() => insertSession(db, { expires: value }), `sessions.expires_at ${value}`).toThrow(/CHECK/);
        expect(() => insertSession(db, { revoked: value }), `sessions.revoked_at ${value}`).toThrow(/CHECK/);
      }
    });
  });

  it('NOT NULL is enforced on every column except revoked_at (ARC-ENT-1f)', () => {
    withSchema((db) => {
      for (const column of ['id', 'created_at', 'last_seen_at', 'status']) {
        const values: Record<string, string | null> = { id: USER, created_at: T, last_seen_at: T, status: 'ACTIVE', [column]: null };
        expect(() => db.prepare('INSERT INTO users (id, created_at, last_seen_at, status) VALUES (?, ?, ?, ?)').run(values['id'] as string, values['created_at'] as string, values['last_seen_at'] as string, values['status'] as string), `users.${column}`).toThrow(/NOT NULL/);
      }
      insertUser(db);
      const keys = ['id', 'user', 'hash', 'created', 'seen', 'expires'] as const;
      for (const key of keys) expect(() => insertSession(db, { [key]: null }), `sessions.${key}`).toThrow(/NOT NULL/);
      insertSession(db, { revoked: null });
    });
  });

  it('token_hash is 64 lowercase hex characters and UNIQUE (ARC-ENT-3, ARC-ID-3, ARC-ID-12)', () => {
    withSchema((db) => {
      insertUser(db);
      for (const bad of ['', 'a'.repeat(63), 'a'.repeat(65), 'A'.repeat(64), 'g'.repeat(64), `${'a'.repeat(63)}-`]) {
        expect(() => insertSession(db, { hash: bad }), bad).toThrow(/CHECK/);
      }
      insertSession(db);
      expect(() => insertSession(db, { id: '0e1d2c3b-4a59-4687-b7a6-958473625140' })).toThrow(/UNIQUE/);
    });
  });

  it('the foreign key is enforced: no session without a user, and a user with sessions cannot be deleted (no cascade)', () => {
    withSchema((db) => {
      expect(() => insertSession(db)).toThrow(/FOREIGN KEY/);
      insertUser(db);
      insertSession(db);
      expect(() => db.prepare('DELETE FROM users WHERE id = ?').run(USER)).toThrow(/FOREIGN KEY/);
      expect(db.prepare('SELECT count(*) AS n FROM users').get()).toEqual({ n: 1 });
      db.prepare('DELETE FROM sessions WHERE id = ?').run(SESSION);
      db.prepare('DELETE FROM users WHERE id = ?').run(USER);
    });
  });

  it('tables are STRICT: a value of the wrong storage type is rejected', () => {
    withSchema((db) => {
      const insert = db.prepare('INSERT INTO users (id, created_at, last_seen_at, status) VALUES (?, ?, ?, ?)');
      expect(() => insert.run(USER, new Uint8Array([1, 2, 3]), T, 'ACTIVE')).toThrow(/cannot store BLOB value in TEXT column/);
      expect(() => insert.run(USER, 20260921, T, 'ACTIVE')).toThrow(/CHECK/); // an integer becomes text '20260921', which is not a timestamp
    });
  });

  it('the SQL file carries the attribution header and contains only the two tables and the index (no DML, no rollback SQL)', () => {
    const text = readFileSync(join(REAL_MIGRATIONS, REAL_FILE), 'utf8');
    expect(text.split('\n')[0]).toBe('-- Author: Roberto Martin — www.getconnection.us');
    const statements = text.replace(/^--.*$/gm, '').split(';').map((s) => s.trim()).filter(Boolean);
    expect(statements.map((s) => s.split(/\s+/).slice(0, 3).join(' '))).toEqual(['CREATE TABLE users', 'CREATE TABLE sessions', 'CREATE INDEX sessions_user_id_idx']);
    expect(text).not.toMatch(/\b(INSERT|UPDATE|DELETE|DROP|ALTER|TRIGGER|VIEW|BEGIN|COMMIT)\b/i);
    expect(readdirSync(REAL_MIGRATIONS)).toEqual(['0001_identity.sql', '0002_rate_snapshots.sql', '0003_manual_rates.sql', '0004_inventory.sql', '0005_ads.sql', '0006_ad_tracking_uses.sql', '0007_admin_sessions.sql', '0008_admin_audit.sql', '0009_provider_health.sql', '0010_daily_counters.sql', '0011_provider_instruments.sql', '0012_instrument_decisions.sql', '0013_provider_sync_state.sql', '0014_withdrawal_provenance.sql', '0015_observation_provenance.sql', '0016_purchase_rate_provenance.sql', '0017_portable_products.sql', '0018_additional_purchases.sql', '0019_import_parts.sql', '0020_import_transfers.sql']);
  });
});

describe('0012 instrument decisions, over a database that ran 0011', () => {
  it('keeps what the administrator decided, never offers what was lost, and leaves every other row as it was', () => {
    const before = tempDir();
    for (const name of readdirSync(REAL_MIGRATIONS).filter((file) => file < '0012')) copyFileSync(join(REAL_MIGRATIONS, name), join(before, name));
    const db = openDatabase({ dataDir: tempDir() });
    runMigrations(db, { migrationsDir: before });
    const sql = migrationExecutor(db);
    const at = '2026-12-26T10:00:00.000Z';
    const rows: [string, string, string | null, number, string | null][] = [
      ['USD', 'CURRENCY', '500', 1, null], ['CAD', 'CURRENCY', '350', 0, null], ['GBP', 'CURRENCY', '640', 1, at], ['CHF', 'CURRENCY', '700', 0, at],
      ['JPY', 'CRYPTO', null, 0, at], ['SEK', 'CURRENCY', '50', 0, null], ['BTC', 'CRYPTO', null, 0, null],
    ];
    for (const [code, kind, value, visible, activated] of rows) {
      sql.run('INSERT INTO provider_instruments VALUES (?, ?, ?, ?, NULL, ?, 1, ?, ?, ?, ?, ?, NULL)', 'eltoque', code, code, kind, value, visible, activated, at, at, at);
    }
    const old = 'provider, code, name, kind, calculation, cup_per_unit, published, visible, activated_at, first_seen_at, observed_at, fetched_at, unpublished_at';
    const snapshot = sql.all(`SELECT ${old} FROM provider_instruments ORDER BY code`);
    expect(runMigrations(db, { migrationsDir: REAL_MIGRATIONS }).applied).toEqual([12, 13, 14, 15, 16, 17, 18, 19, 20]);
    expect(sql.all(`SELECT ${old} FROM provider_instruments ORDER BY code`)).toEqual(snapshot);
    const decided = Object.fromEntries(sql.all('SELECT code, owner_visible, is_mock FROM provider_instruments').map((row) => [row['code'], row['owner_visible']]));
    expect(decided).toEqual({ USD: null, CAD: 0, GBP: 1, CHF: 0, JPY: 0, SEK: null, BTC: null });
    expect(() => sql.run('UPDATE provider_instruments SET owner_visible = 2')).toThrow(/CHECK/);
  });
});

describe('0013 synchronization state, over a database that ran 0012 (the previous candidate)', () => {
  const upgraded = (health: readonly (readonly [string, string, string | null])[]) => {
    closeDatabase(); // one open database at a time
    const before = tempDir();
    for (const name of readdirSync(REAL_MIGRATIONS).filter((file) => file < '0013')) copyFileSync(join(REAL_MIGRATIONS, name), join(before, name));
    const db = openDatabase({ dataDir: tempDir() });
    runMigrations(db, { migrationsDir: before });
    const sql = migrationExecutor(db);
    const at = '2026-12-26T10:00:00.000Z';
    sql.run("INSERT INTO provider_instruments VALUES ('eltoque', 'USD', 'USD', 'CURRENCY', 'MEDIAN', '500', 1, 1, NULL, ?, ?, ?, NULL, 0, 0)", at, at, at);
    const id = (index: number) => `00000000-0000-4000-8000-00000000000${index}`;
    health.forEach(([provider, time, category], index) => sql.run('INSERT INTO provider_health VALUES (?, ?, ?, ?, ?)', id(index), provider, time, category === null ? 'SUCCESS' : 'FAILURE', category));
    const old = () => [sql.all('SELECT provider, code, name, kind, calculation, cup_per_unit, published, visible, activated_at, first_seen_at, observed_at, fetched_at, unpublished_at, owner_visible, is_mock FROM provider_instruments'), sql.all('SELECT id, provider_id, at, outcome, error_category FROM provider_health ORDER BY rowid')];
    const rows = old();
    expect(runMigrations(db, { migrationsDir: REAL_MIGRATIONS }).applied).toEqual([13, 14, 15, 16, 17, 18, 19, 20]);
    expect(old()).toEqual(rows);
    expect(sql.all('SELECT sync_id FROM provider_instruments')).toEqual([{ sync_id: null }]);
    return { sql, id, state: sql.all('SELECT * FROM provider_sync_state') };
  };

  it('keeps the attempt written last, whatever its time, and calls no old value current', () => {
    const { state, id } = upgraded([['eltoque-v2', '2026-12-26T11:00:00.000Z', null], ['eltoque-v2', '2026-12-26T09:00:00.000Z', 'ProviderRateLimited'], ['mock-rate-provider', '2026-12-26T12:00:00.000Z', null]]);
    expect(state).toEqual([{ provider: 'eltoque', attempt_id: id(1), attempt_at: '2026-12-26T09:00:00.000Z', outcome: 'FAILURE', error_category: 'ProviderRateLimited', current_id: null, current_at: null, wait_from: null, wait_until: null, unknown_waits: 0, answer_is_mock: null, absence_is_mock: null, attempt_is_mock: null, wait_is_mock: null }]);
    expect(upgraded([['eltoque-v2', '2026-12-26T11:00:00.000Z', null]]).state).toMatchObject([{ outcome: 'SUCCESS', current_id: null }]);
  });

  it('has no state when elTOQUE v2 was never asked, as after 1.0.2, and refuses a contradictory one', () => {
    const { sql, state, id } = upgraded([['eltoque-rate-provider', '2026-12-26T11:00:00.000Z', null]]);
    expect(state).toEqual([]);
    const insert = (outcome: string, category: string | null, current: string | null) => () =>
      sql.run('INSERT INTO provider_sync_state (provider, attempt_id, attempt_at, outcome, error_category, current_id, current_at) VALUES (?, ?, ?, ?, ?, ?, ?)', 'eltoque', id(1), '2026-12-26T11:00:00.000Z', outcome, category, current, current === null ? null : '2026-12-26T11:00:00.000Z');
    expect(insert('FAILURE', 'ProviderTimeout', id(1))).toThrow(/CHECK/); // failed, yet something is current
    expect(insert('SUCCESS', null, id(2))).toThrow(/CHECK/); // another one is current
    expect(insert('SUCCESS', 'ProviderTimeout', id(1))).toThrow(/CHECK/);
    expect(insert('SUCCESS', null, id(1))).not.toThrow();
  });
});

describe('0014 origin of the withdrawals, over a database that ran 0013 (the previous candidate)', () => {
  const at = '2026-12-28T10:00:00.000Z';
  const [current, older] = ['00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000002'];
  /** code, published, is_mock, sync_id */
  const upgraded = (rows: readonly (readonly [string, 0 | 1, 0 | 1, string | null])[]) => {
    closeDatabase(); // one open database at a time
    const before = tempDir();
    for (const name of readdirSync(REAL_MIGRATIONS).filter((file) => file < '0014')) copyFileSync(join(REAL_MIGRATIONS, name), join(before, name));
    const db = openDatabase({ dataDir: tempDir() });
    runMigrations(db, { migrationsDir: before });
    const sql = migrationExecutor(db);
    for (const [code, published, isMock, syncId] of rows) {
      sql.run("INSERT INTO provider_instruments VALUES ('eltoque', ?, ?, 'CURRENCY', 'MEDIAN', '500', ?, 1, NULL, ?, ?, ?, ?, NULL, ?, ?)", code, code, published, at, at, at, published === 1 ? null : at, isMock, syncId);
    }
    sql.run("INSERT INTO provider_sync_state (provider, attempt_id, attempt_at, outcome, current_id, current_at) VALUES ('eltoque', ?, ?, 'SUCCESS', ?, ?)", current, at, current, at);
    const old = () => sql.all('SELECT code, name, cup_per_unit, published, unpublished_at, is_mock, sync_id FROM provider_instruments ORDER BY code');
    const values = old();
    expect(runMigrations(db, { migrationsDir: REAL_MIGRATIONS }).applied).toEqual([14, 15, 16, 17, 18, 19, 20]);
    expect(old()).toEqual(values);
    const instruments = createInstrumentRepository(db);
    return { sql, state: instruments.syncState(), origins: Object.fromEntries(instruments.list().map((row) => [row.code, [row.origin, row.withdrawalOrigin]])) };
  };

  it('keeps what is certain and calls unknown whatever was not recorded, never real', () => {
    const { sql, state, origins } = upgraded([['CAD', 0, 0, older], ['EUR', 1, 1, null], ['MXN', 1, 0, null], ['USD', 1, 0, current], ['ZELLE', 0, 1, older]]);
    expect(origins).toEqual({
      CAD: ['PROVIDER', 'UNKNOWN'], // the value was real; who withdrew it was not stored
      EUR: ['SIMULATION', null],
      MXN: ['UNKNOWN', null], // no identity: 0 may be the default of 0012
      USD: ['PROVIDER', null],
      ZELLE: ['SIMULATION', 'UNKNOWN'],
    });
    expect(state).toMatchObject({ current: { id: current }, answerOrigin: 'PROVIDER', absenceOrigin: 'UNKNOWN' });
    expect(() => sql.run('UPDATE provider_instruments SET unpublished_is_mock = 2')).toThrow(/CHECK/);
  });

  it('knows the last answer of a demonstration as simulated, and one without values as unknown', () => {
    expect(upgraded([['USD', 1, 1, current]]).state?.answerOrigin).toBe('SIMULATION');
    expect(upgraded([['USD', 1, 1, older]]).state?.answerOrigin).toBe('UNKNOWN');
  });
});

describe('0015 discarded entries, failures and waits, over a database that ran 0014 (the previous candidate)', () => {
  it('knows the origin of the last success only, and forgets an absence that may have been a discarded entry', () => {
    closeDatabase(); // one open database at a time
    const before = tempDir();
    for (const name of readdirSync(REAL_MIGRATIONS).filter((file) => file < '0015')) copyFileSync(join(REAL_MIGRATIONS, name), join(before, name));
    const db = openDatabase({ dataDir: tempDir() });
    runMigrations(db, { migrationsDir: before });
    const sql = migrationExecutor(db);
    const at = '2026-12-28T10:00:00.000Z';
    const [success, failure] = ['00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000002'];
    sql.run("INSERT INTO provider_health VALUES (?, 'eltoque-v2', ?, 'SUCCESS', NULL)", success, at);
    sql.run("INSERT INTO provider_health VALUES (?, 'eltoque-v2', ?, 'FAILURE', 'ProviderTimeout')", failure, at);
    sql.run("INSERT INTO provider_sync_state (provider, attempt_id, attempt_at, outcome, current_id, current_at, wait_from, wait_until, answer_is_mock, absence_is_mock) VALUES ('eltoque', ?, ?, 'SUCCESS', ?, ?, ?, ?, 0, 0)", success, at, success, at, at, at);
    expect(runMigrations(db, { migrationsDir: REAL_MIGRATIONS }).applied).toEqual([15, 16, 17, 18, 19, 20]);
    expect(createInstrumentRepository(db).syncState()).toMatchObject({ answerOrigin: 'PROVIDER', attemptOrigin: 'PROVIDER', absenceOrigin: 'UNKNOWN', waitOrigin: 'UNKNOWN', rejections: [] });
    expect(sql.all('SELECT is_mock FROM provider_health')).toEqual([{ is_mock: null }, { is_mock: null }]);
    expect(() => sql.run('UPDATE provider_health SET is_mock = 0')).toThrow(/append-only/);
    expect(() => sql.run("INSERT INTO provider_rejections VALUES ('eltoque', 'MLC', 2, ?)", at)).toThrow(/CHECK/);
  });
});

describe('0016 date of the purchase rates, over a database that ran 0015 (the accepted milestone 2)', () => {
  it('changes no recorded purchase, guesses no origin, and dates only a rate with a source of the site', () => {
    closeDatabase(); // one open database at a time
    const before = tempDir();
    for (const name of readdirSync(REAL_MIGRATIONS).filter((file) => file < '0016')) copyFileSync(join(REAL_MIGRATIONS, name), join(before, name));
    const db = openDatabase({ dataDir: tempDir() });
    runMigrations(db, { migrationsDir: before });
    const sql = migrationExecutor(db);
    const at = '2026-12-28T10:00:00.000Z';
    const id = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;
    sql.run('INSERT INTO users (id, created_at, last_seen_at, status) VALUES (?, ?, ?, ?)', id(1), at, at, 'ACTIVE');
    sql.run("INSERT INTO products VALUES (?, ?, 'Café', NULL, 1, 'MARKUP_ON_COST', '30', 'HALF_UP', '1', ?, ?, NULL)", id(2), id(1), at, at);
    const version = (n: number, previous: number | null, rate: string | null, source: string | null) =>
      sql.run("INSERT INTO product_acquisition_versions VALUES (?, ?, ?, ?, '10', 'USD', 'PER_UNIT', 1, '2026-12-28', ?, ?, 0, ?, ?)", id(n), id(2), n - 2, previous === null ? null : id(previous), rate, source, previous === null ? null : 'x', at);
    version(3, null, '500', 'user');
    version(4, 3, null, null);
    const old = () => sql.all('SELECT id, version, supersedes_id, rate_snapshot_cup_per_unit, rate_snapshot_source, rate_snapshot_is_mock, created_at FROM product_acquisition_versions ORDER BY version');
    const values = old();
    expect(runMigrations(db, { migrationsDir: REAL_MIGRATIONS }).applied[0]).toBe(16);
    expect(old()).toEqual(values);
    expect(sql.all('SELECT DISTINCT rate_snapshot_observed_at AS observed FROM product_acquisition_versions')).toEqual([{ observed: null }]);
    expect(sql.all('PRAGMA foreign_key_check')).toEqual([]);

    const insert = (source: string | null, observed: string | null) => () =>
      sql.run("INSERT INTO product_acquisition_versions VALUES (?, ?, 3, ?, '10', 'USD', 'PER_UNIT', 1, '2026-12-28', ?, ?, 0, 'x', ?, ?, 0)", id(5), id(2), id(4), source === null ? null : '500', source, at, observed);
    for (const [source, observed] of [['user', at], ['personal', at], [null, at], ['eltoque', '2026-12-28']] as const) expect(insert(source, observed), `${source}`).toThrow(/CHECK/);
    expect(insert('eltoque', at)).not.toThrow();
    expect(() => sql.run('UPDATE product_acquisition_versions SET rate_snapshot_observed_at = NULL')).toThrow(/append-only/);
  });
});

describe('0017 identity of a product in a copy, over a database that ran 0016', () => {
  it('changes no product, and allows one live product of each visitor for each one of a copy', () => {
    closeDatabase(); // one open database at a time
    const before = tempDir();
    for (const name of readdirSync(REAL_MIGRATIONS).filter((file) => file < '0017')) copyFileSync(join(REAL_MIGRATIONS, name), join(before, name));
    const db = openDatabase({ dataDir: tempDir() });
    runMigrations(db, { migrationsDir: before });
    const sql = migrationExecutor(db);
    const at = '2026-12-28T10:00:00.000Z';
    const id = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;
    for (const user of [1, 2]) sql.run('INSERT INTO users (id, created_at, last_seen_at, status) VALUES (?, ?, ?, ?)', id(user), at, at, 'ACTIVE');
    const product = (n: number, user: number, deleted: string | null) => sql.run("INSERT INTO products VALUES (?, ?, 'Café', NULL, 1, 'MARKUP_ON_COST', '30', 'HALF_UP', '1', ?, ?, ?)", id(n), id(user), at, at, deleted);
    product(3, 1, null);
    product(4, 1, at);
    const old = () => sql.all('SELECT id, user_id, name, notes, quantity_on_hand, margin_mode, margin_percent, rounding_mode, rounding_step, created_at, updated_at, deleted_at FROM products ORDER BY id');
    const values = old();
    expect(runMigrations(db, { migrationsDir: REAL_MIGRATIONS }).applied[0]).toBe(17);
    expect(old()).toEqual(values);
    expect(sql.all('SELECT DISTINCT portable_id AS portable FROM products')).toEqual([{ portable: null }]);
    expect(sql.all('PRAGMA foreign_key_check')).toEqual([]);

    const brought = (n: number, user: number, portable: string) => () => sql.run("INSERT INTO products VALUES (?, ?, 'Café', NULL, 1, 'MARKUP_ON_COST', '30', 'HALF_UP', '1', ?, ?, NULL, ?)", id(n), id(user), at, at, portable);
    expect(brought(5, 1, 'x')).toThrow(/CHECK/);
    expect(brought(5, 1, id(9))).not.toThrow();
    expect(brought(6, 1, id(9))).toThrow(/UNIQUE/);
    expect(brought(6, 2, id(9))).not.toThrow(); // another visitor with the same copy
    expect(() => sql.run('UPDATE products SET portable_id = NULL WHERE id = ?', id(5))).toThrow(/immutable/);
    sql.run('UPDATE products SET deleted_at = ? WHERE id = ?', at, id(5));
    expect(brought(7, 1, id(9))).not.toThrow(); // the first one was replaced
  });
});

describe('0018 more than one purchase of a product, over a database that ran 0017', () => {
  it('changes no version, takes every one for what it was, and marks another purchase only as such', () => {
    closeDatabase(); // one open database at a time
    const before = tempDir();
    for (const name of readdirSync(REAL_MIGRATIONS).filter((file) => file < '0018')) copyFileSync(join(REAL_MIGRATIONS, name), join(before, name));
    const db = openDatabase({ dataDir: tempDir() });
    runMigrations(db, { migrationsDir: before });
    const sql = migrationExecutor(db);
    const at = '2026-12-28T10:00:00.000Z';
    const id = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;
    sql.run('INSERT INTO users (id, created_at, last_seen_at, status) VALUES (?, ?, ?, ?)', id(1), at, at, 'ACTIVE');
    sql.run("INSERT INTO products VALUES (?, ?, 'Café', NULL, 7, 'MARGIN_ON_PRICE', '30', 'HALF_UP', '1', ?, ?, NULL, NULL)", id(2), id(1), at, at);
    const version = (n: number, reason: string | null) =>
      sql.run("INSERT INTO product_acquisition_versions VALUES (?, ?, ?, ?, '10', 'USD', 'PER_UNIT', 1, '2026-12-28', '500', 'eltoque', 0, ?, ?, ?)", id(n), id(2), n - 2, n === 3 ? null : id(n - 1), reason, at, at);
    version(3, null);
    version(4, 'NEW_PURCHASE'); // whatever a visitor wrote as a reason, it was a correction
    const all = () => ['products', 'product_acquisition_versions'].map((table) => sql.all(`SELECT * FROM ${table} ORDER BY id`).map((row) => Object.fromEntries(Object.entries(row).filter(([column]) => column !== 'is_new_purchase'))));
    const values = all();
    expect(runMigrations(db, { migrationsDir: REAL_MIGRATIONS }).applied[0]).toBe(18);
    expect(all()).toEqual(values);
    expect(sql.all('SELECT DISTINCT is_new_purchase AS n FROM product_acquisition_versions')).toEqual([{ n: 0 }]);
    expect(sql.all('PRAGMA foreign_key_check')).toEqual([]);

    const insert = (reason: string | null, mark: number) => () =>
      sql.run("INSERT INTO product_acquisition_versions VALUES (?, ?, 3, ?, '10', 'USD', 'PER_UNIT', 1, '2026-12-28', NULL, NULL, 0, ?, ?, NULL, ?)", id(5), id(2), id(4), reason, at, mark);
    for (const [reason, mark] of [['otra cosa', 1], [null, 1], ['NEW_PURCHASE', 2], [null, 0]] as const) expect(insert(reason, mark), `${reason} ${mark}`).toThrow(/CHECK/);
    expect(insert('NEW_PURCHASE', 1)).not.toThrow();
    expect(() => sql.run('UPDATE product_acquisition_versions SET is_new_purchase = 0')).toThrow(/append-only/);
  });
});

describe('0019 parts of a large copy, over a database that ran 0018', () => {
  it('touches no table that exists, and takes only whole rows that never change', () => {
    closeDatabase(); // one open database at a time
    const before = tempDir();
    for (const name of readdirSync(REAL_MIGRATIONS).filter((file) => file < '0019')) copyFileSync(join(REAL_MIGRATIONS, name), join(before, name));
    const db = openDatabase({ dataDir: tempDir() });
    runMigrations(db, { migrationsDir: before });
    const sql = migrationExecutor(db);
    const at = '2026-12-28T10:00:00.000Z';
    const id = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;
    sql.run('INSERT INTO users (id, created_at, last_seen_at, status) VALUES (?, ?, ?, ?)', id(1), at, at, 'ACTIVE');
    sql.run("INSERT INTO products VALUES (?, ?, 'Café', NULL, 7, 'MARGIN_ON_PRICE', '30', 'HALF_UP', '1', ?, ?, NULL, NULL)", id(2), id(1), at, at);
    const schema = () => sql.all("SELECT name, sql FROM sqlite_schema WHERE tbl_name <> 'import_parts' ORDER BY name");
    const values = [schema(), sql.all('SELECT * FROM products')];
    copyFileSync(join(REAL_MIGRATIONS, '0019_import_parts.sql'), join(before, '0019_import_parts.sql'));
    expect(runMigrations(db, { migrationsDir: before }).applied).toEqual([19]);
    expect([schema(), sql.all('SELECT * FROM products')]).toEqual(values);
    const insert = (user: string, position: number, content: string) => () => sql.run('INSERT INTO import_parts VALUES (?, ?, ?, ?, ?)', user, position, id(3), content, at);
    expect(insert(id(1), 0, '{')).toThrow(/CHECK/);
    expect(insert(id(1), -1, '{}')).toThrow(/CHECK/);
    expect(insert(id(9), 0, '{}')).toThrow(/FOREIGN KEY/);
    expect(insert(id(1), 0, '{}')).not.toThrow();
    expect(insert(id(1), 0, '{}')).toThrow(/UNIQUE/);
    expect(() => sql.run("UPDATE import_parts SET content = '[]'")).toThrow(/immutable/);
    expect(() => sql.run('DELETE FROM import_parts')).not.toThrow();
  });
});

describe('0020 a large copy is one transfer, over a database that ran 0019', () => {
  it('forgets the copies that were half way, touches nothing else, and deletes a transfer with all its parts', () => {
    closeDatabase(); // one open database at a time
    const before = tempDir();
    for (const name of readdirSync(REAL_MIGRATIONS).filter((file) => file < '0020')) copyFileSync(join(REAL_MIGRATIONS, name), join(before, name));
    const db = openDatabase({ dataDir: tempDir() });
    runMigrations(db, { migrationsDir: before });
    const sql = migrationExecutor(db);
    const at = '2026-12-28T10:00:00.000Z';
    const id = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;
    for (const user of [1, 2]) sql.run('INSERT INTO users (id, created_at, last_seen_at, status) VALUES (?, ?, ?, ?)', id(user), at, at, 'ACTIVE');
    sql.run("INSERT INTO products VALUES (?, ?, 'Café', NULL, 7, 'MARGIN_ON_PRICE', '30', 'HALF_UP', '1', ?, ?, NULL, NULL)", id(3), id(1), at, at);
    sql.run("INSERT INTO import_parts VALUES (?, 0, ?, '{}', ?)", id(1), id(4), at);
    const schema = () => sql.all("SELECT name, sql FROM sqlite_schema WHERE tbl_name NOT LIKE 'import_%' ORDER BY name");
    const values = [schema(), sql.all('SELECT * FROM products')];
    expect(runMigrations(db, { migrationsDir: REAL_MIGRATIONS }).applied).toEqual([20]);
    expect([schema(), sql.all('SELECT * FROM products')]).toEqual(values);
    expect(sql.all('SELECT * FROM import_parts')).toEqual([]);

    const digest = 'a'.repeat(64);
    const transfer = (n: number, user: number, parts = 2, sha256 = digest) => () => sql.run('INSERT INTO import_transfers VALUES (?, ?, ?, 1, 10, ?, ?, NULL)', id(n), id(user), parts, sha256, at);
    const part = (n: number, position: number) => () => sql.run("INSERT INTO import_parts VALUES (?, ?, 5, ?, '{}')", id(n), position, digest);
    expect(transfer(5, 1, 0)).toThrow(/CHECK/);
    expect(transfer(5, 1, 2, 'x')).toThrow(/CHECK/);
    expect(part(5, 0)).toThrow(/FOREIGN KEY/); // no part without its transfer
    transfer(5, 1)();
    transfer(6, 2)();
    expect(transfer(7, 1)).toThrow(/UNIQUE/); // one for each visitor
    for (const [n, position] of [[5, 0], [5, 1], [6, 0]] as const) part(n, position)();
    expect(part(5, 1)).toThrow(/UNIQUE/);
    expect(() => sql.run('UPDATE import_parts SET position = 7')).toThrow(/immutable/);
    expect(() => sql.run('UPDATE import_transfers SET created_at = ?', '2026-12-29T10:00:00.000Z')).toThrow(/once/);
    sql.run('UPDATE import_transfers SET imported_at = ? WHERE id = ?', at, id(5));
    expect(() => sql.run('UPDATE import_transfers SET imported_at = ? WHERE id = ?', '2026-12-29T10:00:00.000Z', id(5))).toThrow(/once/);
    sql.run('DELETE FROM import_transfers WHERE id = ?', id(5));
    expect(sql.all('SELECT transfer_id, position FROM import_parts')).toEqual([{ transfer_id: id(6), position: 0 }]);
  });
});
