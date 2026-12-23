#!/bin/sh
# Author: Roberto Martin — www.getconnection.us
#
# Verified, safe-to-fail SQLite restore (ARC-DB-6, ARC-DB-1).
#
#   sh scripts/restore.sh [--data-dir DIR] [--migrations-dir DIR] BACKUP_FILE
#
#   --data-dir DIR        directory that holds sacacuenta.sqlite (default: $DATA_DIR, else /data); it must exist
#   --migrations-dir DIR  the SacaCuenta migration files the backup is checked against (default: `../migrations` next to
#                         this script, else `./migrations`; in the image the working directory /app holds them)
#   BACKUP_FILE           a backup made by scripts/backup.sh (any readable regular file path)
#
# THE APPLICATION MUST BE STOPPED FIRST (stop the container; start it again afterwards, see
# docs/operations/BACKUP_RESTORE.md). The script cannot stop or start the app (orchestration is out of scope); it
# enforces the precondition instead: it refuses to run while another connection holds the database open.
#
# Flow (the live database is not touched until the backup has been proven good):
#   1. validate the arguments and the backup file (regular file, SQLite header);
#   2. refuse if the target database is in use (another connection holds it);
#   3. copy the BACKUP (never a live database) into a staging file inside the data directory (same filesystem),
#      then verify the staging file: PRAGMA integrity_check = ok AND that it is a SacaCuenta database compatible with
#      this release (see below); a corrupt, truncated, foreign or incompatible backup stops here, rc 1, with the
#      active database untouched;
#   4. move any stale -wal/-shm of the old database aside, keep the old database under
#      `sacacuenta.sqlite.pre-restore-<UTC timestamp>` (hard link), then replace the target with ONE atomic rename;
#   5. verify the restored database (integrity_check) and roll the old database back if that fails.
#
# Compatibility = the same rule the application enforces when it starts (src/server/db/migrate.ts, ARC-DB-2/3), derived
# from the real migration files, never from a list kept here: `schema_migrations` must have the exact table structure
# (STRICT; id INTEGER primary key, name, checksum, applied_at) and its rows must be a contiguous prefix 0001..000k of the
# migration files, each with the file's name and the SHA-256 of the file bytes. An older backup (k below the newest
# migration) is accepted: the application migrates it forward when it starts; a record that is unknown (newer release or
# invented), skipped, renamed or checksum-different is refused. Finally every object (table, index, trigger) that the
# first k migration files create must exist in the backup with identical SQL; the expected set is computed by running
# those files in a throw-away in-memory database. Objects beyond that set are tolerated, exactly as the application
# tolerates them. Nothing is ever applied, repaired or rewritten in the backup or in the active database.
#
# Writes only inside --data-dir. Exit status: 0 restored and verified, 1 refused or failed, 2 usage error, 3 the
# target database is in use (stop the application). Never prints row data. The old database is kept: delete the
# `.pre-restore-*` files yourself once the restored service is confirmed healthy.
#
# POSIX sh on purpose (the image has dash and node, no bash and no sqlite3 CLI). Requires node >= 24.
set -eu
umask 077

usage() {
  printf 'usage: restore.sh [--data-dir DIR] [--migrations-dir DIR] BACKUP_FILE\n' >&2
  exit 2
}

data_dir="${DATA_DIR:-/data}"
migrations_dir=''
backup_file=''
while [ "$#" -gt 0 ]; do
  case "$1" in
    --data-dir)
      [ "$#" -ge 2 ] || usage
      data_dir=$2
      shift 2
      ;;
    --migrations-dir)
      [ "$#" -ge 2 ] || usage
      migrations_dir=$2
      shift 2
      ;;
    -h | --help) usage ;;
    --)
      shift
      break
      ;;
    -*) usage ;;
    *)
      [ -z "$backup_file" ] || usage
      backup_file=$1
      shift
      ;;
  esac
done
if [ "$#" -gt 0 ]; then
  [ "$#" -eq 1 ] && [ -z "$backup_file" ] || usage
  backup_file=$1
fi
[ -n "$data_dir" ] && [ -n "$backup_file" ] || usage

command -v node >/dev/null 2>&1 || {
  printf 'restore: node is required\n' >&2
  exit 1
}
node -e "require('node:sqlite')" >/dev/null 2>&1 || {
  printf 'restore: this node has no node:sqlite (Node 24 required)\n' >&2
  exit 1
}

# Migration files to check against: explicit, else next to this script (host checkout), else ./migrations (the image, cwd /app).
if [ -z "$migrations_dir" ]; then
  script_dir=$(CDPATH='' cd -- "$(dirname -- "$0")" 2>/dev/null && pwd) || script_dir=.
  if [ -d "$script_dir/../migrations" ]; then
    migrations_dir="$script_dir/../migrations"
  else
    migrations_dir=migrations
  fi
