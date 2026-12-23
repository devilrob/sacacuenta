/** Author: Roberto Martin — www.getconnection.us */
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseError, migrationExecutor, openDatabase, type Database, type DatabaseErrorCode, type MigrationExecutor } from './connection';

/**
 * Forward-only, checksummed SQLite migrations (ARC-DB-2, ARC-DB-3, ARC-DB-5). SQL lives only here,
 * in `connection.ts` and in `migrations/*.sql` (ARC-DB-4).
 *
 * Migration files: `migrations/NNNN_name.sql` (four digits, lowercase snake_case name). The set must be
 * contiguous from 0001: a missing number, a duplicate number or a `.sql` file with any other name refuses to
 * run. Ids and checksums (SHA-256 of the file bytes) are recorded in `schema_migrations(id, name, checksum,
 * applied_at)`; `name` is the part after `NNNN_` and `applied_at` is UTC ISO-8601 with milliseconds and `Z`.
 *
 * Every run re-checks the recorded state against the files and refuses (`MigrationError`, message names the
 * file) on: an edited applied migration (CHECKSUM_MISMATCH), a recorded migration that is not in the set
 * (UNKNOWN_APPLIED) or has a different name (NAME_MISMATCH), or a recorded set that skips a number (GAP). A migration
 * that contains its own transaction control (BEGIN/COMMIT/ROLLBACK/SAVEPOINT/RELEASE) is refused up front
 * (TRANSACTION_CONTROL): it would end the runner's transaction and leave half a migration behind. Trigger bodies
 * (`CREATE TRIGGER … BEGIN … END`) are not transaction control and are allowed.
 *
 * Each pending migration runs in ONE `BEGIN IMMEDIATE` transaction together with its `schema_migrations` row:
 * a failing statement rolls the whole migration back and nothing is recorded. The state is re-read inside that
 * transaction, so concurrent runners (other processes on the same file) are serialised by SQLite's write lock and
 * the loser sees the winner's row instead of applying the migration again.
 */

export const MIGRATIONS_DIRECTORY_NAME = 'migrations';

export type MigrationErrorCode =
  | 'DIRECTORY_UNREADABLE'
  | 'INVALID_FILE_NAME'
  | 'DUPLICATE_ID'
  | 'GAP'
  | 'UNKNOWN_APPLIED'
  | 'TRANSACTION_CONTROL'
  | 'NAME_MISMATCH'
  | 'CHECKSUM_MISMATCH'
  | 'MIGRATION_FAILED';

export class MigrationError extends Error {
  readonly code: MigrationErrorCode;
  /** The migration file the problem is about, when there is one (never sent to HTTP clients). */
  readonly file: string | undefined;

  constructor(code: MigrationErrorCode, message: string, options?: { file?: string; cause?: unknown }) {
    super(message, options?.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'MigrationError';
    this.code = code;
    this.file = options?.file;
  }
}

export interface Migration {
  readonly id: number;
  readonly name: string;
  readonly fileName: string;
  readonly sql: string;
  readonly checksum: string;
}

export interface MigrationOptions {
  /** Directory holding `NNNN_name.sql`; defaults to `<working directory>/migrations`. */
  readonly migrationsDir?: string;
  /** Clock for `applied_at`; defaults to the system clock. */
  readonly now?: () => Date;
}

export interface MigrationResult {
  /** Ids applied by THIS run, in order (empty when the database was already current). */
  readonly applied: readonly number[];
}

/**
 * `process.cwd()` is the application root in development, tests, `next start` and the standalone image
 * (the standalone `server.js` changes into its own directory, `/app`, where the Dockerfile copies `migrations/`).
 * No environment variable is involved (ARC-CFG-4 keeps the registry the only variable list).
 */
export function defaultMigrationsDirectory(): string {
  return join(process.cwd(), MIGRATIONS_DIRECTORY_NAME);
}

/** Removes comments and the contents of string/identifier literals, so keyword scans cannot be fooled by them. */
function stripCommentsAndLiterals(sql: string): string {
  let out = '';
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i] as string;
    const next = sql[i + 1];
    if (ch === '-' && next === '-') {
      while (i < sql.length && sql[i] !== '\n') i += 1;
    } else if (ch === '/' && next === '*') {
      const end = sql.indexOf('*/', i + 2);
      i = end === -1 ? sql.length : end + 2;
      out += ' ';
    } else if (ch === "'" || ch === '"' || ch === '`' || ch === '[') {
      const close = ch === '[' ? ']' : ch;
      i += 1;
      while (i < sql.length) {
        if (sql[i] === close && sql[i + 1] === close && ch !== '[') i += 2;
        else if (sql[i] === close) break;
        else i += 1;
      }
      i += 1;
      out += ' x ';
    } else {
      out += ch;
      i += 1;
    }
  }
  return out;
}

