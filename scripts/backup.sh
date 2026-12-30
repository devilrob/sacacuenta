#!/bin/sh
# Author: Roberto Martin — www.getconnection.us
#
# Online-consistent SQLite backup (ARC-DB-6, ARC-DB-1).
#
#   sh scripts/backup.sh [--data-dir DIR] [--backup-dir DIR]
#
#   --data-dir DIR    directory that holds sacacuenta.sqlite (default: $DATA_DIR, else /data)
#   --backup-dir DIR  where the backup is written (default: <data-dir>/backups); only the LAST path
#                     component is created when missing, the parent must exist (e.g. a mounted volume)
#
# The backup is made with the SQLite online-backup mechanism (node:sqlite `backup()`), taken in ONE step
# from a read-only connection: SQLite hands that connection a single read snapshot of the WAL database, so the
# running application keeps writing and the backup is still one consistent point in time. The live database file
# is NEVER copied (no cp, tar, rsync, dd): a raw copy of a live WAL database misses the pages still in the -wal
# file and is not a valid backup (ARC-DB-6).
#
# The backup is built under a hidden `.partial` name, switched to journal_mode=DELETE (so it is ONE
# self-contained file), checked with PRAGMA integrity_check and only then published under
# `sacacuenta-<UTC timestamp>.sqlite` with an atomic no-overwrite link. A failed check publishes nothing.
#
# The result of the run (when, the size, or that it failed) is also left in `<data-dir>/backup-status.json`, the only thing written
# there, so that the administration panel can tell it. It holds no path and no data. When it cannot be written the backup is still
# good: a line on stderr says so and the exit status does not change.
#
# Exit status: 0 backup written and verified, 1 failure, 2 usage error. stdout: the backup path, its size and
# the integrity result; it never prints row data. No secret is read or written: the environment (.env,
# COOKIE_SECRET, tokens) is not part of the database and is never opened.
#
# POSIX sh on purpose: the production image has /bin/sh (dash) and node, but no bash and no sqlite3 CLI.
# Requires node >= 24 (node:sqlite). Run it inside the container, e.g.
#   docker exec <container> sh /ops/backup.sh --backup-dir /backups      (scripts mounted read-only at /ops)
set -eu
umask 077

usage() {
  printf 'usage: backup.sh [--data-dir DIR] [--backup-dir DIR]\n' >&2
  exit 2
}

data_dir="${DATA_DIR:-/data}"
backup_dir=''
while [ "$#" -gt 0 ]; do
  case "$1" in
    --data-dir)
      [ "$#" -ge 2 ] || usage
      data_dir=$2
      shift 2
      ;;
    --backup-dir)
      [ "$#" -ge 2 ] || usage
      backup_dir=$2
      shift 2
      ;;
    -h | --help) usage ;;
    *) usage ;;
  esac
done
[ -n "$data_dir" ] || usage
[ -n "$backup_dir" ] || backup_dir="${data_dir%/}/backups"

command -v node >/dev/null 2>&1 || {
  printf 'backup: node is required\n' >&2
  exit 1
}
node -e "process.exit(typeof require('node:sqlite').backup === 'function' ? 0 : 1)" >/dev/null 2>&1 || {
  printf 'backup: this node has no node:sqlite backup() (Node 24 required)\n' >&2
  exit 1
}

exec node - "$data_dir" "$backup_dir" <<'NODE_PROGRAM'
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync, backup } = require('node:sqlite');

const DB_FILE = 'sacacuenta.sqlite';
const [dataDir, backupDir] = process.argv.slice(2);

const STATUS_FILE = 'backup-status.json';

/** Leaves the result for the panel; a failure keeps the date of the last good backup. Never throws. */
function record(result) {
  const file = path.join(dataDir, STATUS_FILE);
  const partial = `${file}.${process.pid}.partial`;
  try {
    let previous = {};
    if (result.failedAt !== undefined) {
      try {
        const { verifiedAt, bytes } = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (typeof verifiedAt === 'string' && Number.isSafeInteger(bytes)) previous = { verifiedAt, bytes };
      } catch {
        /* none, or not readable */
      }
    }
    fs.writeFileSync(partial, `${JSON.stringify({ version: 1, ...previous, ...result })}\n`, { flag: 'wx', mode: 0o644 });
    fs.chmodSync(partial, 0o644); // whatever the umask: the application may run as another user
    fs.renameSync(partial, file);
  } catch {
    removeQuietly(partial);
    process.stderr.write('backup: the result could not be recorded in the data directory; the administration panel will not know it\n');
  }
}

