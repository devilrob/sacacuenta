/** Author: Roberto Martin — www.getconnection.us */
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  BUSY_TIMEOUT_MS,
  DATABASE_FILE_NAME,
  DatabaseError,
  closeDatabase,
  isDatabaseReachable,
  openDatabase,
} from '../../src/server/db';

/**
 * The single SQLite connection manager. Contract-bearing tests name the ARC-* IDs they verify:
 * ARC-DB-1 (one file `${DATA_DIR}/sacacuenta.sqlite`, WAL, foreign keys ON, busy_timeout set),
 * ARC-DB-4 / ARC-STACK-2 (SQL only in `src/server/db`, SQLite only, no ORM), ARC-CFG-1 (no env read).
 * Everything runs against a temporary directory; nothing touches the repository or a real `DATA_DIR`.
 */

const root = fileURLToPath(new URL('../..', import.meta.url));
const temps: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'sacacuenta-db-'));
  temps.push(dir);
  return dir;
}

/** Reads one PRAGMA through a brand-new raw connection, independent of the connection manager. */
function rawPragma(file: string, name: string): unknown {
  const raw = new DatabaseSync(file);
  try {
    return Object.values(raw.prepare(`PRAGMA ${name}`).get() ?? {})[0];
  } finally {
    raw.close();
  }
}