fi

exec node - "$data_dir" "$backup_file" "$migrations_dir" <<'NODE_PROGRAM'
'use strict';
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const DB_FILE = 'sacacuenta.sqlite';
const MAGIC = Buffer.from('SQLite format 3\0', 'latin1');
const [dataDir, backupArg, migrationsArg] = process.argv.slice(2);

function fail(message, code = 1) {
  process.stderr.write(`restore: ${message}\n`);
  process.exit(code);
}

function isDirectory(p) {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function exists(p) {
  try {
    fs.lstatSync(p);
    return true;
  } catch {
    return false;
  }
}

function removeQuietly(p) {
  try {
    fs.unlinkSync(p);
  } catch {
    /* absent */
  }
}

/** True only when PRAGMA integrity_check answers exactly one row: `ok`. Any SQLite error means not ok. */
function integrityOk(file, readOnly) {
  let db;
  try {
    db = new DatabaseSync(file, { readOnly });
    const rows = db.prepare('PRAGMA integrity_check').all();
    return rows.length === 1 && Object.values(rows[0])[0] === 'ok';
  } catch {
    return false;
  } finally {
    if (db) {
      try {
        db.close();
      } catch {
        /* already closed */
      }
    }
  }
}

const MIGRATION_FILE = /^(\d{4})_([a-z0-9]+(?:_[a-z0-9]+)*)\.sql$/;
const APPLIED_AT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

/**
 * The migration set of this release, read from the real files exactly as src/server/db/migrate.ts reads them:
 * `NNNN_name.sql` regular files, contiguous from 0001, checksum = SHA-256 of the file bytes. Returns null when the
 * directory is missing, holds an invalid set, or is empty (the restore then refuses: it cannot judge compatibility).
 */
function readMigrationFiles(dir) {
  try {
    const names = fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith('.sql'))
      .map((entry) => entry.name)
      .sort();
    const set = names.map((fileName, index) => {
      const match = MIGRATION_FILE.exec(fileName);
      if (match === null || Number(match[1]) !== index + 1) throw new Error('set');
      const bytes = fs.readFileSync(path.join(dir, fileName));
      return { id: index + 1, name: match[2], sql: bytes.toString('utf8'), checksum: crypto.createHash('sha256').update(bytes).digest('hex') };
    });
    return set.length === 0 ? null : set;
  } catch {
    return null;
  }
}

/** [type, name, tbl_name, sql] of every schema object except SQLite internals and schema_migrations, in a fixed order. */
function schemaObjects(db) {
  return db
    .prepare("SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' AND name <> 'schema_migrations' ORDER BY type, name")
    .all()
    .map((row) => [row.type, row.name, row.tbl_name, row.sql]);
}

const SCHEMA_MIGRATIONS_COLUMNS = [
  ['id', 'INTEGER', 1, 1],
  ['name', 'TEXT', 1, 0],
  ['checksum', 'TEXT', 1, 0],
  ['applied_at', 'TEXT', 1, 0],
];

/**
 * Null when the staged backup is a SacaCuenta database compatible with this release, else a short, fixed reason
 * (never row data). Read-only on the backup; the only writes are to a throw-away in-memory database.
 */
function compatibilityProblem(file, migrations) {
  let db;
  try {
    db = new DatabaseSync(file, { readOnly: true });
    // 1. the exact schema_migrations table
    const table = db.prepare("SELECT 1 AS one FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'").get();
    if (table === undefined) return 'the backup is not a SacaCuenta database (no schema_migrations table)';
    const columns = db.prepare("PRAGMA table_xinfo('schema_migrations')").all();
    const shape = columns.map((c) => [c.name, String(c.type).toUpperCase(), Number(c.notnull), Number(c.pk)]);
    const strict = db.prepare("SELECT strict FROM pragma_table_list WHERE name = 'schema_migrations'").get();
    if (JSON.stringify(shape) !== JSON.stringify(SCHEMA_MIGRATIONS_COLUMNS) || strict === undefined || Number(strict.strict) !== 1) {
      return 'the backup is not a SacaCuenta database (schema_migrations has an unexpected structure)';
    }
    // 2. the recorded migrations must be a contiguous prefix of this release's files, with their names and checksums
    const rows = db.prepare('SELECT id, name, checksum, applied_at FROM schema_migrations ORDER BY id').all();
    if (rows.length === 0) return 'the backup records no migrations (not a SacaCuenta database)';
    for (const [index, row] of rows.entries()) {
      if (typeof row.id !== 'number' || typeof row.name !== 'string' || typeof row.checksum !== 'string' || typeof row.applied_at !== 'string') {
        return 'the backup has an invalid migration record';
      }
      const known = migrations[row.id - 1];
      if (known === undefined || row.id < 1) return 'the backup records a migration this release does not have (a newer release, or not a SacaCuenta database)';
      if (row.id !== index + 1) return 'the backup records migrations out of sequence (a migration was skipped)';
      if (row.name !== known.name) return 'the backup records a migration under a different name than this release';
      if (row.checksum !== known.checksum) return 'the checksum of a recorded migration does not match this release\'s migration file';
      if (!APPLIED_AT.test(row.applied_at)) return 'the backup has an invalid migration record';
    }
    // 3. every table, index and trigger the first k migration files create must be present with identical SQL
    const expected = new DatabaseSync(':memory:');
    try {
      for (const migration of migrations.slice(0, rows.length)) expected.exec(migration.sql);
      const actual = new Set(schemaObjects(db).map((object) => JSON.stringify(object)));
      for (const object of schemaObjects(expected)) {
        if (!actual.has(JSON.stringify(object))) return 'the schema of the backup lacks or alters an object of the migrations it records (not a SacaCuenta database, or altered)';
      }
    } finally {
      expected.close();
    }
    return null;
  } catch {
    return 'the compatibility of the backup could not be established';
  } finally {
    if (db) {
      try {
        db.close();
      } catch {
        /* already closed */
      }
    }
  }
}