function fail(message) {
  process.stderr.write(`backup: ${message}\n`);
  // Only beside a database: a wrong directory is left as it was.
  if (fs.existsSync(path.join(dataDir, DB_FILE))) record({ failedAt: new Date().toISOString() });
  process.exit(1);
}

function isDirectory(p) {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/** True only when PRAGMA integrity_check answers exactly one row: `ok`. */
function integrityOk(file) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const rows = db.prepare('PRAGMA integrity_check').all();
    return rows.length === 1 && Object.values(rows[0])[0] === 'ok';
  } finally {
    db.close();
  }
}

function removeQuietly(p) {
  try {
    fs.unlinkSync(p);
  } catch {
    /* absent */
  }
}

async function main() {
  if (!isDirectory(dataDir)) fail('the data directory does not exist');
  const source = path.join(dataDir, DB_FILE);
  let sourceStat;
  try {
    sourceStat = fs.lstatSync(source);
  } catch {
    fail('there is no database to back up in the data directory');
  }
  if (!sourceStat.isFile()) fail('the database path is not a regular file');
  if (path.resolve(backupDir) === path.resolve(dataDir)) fail('the backup directory must not be the data directory itself');

  if (!isDirectory(backupDir)) {
    if (fs.existsSync(backupDir)) fail('the backup path exists and is not a directory');
    try {
      fs.mkdirSync(backupDir, { mode: 0o700 });
    } catch {
      fail('the backup directory cannot be created (its parent must exist and be writable)');
    }
  }
  try {
    fs.accessSync(backupDir, fs.constants.W_OK);
  } catch {
    fail('the backup directory is not writable');
  }

  const stamp = new Date().toISOString().replace(/[-:.]/g, '');
  const finalPath = path.join(backupDir, `sacacuenta-${stamp}.sqlite`);
  const partial = path.join(backupDir, `.sacacuenta-${stamp}.${process.pid}.partial`);
  if (fs.existsSync(finalPath)) fail('a backup with this timestamp already exists; nothing was overwritten');

  try {
    // Source: read-only, never creates the database. One step (rate 2^30 pages) = one read snapshot of the live WAL.
    const src = new DatabaseSync(source, { readOnly: true, timeout: 5000 });
    try {
      await backup(src, partial, { rate: 2 ** 30 });
    } finally {
      src.close();
    }

    // Make the backup ONE self-contained file (no -wal/-shm companions), then verify it.
    const copy = new DatabaseSync(partial);
    try {
      const mode = copy.prepare('PRAGMA journal_mode = DELETE').get();
      if (String(Object.values(mode)[0]).toLowerCase() !== 'delete') throw new Error('journal_mode');
    } finally {
      copy.close();
    }
    if (!integrityOk(partial)) {
      removeQuietly(partial);
      fail('integrity_check of the backup did not return ok; no backup was published');
    }
    for (const companion of [`${partial}-wal`, `${partial}-shm`, `${partial}-journal`]) {
      if (fs.existsSync(companion)) throw new Error('companion');
    }

    const fd = fs.openSync(partial, 'r+');
    try {
      fs.fchmodSync(fd, 0o600);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.linkSync(partial, finalPath); // atomic, fails with EEXIST instead of overwriting
    fs.unlinkSync(partial);
    const bytes = fs.statSync(finalPath).size;
    record({ verifiedAt: new Date().toISOString(), bytes });
    process.stdout.write(`backup: ${finalPath}\nbytes: ${bytes}\nintegrity_check: ok\n`);
  } catch (error) {
    removeQuietly(partial);
    removeQuietly(`${partial}-wal`);
    removeQuietly(`${partial}-shm`);
    removeQuietly(`${partial}-journal`);
    const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : 'ERROR';
    fail(`the backup failed (${code}); no backup was published`);
  }
}

main();
NODE_PROGRAM