const TRANSACTION_KEYWORD = /^(BEGIN|COMMIT|END|ROLLBACK|SAVEPOINT|RELEASE)\b/i;
const CREATE_TRIGGER = /^CREATE\s+(TEMP\s+|TEMPORARY\s+)?TRIGGER\b/i;

/** True when the SQL text contains a statement that starts, ends or nests a transaction (trigger bodies excluded). */
export function containsTransactionControl(sql: string): boolean {
  let inTriggerBody = false;
  for (const raw of stripCommentsAndLiterals(sql).split(';')) {
    const statement = raw.trim();
    if (statement === '') continue;
    if (inTriggerBody) {
      if (/^END$/i.test(statement)) inTriggerBody = false;
    } else if (CREATE_TRIGGER.test(statement)) {
      inTriggerBody = /\bBEGIN\b/i.test(statement);
    } else if (TRANSACTION_KEYWORD.test(statement)) {
      return true;
    }
  }
  return false;
}

const FILE_NAME = /^(\d{4})_([a-z0-9]+(?:_[a-z0-9]+)*)\.sql$/;

const pad = (id: number): string => String(id).padStart(4, '0');

/** Reads and validates the whole migration set before anything touches a database. */
export function discoverMigrations(dir: string): Migration[] {
  let names: string[];
  try {
    names = readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith('.sql'))
      .map((entry) => entry.name);
  } catch (cause) {
    throw new MigrationError('DIRECTORY_UNREADABLE', 'The migrations directory cannot be read', { cause });
  }

  const byId = new Map<number, Migration>();
  for (const fileName of names.sort()) {
    const match = FILE_NAME.exec(fileName);
    const id = match === null ? 0 : Number(match[1]);
    if (match === null || id < 1) {
      throw new MigrationError('INVALID_FILE_NAME', `Migration file ${fileName} must be named NNNN_name.sql (number from 0001, lowercase name)`, { file: fileName });
    }
    const previous = byId.get(id);
    if (previous !== undefined) {
      throw new MigrationError('DUPLICATE_ID', `Migration files ${previous.fileName} and ${fileName} share the number ${pad(id)}`, { file: fileName });
    }
    let bytes: Buffer;
    try {
      bytes = readFileSync(join(dir, fileName));
    } catch (cause) {
      throw new MigrationError('DIRECTORY_UNREADABLE', `Migration file ${fileName} cannot be read`, { file: fileName, cause });
    }
    const sql = bytes.toString('utf8');
    if (containsTransactionControl(sql)) {
      throw new MigrationError('TRANSACTION_CONTROL', `Migration ${fileName} contains transaction control (BEGIN/COMMIT/ROLLBACK/SAVEPOINT/RELEASE); the runner owns the transaction`, { file: fileName });
    }
    byId.set(id, {
      id,
      name: match[2] as string,
      fileName,
      sql,
      checksum: createHash('sha256').update(bytes).digest('hex'),
    });
  }

  const migrations = [...byId.values()].sort((a, b) => a.id - b.id);
  migrations.forEach((migration, index) => {
    if (migration.id !== index + 1) {
      throw new MigrationError('GAP', `Migration ${pad(index + 1)} is missing (next file is ${migration.fileName})`, { file: migration.fileName });
    }
  });
  return migrations;
}

interface AppliedRow {
  readonly id: number;
  readonly name: string;
  readonly checksum: string;
}

const CREATE_SCHEMA_MIGRATIONS = `
CREATE TABLE IF NOT EXISTS schema_migrations (
  id         INTEGER NOT NULL PRIMARY KEY CHECK (id >= 1),
  name       TEXT    NOT NULL UNIQUE CHECK (name <> ''),
  checksum   TEXT    NOT NULL CHECK (length(checksum) = 64 AND checksum NOT GLOB '*[^0-9a-f]*'),
  applied_at TEXT    NOT NULL CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', applied_at) IS applied_at)
) STRICT`;

function readApplied(sql: MigrationExecutor): AppliedRow[] {
  return sql.all('SELECT id, name, checksum FROM schema_migrations ORDER BY id').map((row) => ({
    id: Number(row['id']),
    name: String(row['name']),
    checksum: String(row['checksum']),
  }));
}