/** 'free' | 'busy' | 'unknown': can this process take the exclusive lock of the target database right now? */
function databaseUse(file) {
  let db;
  try {
    db = new DatabaseSync(file, { timeout: 0 });
    db.exec('PRAGMA locking_mode = EXCLUSIVE');
    db.prepare('SELECT count(*) FROM sqlite_master').get();
    db.exec('BEGIN EXCLUSIVE');
    db.exec('ROLLBACK');
    return 'free';
  } catch (error) {
    const code = error && typeof error === 'object' && 'errcode' in error ? Number(error.errcode) & 0xff : 0;
    return code === 5 || code === 6 ? 'busy' : 'unknown'; // SQLITE_BUSY / SQLITE_LOCKED
  } finally {
    if (db) {
      try {
        db.close();
      } catch {
        /* already closed */
      }
    }
  }
}

function fsyncDirectory(dir) {
  try {
    const fd = fs.openSync(dir, 'r');
    try {
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    /* best effort: not every filesystem allows fsync on a directory */
  }
}

function main() {
  if (!isDirectory(dataDir)) fail('the data directory does not exist');
  const target = path.join(dataDir, DB_FILE);
  const backupPath = path.resolve(backupArg);
  const migrations = readMigrationFiles(migrationsArg);
  if (migrations === null) fail('the migration files to check the backup against cannot be read (use --migrations-dir); nothing was changed');

  // 1. the backup file
  let backupStat;
  try {
    backupStat = fs.lstatSync(backupPath);
  } catch {
    fail('the backup file does not exist');
  }
  if (!backupStat.isFile()) fail('the backup path is not a regular file');
  for (const live of [target, `${target}-wal`, `${target}-shm`]) {
    if (backupPath === path.resolve(live)) fail('the backup file is the active database; nothing was changed');
  }
  if (backupStat.size < 512) fail('the backup file is too small to be a SQLite database; nothing was changed');
  // The lexical comparison above cannot see aliases (a symlinked parent directory, a hard link). Open the backup ONCE,
  // refuse a final-component symlink, and compare the identity (device, inode) of that very descriptor with the live files;
  // the staging copy below reads from the same descriptor, so what was checked is what is copied.
  const head = Buffer.alloc(MAGIC.length);
  let fd;
  try {
    fd = fs.openSync(backupPath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    const opened = fs.fstatSync(fd, { bigint: true });
    if (!opened.isFile()) throw new Error('not a file');
    for (const live of [target, `${target}-wal`, `${target}-shm`]) {
      let liveStat;
      try {
        liveStat = fs.statSync(live, { bigint: true });
      } catch {
        continue; // absent: nothing to alias
      }
      if (liveStat.dev === opened.dev && liveStat.ino === opened.ino) {
        fs.closeSync(fd);
        fail('the backup file is the active database (the same file reached through another path or link); nothing was changed');
      }
    }
    fs.readSync(fd, head, 0, head.length, 0);
  } catch {
    if (fd !== undefined) fs.closeSync(fd);
    fail('the backup file cannot be read; nothing was changed');
  }
  if (!head.equals(MAGIC)) {
    fs.closeSync(fd);
    fail('the backup file is not a SQLite database; nothing was changed');
  }

  // 2. the application must be stopped
  const targetExists = exists(target);
  if (targetExists && databaseUse(target) === 'busy') {
    fail('the target database is in use: stop the application, then run the restore again', 3);
  }

  // 3. stage (a copy of the BACKUP) and verify before anything active is touched
  const stamp = new Date().toISOString().replace(/[-:.]/g, '');
  const staging = path.join(dataDir, `.sacacuenta-restore-${stamp}.${process.pid}.partial`);
  const cleanupStaging = () => {
    for (const f of [staging, `${staging}-wal`, `${staging}-shm`, `${staging}-journal`]) removeQuietly(f);
  };
  try {
    const out = fs.openSync(staging, 'wx', 0o600);
    try {
      const chunk = Buffer.alloc(1 << 20);
      for (let position = 0; ; ) {
        const n = fs.readSync(fd, chunk, 0, chunk.length, position);
        if (n === 0) break;
        for (let written = 0; written < n; ) written += fs.writeSync(out, chunk, written, n - written);
        position += n;
      }
    } finally {
      fs.closeSync(out);
    }
  } catch {
    fs.closeSync(fd);
    cleanupStaging();
    fail('the backup could not be staged inside the data directory; nothing was changed');
  }
  fs.closeSync(fd);
  try {
    const stage = new DatabaseSync(staging);
    try {
      stage.prepare('PRAGMA journal_mode = DELETE').get();
    } finally {
      stage.close();
    }
  } catch {
    cleanupStaging();
    fail('the backup is not a usable SQLite database; the active database was not touched');
  }
  if (!integrityOk(staging, true)) {
    cleanupStaging();
    fail('integrity_check of the backup did not return ok; the active database was not touched');
  }
  const problem = compatibilityProblem(staging, migrations);
  if (problem !== null) {
    cleanupStaging();
    fail(`${problem}; the active database was not touched`);
  }
  for (const companion of [`${staging}-wal`, `${staging}-shm`, `${staging}-journal`]) {
    if (exists(companion)) {
      cleanupStaging();
      fail('the staged backup is not a single self-contained file; the active database was not touched');
    }
  }

  // ownership and mode of the new file follow the data directory / the database it replaces
  const dirStat = fs.statSync(dataDir);
  let mode = 0o600;
  if (targetExists) mode = fs.lstatSync(target).mode & 0o777;
  try {
    const sfd = fs.openSync(staging, 'r+');
    try {
      fs.fchmodSync(sfd, mode);
      if (typeof process.getuid === 'function' && process.getuid() === 0) fs.fchownSync(sfd, dirStat.uid, dirStat.gid);
      fs.fsyncSync(sfd);
    } finally {
      fs.closeSync(sfd);
    }
  } catch {
    cleanupStaging();
    fail('the staged backup could not be prepared; the active database was not touched');
  }

  // 4. swap: keep the old database, move stale WAL files aside, replace atomically
  const suffix = `.pre-restore-${stamp}`;
  const moved = []; // [from, to] of companion renames, for rollback
  let linkedAside = null;
  const rollback = () => {
    for (const [from, to] of moved.reverse()) {
      try {
        fs.renameSync(to, from);
      } catch {
        /* keep going: report below */
      }
    }
    if (linkedAside !== null) {
      try {
        fs.renameSync(linkedAside, target);
      } catch {
        /* the old inode is still reachable under the aside name */
      }
    }
  };
  try {
    if (targetExists) {
      for (const companion of [`${target}-wal`, `${target}-shm`]) {
        if (exists(companion)) {
          fs.renameSync(companion, `${companion}${suffix}`);
          moved.push([companion, `${companion}${suffix}`]);
        }
      }
      linkedAside = `${target}${suffix}`;
      fs.linkSync(target, linkedAside);
    }
    fs.renameSync(staging, target);
    fsyncDirectory(dataDir);
  } catch {
    const keep = linkedAside;
    linkedAside = null;
    if (keep !== null) removeQuietly(keep);
    for (const [from, to] of moved.reverse()) {
      try {
        fs.renameSync(to, from);
      } catch {
        /* reported through the message below */
      }
    }
    cleanupStaging();
    fail('the database could not be replaced; the previous database was kept');
  }

  // 5. verify the restored database (separate from the backup check); roll back when it is not ok
  if (!integrityOk(target, true)) {
    if (linkedAside !== null) {
      fs.renameSync(linkedAside, target);
      linkedAside = null;
    } else {
      removeQuietly(target);
    }
    rollback();
    fail('integrity_check of the restored database did not return ok; the previous database was put back');
  }

  process.stdout.write(`restored: ${target}\n`);
  if (targetExists) process.stdout.write(`previous database kept as: ${target}${suffix}\n`);
  process.stdout.write('integrity_check: ok\nstart the application again now.\n');
}

main();
NODE_PROGRAM