afterEach(() => {
  closeDatabase();
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('openDatabase: file location (ARC-DB-1)', () => {
  it('creates exactly ${dataDir}/sacacuenta.sqlite and no other database file', () => {
    const dir = tempDir();
    expect(readdirSync(dir)).toEqual([]);
    const db = openDatabase({ dataDir: dir });
    expect(DATABASE_FILE_NAME).toBe('sacacuenta.sqlite');
    expect(db.path).toBe(join(dir, 'sacacuenta.sqlite'));
    expect(statSync(join(dir, 'sacacuenta.sqlite')).isFile()).toBe(true);
    // WAL side files are allowed; any other name would be a second database.
    for (const name of readdirSync(dir)) expect(name).toMatch(/^sacacuenta\.sqlite(-wal|-shm)?$/);
    expect(db.isOpen).toBe(true);
  });

  it('resolves a relative dataDir against the working directory to the same single file', () => {
    const dir = tempDir();
    const previous = process.cwd();
    process.chdir(dir);
    try {
      mkdirSync('data');
      const db = openDatabase({ dataDir: './data' });
      expect(db.path).toBe(join(process.cwd(), 'data', 'sacacuenta.sqlite'));
      expect(readdirSync(join(dir, 'data'))).toContain('sacacuenta.sqlite');
    } finally {
      closeDatabase();
      process.chdir(previous);
    }
  });
});

describe('openDatabase: configuration read back from SQLite (ARC-DB-1)', () => {
  it('journal_mode is WAL, both on the managed connection and in the file itself', () => {
    const dir = tempDir();
    const db = openDatabase({ dataDir: dir });
    expect(db.settings().journalMode).toBe('wal');
    // journal_mode is persistent: a fresh raw connection sees WAL without configuring anything.
    expect(rawPragma(db.path, 'journal_mode')).toBe('wal');
  });

  it('foreign_keys is ON', () => {
    const db = openDatabase({ dataDir: tempDir() });
    expect(db.settings().foreignKeys).toBe(true);
  });

  it('busy_timeout is exactly 5000 ms', () => {
    const db = openDatabase({ dataDir: tempDir() });
    expect(BUSY_TIMEOUT_MS).toBe(5000);
    expect(db.settings().busyTimeoutMs).toBe(5000);
  });

  it('synchronous is FULL', () => {
    const db = openDatabase({ dataDir: tempDir() });
    expect(db.settings().synchronous).toBe('FULL');
  });

  it('the assertions can tell configured from unconfigured: a raw connection to the same file reports SQLite defaults', () => {
    const db = openDatabase({ dataDir: tempDir() });
    expect(rawPragma(db.path, 'busy_timeout')).toBe(0);
    expect(db.settings().busyTimeoutMs).toBe(5000);
  });

  it('ping() runs SELECT 1 on the open connection', () => {
    const db = openDatabase({ dataDir: tempDir() });
    expect(db.ping()).toBe(true);
  });
});

describe('close and second open', () => {
  it('close() releases the connection cleanly: WAL side files are gone, ping is false, settings() throws CLOSED', () => {
    const dir = tempDir();
    const db = openDatabase({ dataDir: dir });
    db.close();
    expect(db.isOpen).toBe(false);
    expect(db.ping()).toBe(false);
    expect(() => db.settings()).toThrowError(expect.objectContaining({ name: 'DatabaseError', code: 'CLOSED' }));
    expect(readdirSync(dir)).toEqual(['sacacuenta.sqlite']);
  });

  it('close() is idempotent, and closeDatabase() with nothing open is a no-op', () => {
    const db = openDatabase({ dataDir: tempDir() });
    db.close();
    expect(() => db.close()).not.toThrow();
    expect(() => closeDatabase()).not.toThrow();
  });

  it('a second open of the same dataDir while open reuses the same connection and creates nothing new', () => {
    const dir = tempDir();
    const first = openDatabase({ dataDir: dir });
    const filesAfterFirst = readdirSync(dir).sort();
    const second = openDatabase({ dataDir: dir });
    expect(second).toBe(first);
    expect(readdirSync(dir).sort()).toEqual(filesAfterFirst);
    // Closing through either reference closes the one shared connection.
    second.close();
    expect(first.isOpen).toBe(false);
  });

  it('opening again after close makes a fresh, fully configured connection on the same file', () => {
    const dir = tempDir();
    const first = openDatabase({ dataDir: dir });
    first.close();
    const second = openDatabase({ dataDir: dir });
    expect(second).not.toBe(first);
    expect(second.isOpen).toBe(true);
    expect(second.path).toBe(first.path);
    expect(second.settings()).toEqual({ journalMode: 'wal', foreignKeys: true, busyTimeoutMs: 5000, synchronous: 'FULL' });
    expect(readdirSync(dir).filter((name) => !/^sacacuenta\.sqlite(-wal|-shm)?$/.test(name))).toEqual([]);
  });

  it('opening a different dataDir while one is open is refused, and the second directory stays empty', () => {
    const one = tempDir();
    const two = tempDir();
    const db = openDatabase({ dataDir: one });
    expect(() => openDatabase({ dataDir: two })).toThrowError(expect.objectContaining({ code: 'DIFFERENT_DATABASE_OPEN' }));
    expect(readdirSync(two)).toEqual([]);
    expect(db.isOpen).toBe(true);
    db.close();
    expect(openDatabase({ dataDir: two }).path).toBe(join(two, 'sacacuenta.sqlite'));
  });

  it('a connection closed behind the registry is replaced on the next open instead of being returned', () => {
    const dir = tempDir();
    const first = openDatabase({ dataDir: dir });
    first.close();
    expect(openDatabase({ dataDir: dir }).isOpen).toBe(true);
  });
});

describe('one process-wide connection across separate module copies (Next bundles the startup hook and each route apart)', () => {
  it('a second copy of the module reuses the first copy\'s open connection, including its migration capability', async () => {
    const dir = tempDir();
    const first = openDatabase({ dataDir: dir });
    vi.resetModules();
    const other = await import('../../src/server/db/connection');
    expect(other.openDatabase).not.toBe(openDatabase); // really a different copy of the module
    const shared = other.openDatabase({ dataDir: dir });
    expect(shared).toBe(first);
    expect(shared.ping()).toBe(true);
    // `instanceof` would fail here; the capability must still resolve, or `/ready` could never see the migrations.
    expect(other.migrationExecutor(shared).all('SELECT 1 AS ok')).toEqual([{ ok: 1 }]);
    expect(() => other.migrationExecutor({} as never)).toThrow(TypeError);
  });
});

describe('failures are surfaced, never hidden, and leave no half-open connection', () => {
  it.each([
    ['empty', ''],
    ['NUL byte', 'a\0b'],
    ['not a string', undefined as unknown as string],
  ])('dataDir %s -> DATA_DIR_UNUSABLE', (_label, value) => {
    expect(() => openDatabase({ dataDir: value })).toThrowError(expect.objectContaining({ code: 'DATA_DIR_UNUSABLE' }));
  });

  it('a missing dataDir -> DATA_DIR_UNUSABLE, and the directory is NOT created', () => {
    const missing = join(tempDir(), 'absent');
    expect(() => openDatabase({ dataDir: missing })).toThrowError(expect.objectContaining({ code: 'DATA_DIR_UNUSABLE' }));
    expect(() => statSync(missing)).toThrow();
  });

  it('a dataDir that is a regular file -> DATA_DIR_UNUSABLE, and the file is untouched', () => {
    const file = join(tempDir(), 'a-file');
    writeFileSync(file, 'x');
    expect(() => openDatabase({ dataDir: file })).toThrowError(expect.objectContaining({ code: 'DATA_DIR_UNUSABLE' }));
    expect(readFileSync(file, 'utf8')).toBe('x');
  });

  it('a directory sitting at the database path -> OPEN_FAILED with the driver error as cause, nothing registered', () => {
    const dir = tempDir();
    mkdirSync(join(dir, 'sacacuenta.sqlite'));
    let caught: unknown;
    try {
      openDatabase({ dataDir: dir });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(DatabaseError);
    expect(caught).toMatchObject({ code: 'OPEN_FAILED' });
    expect((caught as DatabaseError).cause).toBeInstanceOf(Error);
    // No half-open connection is registered: a different directory opens normally afterwards.
    expect(openDatabase({ dataDir: tempDir() }).isOpen).toBe(true);
  });

  it('a file that is not a SQLite database -> CONFIGURATION_FAILED, the file is left byte-for-byte unchanged', () => {
    const dir = tempDir();
    const file = join(dir, 'sacacuenta.sqlite');
    const junk = 'this is not a sqlite database, it is just a long enough line of text to be read as a header\n'.repeat(4);
    writeFileSync(file, junk);
    expect(() => openDatabase({ dataDir: dir })).toThrowError(expect.objectContaining({ code: 'CONFIGURATION_FAILED' }));
    expect(readFileSync(file, 'utf8')).toBe(junk);
    expect(readdirSync(dir)).toEqual(['sacacuenta.sqlite']);
    expect(openDatabase({ dataDir: tempDir() }).isOpen).toBe(true);
  });
});

describe('isDatabaseReachable (readiness helper, ARC-OBS-3)', () => {
  it('is true for a usable dataDir and shares the one managed connection', () => {
    const dir = tempDir();
    expect(isDatabaseReachable(dir)).toBe(true);
    expect(openDatabase({ dataDir: dir }).ping()).toBe(true);
    expect(isDatabaseReachable(dir)).toBe(true);
  });

  it('is false, without throwing, for a missing dir, a directory at the DB path, a corrupt file, and after a different DB is open', () => {
    const missing = join(tempDir(), 'absent');
    const blocked = tempDir();
    mkdirSync(join(blocked, 'sacacuenta.sqlite'));
    const corrupt = tempDir();
    writeFileSync(join(corrupt, 'sacacuenta.sqlite'), 'not a database '.repeat(20));
    expect(isDatabaseReachable(missing)).toBe(false);
    expect(isDatabaseReachable(blocked)).toBe(false);
    expect(isDatabaseReachable(corrupt)).toBe(false);
    openDatabase({ dataDir: tempDir() });
    expect(isDatabaseReachable(blocked)).toBe(false);
  });
});

describe('boundaries (ARC-DB-4, ARC-STACK-2, ARC-CFG-1)', () => {
  /** Code without comments, so the guards inspect what runs and not the prose that documents it. */
  const code = (text: string): string => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

  /** Statement shapes, not bare keywords: `export const DELETE = …` in a route file is not SQL. */
  const DDL_DML = /\b(INSERT\s+INTO|UPDATE\s+\w+\s+SET|DELETE\s+FROM|CREATE\s+(TABLE|INDEX|VIEW|TRIGGER)|ALTER\s+TABLE|DROP\s+(TABLE|INDEX|VIEW|TRIGGER))\b/i;
  const ANY_SQL = new RegExp(`${DDL_DML.source}|\\bSELECT\\s+[\\w*,\\s]+\\s+FROM\\b|\\bPRAGMA\\s+\\w+`, 'i');

  function walk(dir: string): string[] {
    return readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
      entry.isDirectory() ? walk(join(dir, entry.name)) : [join(dir, entry.name)],
    );
  }

  it('the driver and all SQL live only in src/server/db', () => {
    const outside = walk(join(root, 'src')).filter((file) => !file.includes(`${join('src', 'server', 'db')}`));
    for (const file of outside) {
      const text = code(readFileSync(file, 'utf8'));
      expect(text, file).not.toMatch(/node:sqlite|sqlite3|better-sqlite|libsql|sql\.js/i);
      expect(text, file).not.toMatch(ANY_SQL);
    }
  });

  it('the DB layer never reads the environment; only migrate.ts holds DDL/DML, identity-repository.ts and rate-repository.ts hold DML only, connection.ts and index.ts hold none', () => {
    const DDL = /\b(CREATE\s+(TABLE|INDEX|VIEW|TRIGGER)|ALTER\s+TABLE|DROP\s+(TABLE|INDEX|VIEW|TRIGGER))\b/i;
    // Exact allowlist (not a wildcard): each accepted repository file is named explicitly, so a future repository
    // file must extend this list deliberately instead of inheriting DML permission by naming convention.
    const DML_ONLY_FILES = ['identity-repository.ts', 'import-transfer-repository.ts', 'rate-repository.ts', 'manual-rate-repository.ts', 'inventory-repository.ts', 'ad-repository.ts', 'admin-session-repository.ts', 'admin-audit-repository.ts', 'provider-health-repository.ts', 'metrics-repository.ts', 'instrument-repository.ts', 'transfer-repository.ts'];
    for (const file of walk(join(root, 'src/server/db'))) {
      const text = code(readFileSync(file, 'utf8'));
      expect(text, file).not.toMatch(/process\.env|NODE_ENV/);
      if (DML_ONLY_FILES.some((name) => file.endsWith(name))) expect(text, file).not.toMatch(DDL);
      else if (!file.endsWith('migrate.ts')) expect(text, file).not.toMatch(DDL_DML);
    }
    expect(readdirSync(join(root, 'src/server/db')).sort()).toEqual(['ad-repository.ts', 'admin-audit-repository.ts', 'admin-session-repository.ts', 'connection.ts', 'identity-repository.ts', 'import-transfer-repository.ts', 'index.ts', 'instrument-repository.ts', 'inventory-repository.ts', 'manual-rate-repository.ts', 'metrics-repository.ts', 'migrate.ts', 'origin.ts', 'provider-health-repository.ts', 'rate-repository.ts', 'transfer-repository.ts']);
  });

  it('node:sqlite is imported only by connection.ts and no raw driver object or generic executor leaves src/server/db', () => {
    for (const file of walk(join(root, 'src'))) {
      const text = code(readFileSync(file, 'utf8'));
      const inConnection = file.endsWith(join('src', 'server', 'db', 'connection.ts'));
      if (!inConnection) expect(text, file).not.toMatch(/node:sqlite|DatabaseSync|StatementSync/);
      const insideDb = file.includes(join('src', 'server', 'db'));
      if (!insideDb) expect(text, file).not.toMatch(/db\/connection|migrationExecutor|MigrationExecutor/);
    }
    // The public barrel never exports the internal executor, the driver, or the runner's SQL-bearing helpers.
    expect(code(readFileSync(join(root, 'src/server/db/index.ts'), 'utf8'))).not.toMatch(/migrationExecutor|MigrationExecutor|SqlRow|SqlValue|DatabaseSync|migrate/);
  });

  it('no SQLite package, ORM or other datastore was added to package.json (the driver is the Node builtin)', () => {
    const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as Record<string, Record<string, string>>;
    const names = [...Object.keys(manifest['dependencies'] ?? {}), ...Object.keys(manifest['devDependencies'] ?? {})];
    expect(names.filter((name) => /sqlite|libsql|prisma|drizzle|typeorm|sequelize|knex|kysely|mikro|^pg$|redis/i.test(name))).toEqual([]);
  });
});
