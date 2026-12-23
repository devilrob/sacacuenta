/** Author: Roberto Martin — www.getconnection.us */
import { statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

/**
 * The single SQLite connection manager (ARC-DB-1, ARC-DB-4). The driver is Node's built-in
 * `node:sqlite` (design decision): it is imported here and nowhere else, and all SQL in the application lives
 * under `src/server/db`. Nothing in this file creates tables or runs migrations (`migrate.ts` does);
 * its only SQL surface is the internal `MigrationExecutor` below, which is not part of the public barrel.
 *
 * Contract:
 * - `openDatabase({ dataDir })` opens `${dataDir}/sacacuenta.sqlite` (creating the FILE when absent) and
 *   applies the connection configuration below. `dataDir` must already be an existing directory: like
 *   the readiness probe, the manager never creates `DATA_DIR` (a missing directory is a deployment error).
 * - There is at most one open connection per process. Opening the same database again returns the very
 *   same open connection; opening a different `dataDir` while one is open is an error, so no second
 *   database path can appear by accident. After `close()` the next open makes a fresh connection.
 * - Every failure is a `DatabaseError`; nothing is swallowed and a half-configured connection is never
 *   left open or registered.
 * - `dataDir` is a parameter: this module never reads the environment (ARC-CFG-1).
 */

export const DATABASE_FILE_NAME = 'sacacuenta.sqlite';

/** Milliseconds SQLite waits on a locked database before failing with SQLITE_BUSY. */
export const BUSY_TIMEOUT_MS = 5000;

export type SynchronousMode = 'OFF' | 'NORMAL' | 'FULL' | 'EXTRA';

/** The values a healthy connection reports, as read back from SQLite itself. */
export interface DatabaseSettings {
  readonly journalMode: string;
  readonly foreignKeys: boolean;
  readonly busyTimeoutMs: number;
  readonly synchronous: SynchronousMode;
}

/** The values every connection is configured with (ARC-DB-1; `synchronous` is chosen in design decision). */
export const EXPECTED_SETTINGS: DatabaseSettings = Object.freeze({
  journalMode: 'wal',
  foreignKeys: true,
  busyTimeoutMs: BUSY_TIMEOUT_MS,
  synchronous: 'FULL',
});

export type DatabaseErrorCode = 'DATA_DIR_UNUSABLE' | 'OPEN_FAILED' | 'CONFIGURATION_FAILED' | 'DIFFERENT_DATABASE_OPEN' | 'CLOSED';

export class DatabaseError extends Error {
  readonly code: DatabaseErrorCode;

  constructor(code: DatabaseErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'DatabaseError';
    this.code = code;
  }
}

export interface Database {
  /** Absolute path of the database file: `${dataDir}/sacacuenta.sqlite`. */
  readonly path: string;
  readonly isOpen: boolean;
  /** Reads the four connection settings back from SQLite (not from cached constants). */
  settings(): DatabaseSettings;
  /** `SELECT 1` on this connection; false (never throws) when it cannot answer. */
  ping(): boolean;
  /** Closes the connection. Idempotent; the next `openDatabase` opens a fresh one. */
  close(): void;
}

/** The only values a migration statement binds or reads back: SQLite TEXT, INTEGER and NULL. */
export type SqlValue = string | number | null;
export type SqlRow = Readonly<Record<string, SqlValue>>;

/**
 * INTERNAL to `src/server/db`: the narrow SQL capability the migration runner needs
 * on the ONE managed connection. It is obtained only through `migrationExecutor(db)` and is deliberately not
 * re-exported by `index.ts`; nothing here exposes the driver object, and no code outside `src/server/db` may
 * import it (a test scans for that). All statements run on the managed connection, so the settings
 * (WAL, foreign keys, busy timeout, synchronous) apply to them.
 */
export interface MigrationExecutor {
  /** Runs one or more statements (a migration file, DDL). */
  exec(sql: string): void;
  /** Runs one statement with bound parameters and returns its rows. */
  all(sql: string, ...params: SqlValue[]): SqlRow[];
  /** Runs one statement with bound parameters, ignoring rows. */
  run(sql: string, ...params: SqlValue[]): void;
  /**
   * Runs `work` inside `BEGIN IMMEDIATE … COMMIT`: the write lock is taken up front (a second process waits up to
   * `busy_timeout`), so two runners are serialised by SQLite itself. Any throw rolls everything back and rethrows;
   * work that ends the transaction itself (COMMIT/ROLLBACK in SQL) is rejected.
   */
  transaction<T>(work: () => T): T;
}

const SYNCHRONOUS_BY_VALUE: readonly SynchronousMode[] = ['OFF', 'NORMAL', 'FULL', 'EXTRA'];

/** The registry lives on `globalThis` so every Next route bundle in the process shares one connection. */
const REGISTRY_KEY = Symbol.for('sacacuenta.server.db.connection');
interface Registry {
  current: ManagedDatabase | null;
}

function registry(): Registry {
  const holder = globalThis as unknown as Record<symbol, Registry | undefined>;
  return (holder[REGISTRY_KEY] ??= { current: null });
}

function readSettings(handle: DatabaseSync): DatabaseSettings {
  const pragma = (name: string): unknown => Object.values(handle.prepare(`PRAGMA ${name}`).get() ?? {})[0];
  return {
    journalMode: String(pragma('journal_mode')),
    foreignKeys: pragma('foreign_keys') === 1,
    busyTimeoutMs: Number(pragma('busy_timeout')),
    synchronous: SYNCHRONOUS_BY_VALUE[Number(pragma('synchronous'))] ?? 'OFF',
  };
}

function sameSettings(actual: DatabaseSettings): boolean {
  return (Object.keys(EXPECTED_SETTINGS) as (keyof DatabaseSettings)[]).every((key) => actual[key] === EXPECTED_SETTINGS[key]);
}

function configure(handle: DatabaseSync): void {
  handle.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
  handle.exec('PRAGMA journal_mode = WAL');
  handle.exec('PRAGMA foreign_keys = ON');
  handle.exec('PRAGMA synchronous = FULL');
  // WAL is not available on every filesystem (SQLite silently keeps another mode there): verify, never assume.
  const actual = readSettings(handle);
  if (!sameSettings(actual)) {
    throw new Error(`SQLite did not apply the required settings (got ${JSON.stringify(actual)})`);
  }
}

const SLEEP = new Int32Array(new SharedArrayBuffer(4));

/** SQLITE_BUSY (5) as reported by node:sqlite, or its message when the code is not attached. */
function isBusy(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const { errcode, message } = error as { errcode?: unknown; message?: unknown };
  return errcode === 5 || (typeof message === 'string' && message.includes('database is locked'));
}

/**
 * SQLite does not apply the busy handler to the switch to WAL on a brand-new file: two processes opening the same
 * fresh database at once (two migration runners) could make one fail with "database is locked" although it
 * would succeed a moment later. Retry ONLY that transient condition, within the same `busy_timeout` budget; every
 * other failure, and a lock that outlasts the budget, is reported unchanged.
 */
function configureWithRetry(handle: DatabaseSync): void {
  const deadline = Date.now() + BUSY_TIMEOUT_MS;
  for (;;) {
    try {
      configure(handle);
      return;
    } catch (error) {
      if (!isBusy(error) || Date.now() >= deadline) throw error;
      Atomics.wait(SLEEP, 0, 0, 20);
    }
  }
}

class ManagedDatabase implements Database {
  readonly path: string;
  private handle: DatabaseSync | null;

  constructor(path: string, handle: DatabaseSync) {
    this.path = path;
    this.handle = handle;
  }

  get isOpen(): boolean {
    return this.handle !== null;
  }

  private requireOpen(): DatabaseSync {
    if (this.handle === null) throw new DatabaseError('CLOSED', 'The database connection is closed');
    return this.handle;
  }

  settings(): DatabaseSettings {
    return readSettings(this.requireOpen());
  }

  ping(): boolean {
    if (this.handle === null) return false;
    try {
      return this.handle.prepare('SELECT 1 AS ok').get()?.['ok'] === 1;
    } catch {
      return false;
    }
  }

  executor(): MigrationExecutor {
    const requireHandle = (): DatabaseSync => this.requireOpen();
    return {
      exec: (sql) => requireHandle().exec(sql),
      all: (sql, ...params) => requireHandle().prepare(sql).all(...params) as SqlRow[],
      run: (sql, ...params) => {
        requireHandle().prepare(sql).run(...params);
      },
      transaction: <T>(work: () => T): T => {
        const handle = requireHandle();
        handle.exec('BEGIN IMMEDIATE');
        try {
          const result = work();
          if (!handle.isTransaction) throw new Error('A migration ended the transaction it runs in');
          handle.exec('COMMIT');
          return result;
        } catch (error) {
          if (handle.isTransaction) {
            try {
              handle.exec('ROLLBACK');
            } catch {
              // The original failure is the error worth reporting.
            }
          }
          throw error;
        }
      },
    };
  }

  close(): void {
    const handle = this.handle;
    if (handle === null) return;
    this.handle = null;
    const slot = registry();
    if (slot.current === this) slot.current = null;
    handle.close();
  }
}

function resolveDatabasePath(dataDir: unknown): string {
  if (typeof dataDir !== 'string' || dataDir === '' || dataDir.includes('\0')) {
    throw new DatabaseError('DATA_DIR_UNUSABLE', 'dataDir must be a non-empty path without NUL bytes');
  }
  const dir = resolve(dataDir);
  let isDirectory = false;
  try {
    isDirectory = statSync(dir).isDirectory();
  } catch (cause) {
    throw new DatabaseError('DATA_DIR_UNUSABLE', 'dataDir does not exist or cannot be inspected', { cause });
  }
  if (!isDirectory) throw new DatabaseError('DATA_DIR_UNUSABLE', 'dataDir is not a directory');
  return join(dir, DATABASE_FILE_NAME);
}

export function openDatabase({ dataDir }: { readonly dataDir: string }): Database {
  const path = resolveDatabasePath(dataDir);
  const slot = registry();

  if (slot.current !== null && !slot.current.isOpen) slot.current = null;
  if (slot.current !== null) {
    if (slot.current.path === path) return slot.current;
    throw new DatabaseError('DIFFERENT_DATABASE_OPEN', 'A different database is already open in this process; close it first');
  }

  let handle: DatabaseSync;
  try {
    // `timeout` arms the busy handler before the first statement, so even the switch to WAL waits on a lock.
    handle = new DatabaseSync(path, { timeout: BUSY_TIMEOUT_MS, enableForeignKeyConstraints: true });
  } catch (cause) {
    throw new DatabaseError('OPEN_FAILED', 'SQLite could not open the database file', { cause });
  }
  try {
    configureWithRetry(handle);
  } catch (cause) {
    try {
      handle.close();
    } catch {
      // The configuration failure is the error worth reporting.
    }
    throw new DatabaseError('CONFIGURATION_FAILED', 'SQLite could not be configured as required', { cause });
  }

  slot.current = new ManagedDatabase(path, handle);
  return slot.current;
}

/**
 * The migration capability of an open managed connection (see `MigrationExecutor`). Only connections made by
 * `openDatabase` qualify; the driver object itself never leaves this file.
 */
export function migrationExecutor(db: Database): MigrationExecutor {
  // Not `instanceof`: Next bundles the startup hook and each route separately, so the process-wide connection (shared
  // through `globalThis`) can have been created by another copy of this module, whose class is a different object.
  const make = (db as unknown as { executor?: unknown }).executor;
  if (typeof make !== 'function') throw new TypeError('migrationExecutor needs a connection from openDatabase');
  return (make as () => MigrationExecutor).call(db);
}

/** Closes whichever connection is open, if any (process shutdown and test cleanup). Idempotent. */
export function closeDatabase(): void {
  registry().current?.close();
}

/**
 * Readiness helper (ARC-OBS-3, "DB reachable"): true only when the database file can be opened with the
 * required configuration and answers `SELECT 1`. It never throws and never reports why, so callers cannot leak
 * paths or driver messages. Keeping the SQL here preserves ARC-DB-4 (no SQL outside `src/server/db`).
 */
export function isDatabaseReachable(dataDir: string): boolean {
  try {
    return openDatabase({ dataDir }).ping();
  } catch {
    return false;
  }
}