/**
 * Compares what the database recorded with the migration files and returns the migrations still to apply,
 * or throws. Pure: it never touches a database.
 */
export function pendingMigrations(applied: readonly AppliedRow[], available: readonly Migration[]): Migration[] {
  const byId = new Map(available.map((migration) => [migration.id, migration]));
  applied.forEach((row, index) => {
    const migration = byId.get(row.id);
    if (migration === undefined) {
      throw new MigrationError('UNKNOWN_APPLIED', `schema_migrations records ${pad(row.id)}_${row.name}.sql, which is not in the migration set`, { file: `${pad(row.id)}_${row.name}.sql` });
    }
    if (row.id !== index + 1) {
      throw new MigrationError('GAP', `Migration ${pad(index + 1)} was skipped: ${migration.fileName} is recorded as applied without it`, { file: migration.fileName });
    }
    if (row.name !== migration.name) {
      throw new MigrationError('NAME_MISMATCH', `Applied migration ${pad(row.id)} is recorded as "${row.name}" but the file is ${migration.fileName}`, { file: migration.fileName });
    }
    if (row.checksum !== migration.checksum) {
      throw new MigrationError('CHECKSUM_MISMATCH', `Migration ${migration.fileName} was edited after it was applied (checksum mismatch); add a new migration instead`, { file: migration.fileName });
    }
  });
  return available.filter((migration) => migration.id > applied.length);
}

/** Applies every pending migration, one transaction each, on the managed connection `db`. */
export function runMigrations(db: Database, options: MigrationOptions = {}): MigrationResult {
  const available = discoverMigrations(options.migrationsDir ?? defaultMigrationsDirectory());
  const now = options.now ?? (() => new Date());
  const sql = migrationExecutor(db);
  const applied: number[] = [];

  try {
    sql.transaction(() => sql.exec(CREATE_SCHEMA_MIGRATIONS));
    for (;;) {
      const appliedId = sql.transaction((): number | null => {
        // Re-read under the write lock: another runner may have applied migrations since the last look.
        const next = pendingMigrations(readApplied(sql), available)[0];
        if (next === undefined) return null;
        try {
          sql.exec(next.sql);
        } catch (cause) {
          throw new MigrationError('MIGRATION_FAILED', `Migration ${next.fileName} failed and was rolled back`, { file: next.fileName, cause });
        }
        sql.run('INSERT INTO schema_migrations (id, name, checksum, applied_at) VALUES (?, ?, ?, ?)', next.id, next.name, next.checksum, now().toISOString());
        return next.id;
      });
      if (appliedId === null) return { applied };
      applied.push(appliedId);
    }
  } catch (error) {
    if (error instanceof MigrationError) throw error;
    throw new MigrationError('MIGRATION_FAILED', 'Migrations could not be applied', { cause: error });
  }
}

/**
 * Readiness helper (ARC-OBS-3 "migrated"): true only when the database opens, `schema_migrations` exists and
 * records exactly the migration set, unchanged. Read-only; never throws and never says why, so callers cannot
 * leak paths, checksums, file names or driver messages.
 */
export function areMigrationsCurrent(dataDir: string, options: Pick<MigrationOptions, 'migrationsDir'> = {}): boolean {
  try {
    const available = discoverMigrations(options.migrationsDir ?? defaultMigrationsDirectory());
    const sql = migrationExecutor(openDatabase({ dataDir }));
    const table = sql.all("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'");
    return table.length === 1 && pendingMigrations(readApplied(sql), available).length === 0;
  } catch {
    return false;
  }
}

export type StartupMigrationResult =
  | { readonly status: 'complete'; readonly applied: readonly number[] }
  | { readonly status: 'database_unavailable'; readonly code: DatabaseErrorCode };

/**
 * The startup gate (called by `src/instrumentation.ts` before the server answers). An unavailable database
 * (missing or unusable `DATA_DIR`, unopenable file) is reported, not thrown: the process
 * then keeps serving and `/ready` answers 503 with the failing checks. Everything about the migrations
 * themselves (invalid set, checksum mismatch, gap, unknown applied, failing SQL) throws and stops the start.
 */
export async function migrateOnStartup(options: MigrationOptions & { readonly dataDir: string }): Promise<StartupMigrationResult> {
  let db: Database;
  try {
    db = openDatabase({ dataDir: options.dataDir });
  } catch (error) {
    if (error instanceof DatabaseError) return { status: 'database_unavailable', code: error.code };
    throw error;
  }
  return { status: 'complete', applied: runMigrations(db, options).applied };
}
