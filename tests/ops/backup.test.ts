/** Author: Roberto Martin — www.getconnection.us */
import { readBackupStatus } from '../../src/server/ops/backup-status';
import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, truncateSync, writeFileSync, openSync, writeSync, closeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { closeDatabase, openDatabase } from '../../src/server/db/connection';
import { areMigrationsCurrent, discoverMigrations, runMigrations } from '../../src/server/db/migrate';

/**
 * Backup and restore (ARC-DB-6: online SQLite backup, never a raw copy of a live WAL database; ARC-DB-1:
 * WAL, FULL; ARC-DOCKER-4: /data persistence; node:sqlite `backup()`). The real scripts `scripts/backup.sh` and
 * `scripts/restore.sh` are executed with `sh` against real SQLite databases migrated with the REAL migration set.
 * All data is synthetic. Nothing here reads `.env`, a token, or the network.
 *
 * Reference validity under concurrent writes. A writer process appends rows to `p10t03_ledger` in WAL mode while the
 * backup runs; row n carries `h_n = sha256(h_(n-1) ":" n)`, and the single-row `p10t03_counter` is updated in the SAME
 * transaction. A backup is therefore ONE coherent snapshot iff: count(ledger) = max(n) = counter = N, every stored
 * hash equals the recomputed chain, and `n_at_launch <= N <= n_final`. A torn copy (pages from different moments)
 * cannot satisfy all of that. The synchronisation is explicit (the writer reports commits on stdout and the test
 * waits for them with a deadline); no assertion depends on sleeps or timing windows.
 */

const root = fileURLToPath(new URL('../..', import.meta.url));
const BACKUP_SH = join(root, 'scripts', 'backup.sh');
const RESTORE_SH = join(root, 'scripts', 'restore.sh');
const DB_FILE = 'sacacuenta.sqlite';
const FIXED_NOW = new Date('2026-10-06T12:00:00.000Z');
const FAKE_ENV_SECRET = 'test-only-not-a-secret-p10t03-0123456789abcdef';
const CANARY = 'P10T03-CANARY-ROW-VALUE-NOT-A-SECRET';
/** The environment the scripts get: PATH starts with the directory of the node that runs this test (Node 24). */
const scriptEnv = (): Record<string, string> => ({
  PATH: `${dirname(process.execPath)}${delimiter}${process.env['PATH'] ?? ''}`,
  HOME: process.env['HOME'] ?? '/',
  COOKIE_SECRET: FAKE_ENV_SECRET,
});

interface Outcome {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

function run(file: string, args: readonly string[], env: Record<string, string> = scriptEnv()): Promise<Outcome> {
  return new Promise((resolve) => {
    execFile(file, [...args], { env: env as NodeJS.ProcessEnv, maxBuffer: 1 << 20 }, (error, stdout, stderr) => {
      const code = error === null ? 0 : typeof error.code === 'number' ? error.code : 1;
      resolve({ code, stdout, stderr });
    });
  });
}

const sh = (script: string, args: readonly string[]): Promise<Outcome> => run('sh', [script, ...args]);

const temps: string[] = [];
const children: ChildProcessWithoutNullStreams[] = [];
afterEach(() => {
  closeDatabase();
  for (const child of children.splice(0)) child.kill('SIGKILL');
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function temp(name = 'sacacuenta-p10t03-'): string {
  const dir = mkdtempSync(join(tmpdir(), name));
  temps.push(dir);
  return dir;
}

const sha256File = (file: string): string => createHash('sha256').update(readFileSync(file)).digest('hex');

// ---- scripts that run in child processes: ONE source for the host tests and for the Docker rehearsal ----------

/** argv[1] = database file. Inserts deterministic synthetic users and rate snapshots in one transaction. */
const POPULATE_SRC = `
const { DatabaseSync } = require('node:sqlite');
const db = new DatabaseSync(process.argv[1], { timeout: 5000 });
const uuid = (n) => '00000000-0000-4000-8000-' + n.toString(16).padStart(12, '0');
const T = '2026-09-21T20:00:00.000Z';
db.exec('BEGIN IMMEDIATE');
for (let i = 1; i <= 25; i++) db.prepare("INSERT INTO users (id, created_at, last_seen_at, status) VALUES (?, ?, ?, 'ACTIVE')").run(uuid(i), T, T);
const codes = ['USD', 'EUR', 'MLC', 'CAD'];
for (let i = 1; i <= 40; i++) {
  db.prepare("INSERT INTO rate_snapshots (id, set_id, code, cup_per_unit, observed_at, fetched_at, source, source_ref, is_mock, created_at) VALUES (?, ?, ?, ?, ?, ?, 'mock', NULL, 1, ?)")
    .run(uuid(1000 + i), uuid(2000 + Math.floor(i / 4)), codes[i % 4], String(300 + i) + '.50', T, T, T);
}
db.exec('COMMIT');
db.close();
`;

/** argv[1] = database file, argv[2] = comma list of tables to skip. Prints per-table count + sha256 and integrity_check. */
const FINGERPRINT_SRC = `
const { DatabaseSync } = require('node:sqlite');
const { createHash } = require('node:crypto');
const skip = new Set((process.argv[2] || '').split(',').filter(Boolean));
const db = new DatabaseSync(process.argv[1], { readOnly: true });
const out = {};
const names = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map((r) => r.name);
for (const name of names) {
  if (skip.has(name)) continue;
  const rows = db.prepare('SELECT * FROM "' + name + '" ORDER BY rowid').all();
  out[name] = { count: rows.length, sha256: createHash('sha256').update(JSON.stringify(rows)).digest('hex') };
}
out.integrity = db.prepare('PRAGMA integrity_check').all().map((r) => Object.values(r)[0]);
out.journalMode = String(Object.values(db.prepare('PRAGMA journal_mode').get())[0]);
console.log(JSON.stringify(out));
db.close();
`;

/** argv[1] = database file. Appends hash-chained rows until stdin delivers anything; prints `ready n`, `c n`, `done n`. */
const WRITER_SRC = `
const { DatabaseSync } = require('node:sqlite');
const { createHash } = require('node:crypto');
const db = new DatabaseSync(process.argv[1], { timeout: 20000 });
const last = db.prepare('SELECT n, h FROM p10t03_ledger ORDER BY n DESC LIMIT 1').get();
let n = last ? last.n : 0;
let h = last ? last.h : 'genesis';
let stop = false;
process.stdin.on('data', () => { stop = true; });
process.stdin.on('end', () => { stop = true; });
console.log('ready ' + n);
const insert = db.prepare('INSERT INTO p10t03_ledger (n, h) VALUES (?, ?)');
const bump = db.prepare('UPDATE p10t03_counter SET n = ? WHERE id = 1');
function step() {
  if (stop) { console.log('done ' + n); process.exit(0); }
  db.exec('BEGIN IMMEDIATE');
  n += 1;
  h = createHash('sha256').update(h + ':' + n).digest('hex');
  insert.run(n, h);
  bump.run(n);
  db.exec('COMMIT');
  if (n % 25 === 0) console.log('c ' + n);
  setImmediate(step);
}
step();
`;

const sqlNode = (source: string, args: readonly string[]): Promise<Outcome> => run(process.execPath, ['-e', source, ...args]);

interface Fingerprint {
  readonly integrity: readonly string[];
  readonly journalMode: string;
  readonly [table: string]: unknown;
}

async function fingerprint(file: string, skip: readonly string[] = []): Promise<Fingerprint> {
  const result = await sqlNode(FINGERPRINT_SRC, [file, skip.join(',')]);
  expect(result.code, result.stderr).toBe(0);
  return JSON.parse(result.stdout) as Fingerprint;
}

/** Creates `<dir>/sacacuenta.sqlite` with the real migrations, in WAL, plus the synthetic rows and the ledger. */
async function createDatabase(dir: string): Promise<void> {
  const db = openDatabase({ dataDir: dir });
  expect(db.settings().journalMode).toBe('wal');
  runMigrations(db, { migrationsDir: join(root, 'migrations'), now: () => FIXED_NOW });
  db.close();
  closeDatabase();
  const raw = new DatabaseSync(join(dir, DB_FILE));
  raw.exec('CREATE TABLE p10t03_ledger (n INTEGER PRIMARY KEY, h TEXT NOT NULL) STRICT');
  raw.exec('CREATE TABLE p10t03_counter (id INTEGER PRIMARY KEY CHECK (id = 1), n INTEGER NOT NULL, note TEXT NOT NULL) STRICT');
  raw.prepare('INSERT INTO p10t03_counter (id, n, note) VALUES (1, 0, ?)').run(CANARY);
  raw.close();
  const populated = await sqlNode(POPULATE_SRC, [join(dir, DB_FILE)]);
  expect(populated.code, populated.stderr).toBe(0);
}

const chain = (upTo: number): string => {
  let h = 'genesis';
  for (let n = 1; n <= upTo; n += 1) h = createHash('sha256').update(`${h}:${n}`).digest('hex');
  return h;
};

/** Verifies that `file` is ONE coherent snapshot of the ledger and returns its length N. */
function coherentLedgerLength(file: string): number {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const rows = db.prepare('SELECT n, h FROM p10t03_ledger ORDER BY n').all() as unknown as { n: number; h: string }[];
    const counter = (db.prepare('SELECT n FROM p10t03_counter WHERE id = 1').get() as unknown as { n: number }).n;
    expect(counter).toBe(rows.length);
    let h = 'genesis';
    rows.forEach((row, index) => {
      expect(row.n).toBe(index + 1);
      h = createHash('sha256').update(`${h}:${row.n}`).digest('hex');
      expect(row.h).toBe(h);
    });
    return rows.length;
  } finally {
    db.close();
  }
}

interface Writer {
  readonly child: ChildProcessWithoutNullStreams;
  /** Highest commit count the writer has REPORTED (a lower bound of what is committed). */
  reported(): number;
  waitUntil(count: number): Promise<void>;
  /** Asks the writer to finish its current transaction and returns its final committed count. */
  stop(): Promise<number>;
  /** Resolves when the process has exited (attach BEFORE killing it). */
  readonly exited: Promise<void>;
}

/** Starts the hash-chain writer and resolves once it has reported `ready`. Waits use a 30 s deadline, never a sleep. */
function startWriter(dbFile: string): Promise<Writer> {
  const child = spawn(process.execPath, ['-e', WRITER_SRC, dbFile], { stdio: 'pipe', env: scriptEnv() as NodeJS.ProcessEnv });
  children.push(child);
  let reported = 0;
  let final: number | null = null;
  let isReady = false;
  let isGone = false;
  let buffer = '';
  const waiters: { count: number; resolve: () => void; reject: (error: Error) => void }[] = [];
  const settle = (): void => {
    for (const waiter of [...waiters]) {
      if (reported >= waiter.count) {
        waiters.splice(waiters.indexOf(waiter), 1);
        waiter.resolve();
      } else if (isGone) {
        waiters.splice(waiters.indexOf(waiter), 1);
        waiter.reject(new Error(`writer exited at ${reported} commits, wanted ${waiter.count}`));
      }
    }
  };
  child.stdout.on('data', (chunk: Buffer) => {
    buffer += chunk.toString('utf8');
    for (let newline = buffer.indexOf('\n'); newline >= 0; newline = buffer.indexOf('\n')) {
      const [kind, value] = buffer.slice(0, newline).split(' ');
      buffer = buffer.slice(newline + 1);
      const n = Number(value);
      if (kind === 'ready') isReady = true;
      if (kind === 'ready' || kind === 'c' || kind === 'done') reported = Math.max(reported, n);
      if (kind === 'done') final = n;
    }
    settle();
  });
  const exited = new Promise<void>((resolve) =>
    child.on('exit', () => {
      isGone = true;
      settle();
      resolve();
    }),
  );
  const writer: Writer = {
    child,
    exited,
    reported: () => reported,
    waitUntil: (count) =>
      new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`writer did not reach ${count} commits (reported ${reported})`)), 30_000);
        waiters.push({
          count,
          resolve: () => {
            clearTimeout(timer);
            resolve();
          },
          reject: (error) => {
            clearTimeout(timer);
            reject(error);
          },
        });
        settle();
      }),
    stop: async () => {
      child.stdin.end('stop\n');
      await exited;
      if (final === null) throw new Error('writer did not report its final count');
      return final;
    },
  };
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('writer did not report ready')), 30_000);
    const poll = setInterval(() => {
      if (isReady || isGone) {
        clearInterval(poll);
        clearTimeout(timer);
        if (isReady) resolve(writer);
        else reject(new Error('writer exited before it was ready'));
      }
    }, 5);
  });
}

const backupFiles = (dir: string): string[] => readdirSync(dir).sort();
const publishedBackup = (stdout: string): string => {
  const line = stdout.split('\n').find((l) => l.startsWith('backup: '));
  if (line === undefined) throw new Error(`no backup line in: ${stdout}`);
  return line.slice('backup: '.length);
};

describe('backup.sh: online-consistent SQLite backup (ARC-DB-6)', () => {
  it('backs up a WAL database while a writer is committing: every backup is one coherent snapshot', async () => {
    const data = temp();
    await createDatabase(data);
    const live = join(data, DB_FILE);
    const staticBefore = await fingerprint(live, ['p10t03_ledger', 'p10t03_counter']);
    expect(staticBefore.journalMode).toBe('wal');

    const writer = await startWriter(live);
    await writer.waitUntil(200);
    const bk = join(data, 'backups');
    const results: { file: string; launchedAt: number }[] = [];
    for (let i = 0; i < 3; i += 1) {
      const launchedAt = writer.reported(); // lower bound of the commits that exist when the backup starts
      const out = await sh(BACKUP_SH, ['--data-dir', data, '--backup-dir', bk]);
      expect(out.code, out.stderr).toBe(0);
      expect(out.stdout).toContain('integrity_check: ok');
      expect(out.stderr).toBe('');
      results.push({ file: publishedBackup(out.stdout), launchedAt });
      await writer.waitUntil(writer.reported() + 50); // the writer is still committing after every backup
    }
    const finalCount = await writer.stop();
    expect(finalCount).toBeGreaterThan(results[0]?.launchedAt ?? Number.MAX_SAFE_INTEGER);

    // The source database was in WAL mode with the writer active, and the backups are single files
    expect(await fingerprint(live, ['p10t03_ledger', 'p10t03_counter'])).toEqual(staticBefore);
    expect(backupFiles(bk)).toEqual(results.map((r) => r.file.slice(bk.length + 1)).sort());
    const lengths = results.map((r) => coherentLedgerLength(r.file));
    results.forEach((r, i) => {
      const n = lengths[i] ?? -1;
      expect(n).toBeGreaterThanOrEqual(r.launchedAt);
      expect(n).toBeLessThanOrEqual(finalCount);
      expect(statSync(r.file).mode & 0o777).toBe(0o600);
      expect(existsSync(`${r.file}-wal`)).toBe(false);
      expect(existsSync(`${r.file}-shm`)).toBe(false);
    });
    expect(lengths[2] ?? 0).toBeGreaterThan(results[0]?.launchedAt ?? Number.MAX_SAFE_INTEGER);

    // Integrity of each backup, checked here independently of the script, and the static tables equal the source
    for (const r of results) {
      const fp = await fingerprint(r.file, ['p10t03_ledger', 'p10t03_counter']);
      expect(fp.integrity).toEqual(['ok']);
      expect(fp.journalMode).toBe('delete');
      expect(fp).toEqual({ ...staticBefore, journalMode: 'delete' });
    }
    // the chain hash of the last row is the deterministic reference for its N
    const last = new DatabaseSync(results[2]?.file ?? '', { readOnly: true });
    expect((last.prepare('SELECT h FROM p10t03_ledger ORDER BY n DESC LIMIT 1').get() as unknown as { h: string }).h).toBe(chain(lengths[2] ?? 0));
    last.close();
  }, 120_000);

  it('restores a backup taken during writes into a NEW data directory with the data intact', async () => {
    const data = temp();
    await createDatabase(data);
    const live = join(data, DB_FILE);
    const staticBefore = await fingerprint(live, ['p10t03_ledger', 'p10t03_counter']);
    const writer = await startWriter(live);
    await writer.waitUntil(100);
    const launchedAt = writer.reported();
    const out = await sh(BACKUP_SH, ['--data-dir', data, '--backup-dir', join(data, 'backups')]);
    expect(out.code, out.stderr).toBe(0);
    const finalCount = await writer.stop();
    const backupFile = publishedBackup(out.stdout);

    const fresh = temp('sacacuenta-p10t03-fresh-');
    const restored = await sh(RESTORE_SH, ['--data-dir', fresh, backupFile]);
    expect(restored.code, restored.stderr).toBe(0);
    expect(restored.stdout).toContain(`restored: ${join(fresh, DB_FILE)}`);
    expect(restored.stdout).toContain('integrity_check: ok');
    expect(restored.stdout).not.toContain('previous database kept');
    expect(readdirSync(fresh)).toEqual([DB_FILE]);

    const backupPrint = await fingerprint(backupFile);
    const restoredPrint = await fingerprint(join(fresh, DB_FILE));
    expect(restoredPrint.integrity).toEqual(['ok']);
    expect({ ...restoredPrint, journalMode: '' }).toEqual({ ...backupPrint, journalMode: '' });
    const n = coherentLedgerLength(join(fresh, DB_FILE));
    expect(n).toBeGreaterThanOrEqual(launchedAt);
    expect(n).toBeLessThanOrEqual(finalCount);
    const staticAfter = await fingerprint(join(fresh, DB_FILE), ['p10t03_ledger', 'p10t03_counter']);
    expect({ ...staticAfter, journalMode: '' }).toEqual({ ...staticBefore, journalMode: '' });

    // the restored file is a database the application accepts: current migrations, WAL back on after open
    expect(areMigrationsCurrent(fresh, { migrationsDir: join(root, 'migrations') })).toBe(true);
    const reopened = openDatabase({ dataDir: fresh });
    expect(reopened.settings().journalMode).toBe('wal');
    reopened.close();
  }, 120_000);

  it('puts only the database content in a backup: no environment secret, one file, owner-only mode', async () => {
    const data = temp();
    await createDatabase(data);
    const bk = join(data, 'backups');
    const out = await sh(BACKUP_SH, ['--data-dir', data, '--backup-dir', bk]);
    expect(out.code, out.stderr).toBe(0);
    const bytes = readFileSync(publishedBackup(out.stdout));
    expect(bytes.includes(FAKE_ENV_SECRET)).toBe(false);
    expect(out.stdout + out.stderr).not.toContain(FAKE_ENV_SECRET);
    expect(out.stdout + out.stderr).not.toContain(CANARY); // row data is never printed
    expect(backupFiles(bk)).toHaveLength(1);
    expect(statSync(bk).mode & 0o777).toBe(0o700);
  });

  it('refuses bad input without publishing anything', async () => {
    const data = temp();
    const noDb = await sh(BACKUP_SH, ['--data-dir', data, '--backup-dir', join(data, 'backups')]);
    expect(noDb.code).toBe(1);
    expect(noDb.stderr).toContain('no database');
    expect(readdirSync(data)).toEqual([]); // the empty data directory was not given a database or a backup dir

    expect((await sh(BACKUP_SH, ['--data-dir', join(data, 'missing')])).code).toBe(1);
    expect((await sh(BACKUP_SH, ['--data-dir'])).code).toBe(2);
    expect((await sh(BACKUP_SH, ['--backup-dir'])).code).toBe(2);
    expect((await sh(BACKUP_SH, ['--unknown'])).code).toBe(2);
    expect((await sh(BACKUP_SH, ['stray'])).code).toBe(2);
    expect((await sh(BACKUP_SH, ['--data-dir', ''])).code).toBe(2);

    await createDatabase(data);
    const notDirectory = join(data, 'a-file');
    writeFileSync(notDirectory, 'x');
    const onFile = await sh(BACKUP_SH, ['--data-dir', data, '--backup-dir', notDirectory]);
    expect(onFile.code).toBe(1);
    const sameDir = await sh(BACKUP_SH, ['--data-dir', data, '--backup-dir', data]);
    expect(sameDir.code).toBe(1);
    const missingParent = await sh(BACKUP_SH, ['--data-dir', data, '--backup-dir', join(data, 'no', 'such', 'parent')]);
    expect(missingParent.code).toBe(1);
    expect(existsSync(join(data, 'no'))).toBe(false);
    if (typeof process.getuid === 'function' && process.getuid() !== 0) {
      const readOnlyDir = join(data, 'ro');
      mkdirSync(readOnlyDir);
      chmodSync(readOnlyDir, 0o500);
      const ro = await sh(BACKUP_SH, ['--data-dir', data, '--backup-dir', readOnlyDir]);
      expect(ro.code).toBe(1);
      expect(readdirSync(readOnlyDir)).toEqual([]);
    }
    // a failed run leaves no partial file behind
    expect(readdirSync(data).filter((name) => name.endsWith('.partial'))).toEqual([]);
  });

  it('leaves the result of each run for the panel: verified, then failed keeping the last good one; without room for it the backup is still good', async () => {
    const data = temp();
    await createDatabase(data);
    const status = () => readBackupStatus(data, new Date());
    expect(status().state).toBe('UNKNOWN');
    const good = await sh(BACKUP_SH, ['--data-dir', data, '--backup-dir', join(data, 'backups')]);
    expect(good.code, good.stderr).toBe(0);
    const verified = status();
    expect(verified).toMatchObject({ state: 'VERIFIED', failedAt: null, overdue: false, bytes: statSync(publishedBackup(good.stdout)).size });
    const text = readFileSync(join(data, 'backup-status.json'), 'utf8');
    expect(Object.keys(JSON.parse(text) as object).sort()).toEqual(['bytes', 'verifiedAt', 'version']); // no path, no name
    expect(statSync(join(data, 'backup-status.json')).mode & 0o777).toBe(0o644);

    expect((await sh(BACKUP_SH, ['--data-dir', data, '--backup-dir', data])).code).toBe(1);
    expect(status()).toMatchObject({ state: 'FAILED', verifiedAt: verified.verifiedAt, bytes: verified.bytes });

    rmSync(join(data, 'backup-status.json'));
    mkdirSync(join(data, 'backup-status.json', 'x'), { recursive: true }); // cannot be replaced by a file
    const unrecorded = await sh(BACKUP_SH, ['--data-dir', data, '--backup-dir', join(data, 'backups')]);
    expect(unrecorded.code).toBe(0);
    expect(unrecorded.stderr).toContain('could not be recorded');
    expect(backupFiles(join(data, 'backups'))).toHaveLength(2);
    expect(status().state).toBe('UNKNOWN');
    expect(readdirSync(data).filter((name) => name.endsWith('.partial'))).toEqual([]);
  });

  it('handles directory names with spaces and never writes outside the two directories', async () => {
    const parent = temp();
    const data = join(parent, 'data dir with spaces');
    const bk = join(parent, 'backup dir', 'x y');
    mkdirSync(data);
    mkdirSync(join(parent, 'backup dir'));
    await createDatabase(data);
    const out = await sh(BACKUP_SH, ['--data-dir', data, '--backup-dir', bk]);
    expect(out.code, out.stderr).toBe(0);
    expect(publishedBackup(out.stdout).startsWith(`${bk}/sacacuenta-`)).toBe(true);
    expect(readdirSync(parent).sort()).toEqual(['backup dir', 'data dir with spaces']);
    expect(readdirSync(data).sort()).toEqual([DB_FILE, `${DB_FILE}-shm`, `${DB_FILE}-wal`, 'backup-status.json'].filter((f) => existsSync(join(data, f))).sort());
  });

  it('is not a raw copy of the live file: the script uses the SQLite backup API and no file-copy tool (ARC-DB-6)', () => {
    const text = readFileSync(BACKUP_SH, 'utf8');
    const code = text.replace(/^\s*#.*$/gm, '').replace(/^\s*\/\/.*$/gm, '');
    expect(text.startsWith('#!/bin/sh\n# Author: Roberto Martin')).toBe(true);
    expect(code).toMatch(/await backup\(src, partial, \{ rate: 2 \*\* 30 \}\)/);
    expect(code).toMatch(/readOnly: true/);
    expect(code).not.toMatch(/\b(cp|tar|rsync|dd|cat|sqlite3|scp|mv)\b/);
    // The small file with the result, for the panel, is the only thing written in the data directory; it holds no data.
    const record = /function record\([\s\S]*?\n}\n/.exec(code)?.[0] ?? '';
    expect(record).not.toMatch(/DB_FILE|backupDir|finalPath/);
    expect(code.replace(record, '')).not.toMatch(/copyFile|createReadStream|readFileSync|writeFileSync|cpSync|renameSync/);
    // the only way a file enters the backup directory is the backup() call, linked into place without overwrite
    expect(code).toMatch(/linkSync\(partial, finalPath\)/);
  });
});

async function makeBackup(): Promise<{ data: string; backupFile: string }> {
  const data = temp();
  await createDatabase(data);
  const out = await sh(BACKUP_SH, ['--data-dir', data, '--backup-dir', join(data, 'backups')]);
  expect(out.code, out.stderr).toBe(0);
  return { data, backupFile: publishedBackup(out.stdout) };
}

/** A different, older, valid application database to be replaced. */
async function makeTarget(): Promise<string> {
  const target = temp('sacacuenta-p10t03-target-');
  await createDatabase(target);
  const raw = new DatabaseSync(join(target, DB_FILE));
  raw.exec("INSERT INTO p10t03_ledger (n, h) VALUES (1, 'old-target-row'); UPDATE p10t03_counter SET n = 1");
  raw.close();
  return target;
}

const snapshotDir = (dir: string): string => JSON.stringify(readdirSync(dir).sort().map((name) => [name, statSync(join(dir, name)).size]));

describe('restore.sh: verified restore that refuses bad backups (ARC-DB-6)', () => {
  it('replaces an existing database, keeps the previous one and verifies the result', async () => {
    const { backupFile } = await makeBackup();
    const target = await makeTarget();
    const live = join(target, DB_FILE);
    const oldPrint = await fingerprint(live);
    const oldMode = statSync(live).mode & 0o777;
    const backupHash = sha256File(backupFile);

    const out = await sh(RESTORE_SH, ['--data-dir', target, backupFile]);
    expect(out.code, out.stderr).toBe(0);
    expect(out.stdout).toContain('integrity_check: ok');
    // the script itself leaves no staging or WAL companion behind (checked BEFORE the kept file is opened by this test)
    expect(readdirSync(target).filter((n) => n.endsWith('.partial') || n.endsWith('-wal') || n.endsWith('-shm'))).toEqual([]);
    const kept = readdirSync(target).filter((n) => n.startsWith(`${DB_FILE}.pre-restore-`));
    expect(kept).toHaveLength(1);
    expect(out.stdout).toContain(`previous database kept as: ${join(target, kept[0] ?? '')}`);
    // the kept file is the OLD database, byte-for-byte content; the target is the backup
    expect(await fingerprint(join(target, kept[0] ?? ''))).toEqual(oldPrint);
    const restored = await fingerprint(live);
    const backup = await fingerprint(backupFile);
    expect(restored.integrity).toEqual(['ok']);
    expect({ ...restored, journalMode: '' }).toEqual({ ...backup, journalMode: '' });
    expect(restored).not.toEqual(oldPrint);
    expect(statSync(live).mode & 0o777).toBe(oldMode);
    expect(sha256File(backupFile)).toBe(backupHash); // the backup itself is only read
  });

  const corruptions: readonly { name: string; make: (backupFile: string, out: string) => void; message: RegExp }[] = [
    {
      name: 'bytes overwritten in the middle of the database (valid header, valid size)',
      make: (file, out) => {
        const bytes = readFileSync(file);
        const fd = openSync(out, 'w');
        writeSync(fd, bytes);
        const pageSize = bytes.readUInt16BE(16) === 1 ? 65536 : bytes.readUInt16BE(16);
        writeSync(fd, Buffer.alloc(pageSize * 2, 0xff), 0, pageSize * 2, pageSize * 3);
        closeSync(fd);
      },
      message: /integrity_check|not a usable SQLite/,
    },
    {
      name: 'truncated mid-page',
      make: (file, out) => {
        writeFileSync(out, readFileSync(file));
        truncateSync(out, Math.floor(statSync(file).size * 0.6) + 17);
      },
      message: /integrity_check|not a usable SQLite|too small/,
    },
    { name: 'not a SQLite database at all', make: (_file, out) => writeFileSync(out, Buffer.alloc(8192, 0x41)), message: /not a SQLite database/ },
    { name: 'an empty file', make: (_file, out) => writeFileSync(out, ''), message: /too small/ },
    {
      name: 'a valid, healthy SQLite database that is not a SacaCuenta database',
      make: (_file, out) => {
        const foreign = new DatabaseSync(out);
        foreign.exec('PRAGMA journal_mode = DELETE; CREATE TABLE other (a TEXT); ' + "INSERT INTO other VALUES ('" + CANARY + "');");
        for (let i = 0; i < 200; i += 1) foreign.exec(`INSERT INTO other VALUES ('${'z'.repeat(60)}${i}')`);
        foreign.close();
      },
      message: /not a SacaCuenta database \(no schema_migrations table\)/,
    },
  ];

  for (const corruption of corruptions) {
    it(`refuses a corrupt backup (${corruption.name}) and leaves the active database and directory untouched`, async () => {
      const { backupFile } = await makeBackup();
      const target = await makeTarget();
      const live = join(target, DB_FILE);
      const bad = join(temp('sacacuenta-p10t03-bad-'), 'corrupt.sqlite');
      corruption.make(backupFile, bad);
      if (corruption.name.startsWith('bytes') || corruption.name.startsWith('truncated')) {
        // the corruption is real for SQLite itself, independently of the script
        let healthy = true;
        try {
          const probe = new DatabaseSync(bad, { readOnly: true });
          const rows = probe.prepare('PRAGMA integrity_check').all();
          healthy = rows.length === 1 && Object.values(rows[0] ?? {})[0] === 'ok';
          probe.close();
        } catch {
          healthy = false;
        }
        expect(healthy).toBe(false);
      }
      const hashBefore = sha256File(live);
      const dirBefore = snapshotDir(target);
      const badBefore = sha256File(bad);

      const out = await sh(RESTORE_SH, ['--data-dir', target, bad]);
      expect(out.code).toBe(1);
      expect(out.stderr).toMatch(corruption.message);
      expect(out.stdout).toBe('');
      expect(out.stdout + out.stderr).not.toContain(CANARY);
      expect(out.stdout + out.stderr).not.toContain(FAKE_ENV_SECRET);
      expect(sha256File(live)).toBe(hashBefore);
      expect(snapshotDir(target)).toBe(dirBefore); // no staging, pre-restore or companion file left behind
      expect(sha256File(bad)).toBe(badBefore);
      expect((await fingerprint(live)).integrity).toEqual(['ok']);
    });
  }

  it('refuses a corrupt backup when there is no active database yet and creates nothing', async () => {
    const { backupFile } = await makeBackup();
    const bytes = readFileSync(backupFile);
    const bad = join(temp('sacacuenta-p10t03-bad-'), 'corrupt.sqlite');
    writeFileSync(bad, bytes);
    const fd = openSync(bad, 'r+');
    writeSync(fd, Buffer.alloc(8192, 0xff), 0, 8192, 4096 * 2);
    closeSync(fd);
    const fresh = temp('sacacuenta-p10t03-fresh-');
    const out = await sh(RESTORE_SH, ['--data-dir', fresh, bad]);
    expect(out.code).toBe(1);
    expect(readdirSync(fresh)).toEqual([]);
  });

  it('refuses while the application holds the database open (the app must be stopped first)', async () => {
    const { backupFile } = await makeBackup();
    const target = await makeTarget();
    const live = join(target, DB_FILE);
    const hashBefore = sha256File(live);
    const holder = new DatabaseSync(live);
    holder.exec('PRAGMA journal_mode = WAL');
    holder.prepare('SELECT count(*) FROM users').get();
    try {
      const out = await sh(RESTORE_SH, ['--data-dir', target, backupFile]);
      expect(out.code).toBe(3);
      expect(out.stderr).toContain('in use');
      expect(readdirSync(target).filter((n) => n.includes('pre-restore') || n.endsWith('.partial'))).toEqual([]);
    } finally {
      holder.close();
    }
    expect(sha256File(live)).toBe(hashBefore);
    // once the application is stopped the same command succeeds
    const again = await sh(RESTORE_SH, ['--data-dir', target, backupFile]);
    expect(again.code, again.stderr).toBe(0);
  });

  it('restores over a database left with a stale -wal by a killed application, without applying the old WAL to the new file', async () => {
    const { backupFile } = await makeBackup();
    const target = temp('sacacuenta-p10t03-crash-');
    await createDatabase(target);
    const live = join(target, DB_FILE);
    const writer = await startWriter(live);
    await writer.waitUntil(100);
    writer.child.kill('SIGKILL'); // crash: the -wal / -shm stay behind
    await writer.exited;
    const crashedAt = writer.reported();
    expect(existsSync(`${live}-wal`)).toBe(true);

    const out = await sh(RESTORE_SH, ['--data-dir', target, backupFile]);
    expect(out.code, out.stderr).toBe(0);
    expect(existsSync(`${live}-wal`)).toBe(false);
    expect(existsSync(`${live}-shm`)).toBe(false);
    const restored = await fingerprint(live);
    expect(restored.integrity).toEqual(['ok']);
    expect({ ...restored, journalMode: '' }).toEqual({ ...(await fingerprint(backupFile)), journalMode: '' });
    // the crashed database is kept, recovered and healthy, and still holds what the writer had committed
    const kept = readdirSync(target).find((n) => n.startsWith(`${DB_FILE}.pre-restore-`)) ?? '';
    expect(coherentLedgerLength(join(target, kept))).toBeGreaterThanOrEqual(crashedAt);
  }, 120_000);

  it('recovers a corrupt ACTIVE database: the good backup replaces it and the corrupt file is kept for analysis', async () => {
    const { backupFile } = await makeBackup();
    const target = await makeTarget();
    const live = join(target, DB_FILE);
    const fd = openSync(live, 'r+');
    writeSync(fd, Buffer.alloc(8192, 0xff), 0, 8192, 4096 * 3);
    closeSync(fd);
    const corruptHash = sha256File(live);

    const out = await sh(RESTORE_SH, ['--data-dir', target, backupFile]);
    expect(out.code, out.stderr).toBe(0);
    const restored = await fingerprint(live);
    expect(restored.integrity).toEqual(['ok']);
    expect({ ...restored, journalMode: '' }).toEqual({ ...(await fingerprint(backupFile)), journalMode: '' });
    const kept = readdirSync(target).filter((n) => n.startsWith(`${DB_FILE}.pre-restore-`));
    expect(kept).toHaveLength(1);
    expect(sha256File(join(target, kept[0] ?? ''))).toBe(corruptHash);
  });

  it('only writes inside the data directory and rejects its own database as the source', async () => {
    const { backupFile } = await makeBackup();
    const parent = temp();
    const data = join(parent, 'data dir');
    mkdirSync(data);
    mkdirSync(join(parent, 'elsewhere'));
    const viaDots = `${dirname(backupFile)}/../backups/${basename(backupFile)}`; // a path that still contains `..`
    const ok = await sh(RESTORE_SH, ['--data-dir', data, viaDots]);
    expect(ok.code, ok.stderr).toBe(0);
    expect(readdirSync(parent).sort()).toEqual(['data dir', 'elsewhere']);
    expect(readdirSync(data)).toEqual([DB_FILE]);
    expect(readdirSync(join(parent, 'elsewhere'))).toEqual([]);

    const hashBefore = sha256File(join(data, DB_FILE));
    const self = await sh(RESTORE_SH, ['--data-dir', data, join(data, DB_FILE)]);
    expect(self.code).toBe(1);
    expect(self.stderr).toContain('active database');
    const selfDots = await sh(RESTORE_SH, ['--data-dir', data, `${data}/x/../${DB_FILE}`]);
    expect(selfDots.code).toBe(1);
    expect(sha256File(join(data, DB_FILE))).toBe(hashBefore);
  });

  describe('The active database under any filesystem alias is never accepted as the backup', () => {
    /** An active database in `<parent>/data`, with a snapshot of everything the refusal must leave untouched. */
    async function activeDatabase(): Promise<{ parent: string; data: string; live: string; before: string; hash: string }> {
      const parent = temp('sacacuenta-p10t03r2-');
      const data = join(parent, 'data');
      mkdirSync(data);
      await createDatabase(data);
      const live = join(data, DB_FILE);
      return { parent, data, live, before: snapshotDir(data), hash: sha256File(live) };
    }

    async function expectSelfRefused(
      active: { data: string; live: string; before: string; hash: string },
      source: string,
      message: RegExp,
    ): Promise<void> {
      const out = await sh(RESTORE_SH, ['--data-dir', active.data, source]);
      expect(out.code, out.stderr).toBe(1);
      expect(out.stderr).toMatch(message);
      expect(out.stdout).toBe('');
      expect(sha256File(active.live)).toBe(active.hash);
      expect(snapshotDir(active.data)).toBe(active.before); // no .pre-restore-*, no staging, no sidecars
      expect(readdirSync(active.data).filter((n) => n.includes('pre-restore') || n.endsWith('.partial'))).toEqual([]);
    }

    it('REPRODUCTION: a symlinked parent directory (alias -> data) does not hide the active database', async () => {
      const active = await activeDatabase();
      symlinkSync('data', join(active.parent, 'alias'));
      await expectSelfRefused(active, join(active.parent, 'alias', DB_FILE), /active database/);
    });

    it('refuses the direct, relative, `..`, symlinked-parent-chain and cwd-relative spellings of the active database', async () => {
      const active = await activeDatabase();
      await expectSelfRefused(active, active.live, /active database/);
      await expectSelfRefused(active, join(active.data, 'x', '..', DB_FILE), /active database/);
      await expectSelfRefused(active, join(active.data, '..', 'data', DB_FILE), /active database/);
      symlinkSync('data', join(active.parent, 'a1'));
      symlinkSync('a1', join(active.parent, 'a2')); // a chain of directory symlinks
      await expectSelfRefused(active, join(active.parent, 'a2', DB_FILE), /active database/);
      await expectSelfRefused(active, join(active.parent, 'a2', '.', DB_FILE), /active database/);
      // relative to the working directory of the script
      const rel = await new Promise<Outcome>((resolve) => {
        execFile('sh', [RESTORE_SH, '--data-dir', active.data, `a2/${DB_FILE}`], { cwd: active.parent, env: scriptEnv() as NodeJS.ProcessEnv }, (error, stdout, stderr) => {
          resolve({ code: error === null ? 0 : typeof error.code === 'number' ? error.code : 1, stdout, stderr });
        });
      });
      expect(rel.code, rel.stderr).toBe(1);
      expect(snapshotDir(active.data)).toBe(active.before);
    });

    it('also refuses the data directory itself given through a symlink (--data-dir alias)', async () => {
      const active = await activeDatabase();
      symlinkSync('data', join(active.parent, 'alias'));
      const out = await sh(RESTORE_SH, ['--data-dir', join(active.parent, 'alias'), active.live]);
      expect(out.code, out.stderr).toBe(1);
      expect(out.stderr).toMatch(/active database/);
      expect(sha256File(active.live)).toBe(active.hash);
      expect(snapshotDir(active.data)).toBe(active.before);
    });

    it('a symlink to the database file itself is still refused (not a regular file), and the active database is unchanged', async () => {
      const active = await activeDatabase();
      symlinkSync(active.live, join(active.parent, 'alias.sqlite'));
      await expectSelfRefused(active, join(active.parent, 'alias.sqlite'), /not a regular file/);
    });

    it('a hard link to the active database is the same inode and is refused as the active database', async () => {
      const active = await activeDatabase();
      const hard = join(active.parent, 'hard.sqlite');
      linkSync(active.live, hard);
      await expectSelfRefused(active, hard, /active database/);
      expect(statSync(active.live).nlink).toBe(2);
    });

    it('a hard link to a sidecar of the active database is refused too', async () => {
      const active = await activeDatabase();
      const wal = `${active.live}-wal`;
      writeFileSync(wal, Buffer.alloc(1024, 1));
      const hardWal = join(active.parent, 'hard-wal.sqlite');
      linkSync(wal, hardWal);
      const out = await sh(RESTORE_SH, ['--data-dir', active.data, hardWal]);
      expect(out.code, out.stderr).toBe(1);
      expect(out.stderr).toMatch(/active database/);
      expect(existsSync(wal)).toBe(true);
      expect(sha256File(active.live)).toBe(active.hash);
      expect(readdirSync(active.data).filter((n) => n.includes('pre-restore') || n.endsWith('.partial'))).toEqual([]);
    });

    it('a genuinely different backup, reached through a symlinked directory or a hard link, still restores', async () => {
      const { backupFile } = await makeBackup();
      const parent = temp('sacacuenta-p10t03r2-');
      const data = join(parent, 'data');
      mkdirSync(data);
      await createDatabase(data);
      symlinkSync(dirname(backupFile), join(parent, 'backups-alias'));
      const viaAlias = await sh(RESTORE_SH, ['--data-dir', data, join(parent, 'backups-alias', basename(backupFile))]);
      expect(viaAlias.code, viaAlias.stderr).toBe(0);
      expect(readdirSync(data).filter((n) => n.startsWith(`${DB_FILE}.pre-restore-`))).toHaveLength(1);
      expect(sha256File(join(data, DB_FILE))).toBe(sha256File(backupFile));
      // a hard link of the BACKUP (not of the active database) is a legitimate source
      const data2 = join(parent, 'data2');
      mkdirSync(data2);
      const hardBackup = join(parent, 'hard-backup.sqlite');
      linkSync(backupFile, hardBackup);
      const viaHard = await sh(RESTORE_SH, ['--data-dir', data2, hardBackup]);
      expect(viaHard.code, viaHard.stderr).toBe(0);
      expect(sha256File(join(data2, DB_FILE))).toBe(sha256File(backupFile));
    });
  });

  it('rejects missing, unreadable-type and malformed invocations', async () => {
    const { backupFile } = await makeBackup();
    const data = temp();
    expect((await sh(RESTORE_SH, ['--data-dir', data])).code).toBe(2);
    expect((await sh(RESTORE_SH, [])).code).toBe(2);
    expect((await sh(RESTORE_SH, ['--unknown', backupFile])).code).toBe(2);
    expect((await sh(RESTORE_SH, ['--data-dir'])).code).toBe(2);
    expect((await sh(RESTORE_SH, ['--data-dir', data, backupFile, backupFile])).code).toBe(2);
    expect((await sh(RESTORE_SH, ['--data-dir', join(data, 'missing'), backupFile])).code).toBe(1);
    const noFile = await sh(RESTORE_SH, ['--data-dir', data, join(data, 'nope.sqlite')]);
    expect(noFile.code).toBe(1);
    expect(noFile.stderr).toContain('does not exist');
    const aDirectory = await sh(RESTORE_SH, ['--data-dir', data, data]);
    expect(aDirectory.code).toBe(1);
    expect(readdirSync(data)).toEqual([]);
    // a leading-dash file name is only accepted after `--`
    const dash = join(data, '-odd.sqlite');
    writeFileSync(dash, readFileSync(backupFile));
    expect((await sh(RESTORE_SH, ['--data-dir', data, '--', dash])).code).toBe(0);
  });

  it('is shell-clean: POSIX sh syntax, strict mode, headers and no raw database copy of a live file', () => {
    for (const script of [BACKUP_SH, RESTORE_SH]) {
      const text = readFileSync(script, 'utf8');
      expect(text.startsWith('#!/bin/sh\n# Author: Roberto Martin — www.getconnection.us')).toBe(true);
      expect(text).toContain('\nset -eu\n');
      expect(text).not.toMatch(/\beval\b/);
      expect(text).not.toMatch(/#!.*bash/);
    }
    const restore = readFileSync(RESTORE_SH, 'utf8').replace(/^\s*#.*$/gm, '');
    // the only copy restore performs streams the BACKUP, from the one descriptor whose identity was checked against the
    // live files (R2), into an exclusively created staging file; it never copies the live database by path
    expect(restore).not.toMatch(/copyFileSync\(/);
    expect(restore.match(/fs\.readSync\(fd, chunk,/g)).toHaveLength(1);
    expect(restore.match(/fs\.openSync\(backupPath, fs\.constants\.O_RDONLY \| fs\.constants\.O_NOFOLLOW\)/g)).toHaveLength(1);
    expect(restore).toMatch(/fs\.openSync\(staging, 'wx', 0o600\)/);
    expect(restore).not.toMatch(/\b(cp|tar|rsync|dd|sqlite3)\b/);
  });
});

// ---- restore must prove the backup is a SacaCuenta database compatible with this release ---------

const MIGRATIONS_DIR = join(root, 'migrations');
const FABRICATED_NAME = 'fabricated-name-must-never-be-echoed';
const FABRICATED_CHECKSUM = 'a'.repeat(64);
const FOREIGN_VALUE = 'FOREIGN-TABLE-VALUE-NOT-A-SECRET';

function withDatabase(file: string, work: (db: DatabaseSync) => void): void {
  const db = new DatabaseSync(file);
  try {
    db.exec('PRAGMA foreign_keys = OFF');
    work(db);
    db.exec('PRAGMA journal_mode = DELETE');
  } finally {
    db.close();
  }
}

/** A private mutable copy of a genuine backup (single file, DELETE mode). */
function mutableCopy(genuine: string): string {
  const file = join(temp('sacacuenta-p10t03-mut-'), 'backup.sqlite');
  copyFileSync(genuine, file);
  return file;
}

function independentlyHealthy(file: string): void {
  const db = new DatabaseSync(file, { readOnly: true });
  const rows = db.prepare('PRAGMA integrity_check').all();
  db.close();
  expect(rows.length === 1 && Object.values(rows[0] ?? {})[0] === 'ok').toBe(true); // a clean SQLite file: only the identity checks can refuse it
}

const genuineRow = (genuine: string, id: number): { id: number; name: string; checksum: string; applied_at: string } => {
  const db = new DatabaseSync(genuine, { readOnly: true });
  const row = db.prepare('SELECT id, name, checksum, applied_at FROM schema_migrations WHERE id = ?').get(id) as unknown as { id: number; name: string; checksum: string; applied_at: string };
  db.close();
  return row;
};

const genuineTableSql = (genuine: string): string => {
  const db = new DatabaseSync(genuine, { readOnly: true });
  const row = db.prepare("SELECT sql FROM sqlite_master WHERE name = 'schema_migrations'").get() as unknown as { sql: string };
  db.close();
  return row.sql;
};

/** Runs the REAL restore.sh and asserts the refusal contract: rc 1, safe message, nothing created or replaced. */
async function expectRefused(bad: string, message: RegExp, options: { existing?: boolean; extraArgs?: readonly string[] } = {}): Promise<void> {
  independentlyHealthy(bad);
  const target = options.existing === true ? await makeTarget() : temp('sacacuenta-p10t03-empty-');
  const live = join(target, DB_FILE);
  const hashBefore = existsSync(live) ? sha256File(live) : null;
  const dirBefore = snapshotDir(target);
  const out = await sh(RESTORE_SH, ['--data-dir', target, ...(options.extraArgs ?? []), bad]);
  expect(out.code, out.stdout + out.stderr).toBe(1);
  expect(out.stderr).toMatch(message);
  expect(out.stdout).toBe('');
  for (const secret of [CANARY, FABRICATED_NAME, FOREIGN_VALUE, FAKE_ENV_SECRET]) expect(out.stdout + out.stderr).not.toContain(secret);
  expect(existsSync(live) ? sha256File(live) : null).toBe(hashBefore);
  expect(snapshotDir(target)).toBe(dirBefore); // no database created, no staging or pre-restore file left
}

describe('restore.sh accepts only a SacaCuenta database compatible with this release (ARC-DB-2/3)', () => {
  it('the contract it checks is the real one: ten checksummed migration files and the exact schema_migrations table', async () => {
    const { backupFile } = await makeBackup();
    const files = discoverMigrations(MIGRATIONS_DIR);
    const db = new DatabaseSync(backupFile, { readOnly: true });
    const rows = db.prepare('SELECT id, name, checksum FROM schema_migrations ORDER BY id').all() as unknown as { id: number; name: string; checksum: string }[];
    db.close();
    expect(rows).toEqual(files.map((m) => ({ id: m.id, name: m.name, checksum: m.checksum })));
    expect(genuineTableSql(backupFile)).toMatch(/STRICT/);
  });

  it('REPRODUCTION: a healthy foreign SQLite file with a fabricated one-row schema_migrations and an unrelated table is refused (empty target)', async () => {
    const bad = join(temp('sacacuenta-p10t03-foreign-'), 'foreign.sqlite');
    const foreign = new DatabaseSync(bad);
    foreign.exec('PRAGMA journal_mode = DELETE');
    foreign.exec('CREATE TABLE schema_migrations (id, name, checksum, applied_at)');
    foreign.prepare('INSERT INTO schema_migrations VALUES (?, ?, ?, ?)').run(1, FABRICATED_NAME, FABRICATED_CHECKSUM, '2026-10-06T00:00:00.000Z');
    foreign.exec('CREATE TABLE unrelated_business (k TEXT, v TEXT)');
    for (let i = 0; i < 200; i += 1) foreign.prepare('INSERT INTO unrelated_business VALUES (?, ?)').run(`k${i}`, `${FOREIGN_VALUE}-${'z'.repeat(40)}`);
    foreign.close();
    await expectRefused(bad, /not a SacaCuenta database \(schema_migrations has an unexpected structure\)/);
    await expectRefused(bad, /not a SacaCuenta database/, { existing: true });
  });

  it('refuses a more careful imitation: the exact table definition with one invented row', async () => {
    const { backupFile } = await makeBackup();
    const bad = join(temp('sacacuenta-p10t03-foreign-'), 'foreign.sqlite');
    const foreign = new DatabaseSync(bad);
    foreign.exec('PRAGMA journal_mode = DELETE');
    foreign.exec(genuineTableSql(backupFile));
    foreign.prepare('INSERT INTO schema_migrations VALUES (?, ?, ?, ?)').run(1, FABRICATED_NAME, FABRICATED_CHECKSUM, '2026-10-06T00:00:00.000Z');
    foreign.exec('CREATE TABLE unrelated_business (k TEXT, v TEXT)');
    foreign.close();
    await expectRefused(bad, /different name/);
  });

  it('refuses real migration names/checksums copied into a foreign database: the SacaCuenta objects they promise are missing', async () => {
    const { backupFile } = await makeBackup();
    for (const rowCount of [1, 10]) {
      const bad = join(temp('sacacuenta-p10t03-foreign-'), 'foreign.sqlite');
      const foreign = new DatabaseSync(bad);
      foreign.exec('PRAGMA journal_mode = DELETE');
      foreign.exec(genuineTableSql(backupFile));
      for (let id = 1; id <= rowCount; id += 1) {
        const row = genuineRow(backupFile, id);
        foreign.prepare('INSERT INTO schema_migrations VALUES (?, ?, ?, ?)').run(row.id, row.name, row.checksum, row.applied_at);
      }
      foreign.exec('CREATE TABLE users (id TEXT, note TEXT)'); // a plausible name with the wrong definition
      foreign.prepare('INSERT INTO users VALUES (?, ?)').run('x', FOREIGN_VALUE);
      foreign.exec('CREATE TABLE unrelated_business (k TEXT, v TEXT)');
      for (let i = 0; i < 100; i += 1) foreign.prepare('INSERT INTO unrelated_business VALUES (?, ?)').run(`k${i}`, 'z'.repeat(60));
      foreign.close();
      await expectRefused(bad, /lacks or alters an object/);
    }
  });

  it('refuses a wrong checksum on a known migration id', async () => {
    const { backupFile } = await makeBackup();
    const bad = mutableCopy(backupFile);
    withDatabase(bad, (db) => db.prepare('UPDATE schema_migrations SET checksum = ? WHERE id = 4').run(FABRICATED_CHECKSUM));
    await expectRefused(bad, /checksum of a recorded migration does not match/);
    await expectRefused(bad, /checksum of a recorded migration does not match/, { existing: true });
  });

  it('refuses a wrong migration name, an unknown (future or invented) migration and an invalid record', async () => {
    const { backupFile } = await makeBackup();
    const renamed = mutableCopy(backupFile);
    withDatabase(renamed, (db) => db.prepare('UPDATE schema_migrations SET name = ? WHERE id = 2').run('renamed_migration'));
    await expectRefused(renamed, /different name/);

    const future = mutableCopy(backupFile);
    withDatabase(future, (db) => db.prepare('INSERT INTO schema_migrations SELECT MAX(id) + 1, ?, ?, ? FROM schema_migrations').run('future_feature', FABRICATED_CHECKSUM, '2026-10-06T00:00:00.000Z'));
    await expectRefused(future, /does not have/);

    const farFuture = mutableCopy(backupFile);
    withDatabase(farFuture, (db) => db.prepare('INSERT INTO schema_migrations VALUES (99999, ?, ?, ?)').run('far_future', FABRICATED_CHECKSUM, '2026-10-06T00:00:00.000Z'));
    await expectRefused(farFuture, /does not have/);
  });

  it('refuses an incomplete or inconsistent sequence (a missing intermediate migration)', async () => {
    const { backupFile } = await makeBackup();
    const gap = mutableCopy(backupFile);
    withDatabase(gap, (db) => db.exec('DELETE FROM schema_migrations WHERE id = 2'));
    await expectRefused(gap, /out of sequence/);

    const noRecords = mutableCopy(backupFile);
    withDatabase(noRecords, (db) => db.exec('DELETE FROM schema_migrations'));
    await expectRefused(noRecords, /records no migrations/);

    const startsLate = mutableCopy(backupFile);
    withDatabase(startsLate, (db) => db.exec('DELETE FROM schema_migrations WHERE id = 1'));
    await expectRefused(startsLate, /out of sequence/);
  });

  it('refuses a backup whose recorded migrations are intact but whose schema was altered', async () => {
    const { backupFile } = await makeBackup();
    const missingTable = mutableCopy(backupFile);
    withDatabase(missingTable, (db) => db.exec('DROP TABLE ad_clicks'));
    await expectRefused(missingTable, /lacks or alters an object/);

    const missingIndex = mutableCopy(backupFile);
    withDatabase(missingIndex, (db) => db.exec('DROP INDEX sessions_user_id_idx'));
    await expectRefused(missingIndex, /lacks or alters an object/);

    const missingTrigger = mutableCopy(backupFile);
    withDatabase(missingTrigger, (db) => db.exec('DROP TRIGGER rate_snapshots_no_update'));
    await expectRefused(missingTrigger, /lacks or alters an object/);
  });

  it('refuses a schema_migrations table that has the right rows but not the exact structure', async () => {
    const { backupFile } = await makeBackup();
    const bad = mutableCopy(backupFile);
    withDatabase(bad, (db) => {
      db.exec('CREATE TABLE schema_migrations_loose (id INTEGER PRIMARY KEY, name TEXT, checksum TEXT, applied_at TEXT)');
      db.exec('INSERT INTO schema_migrations_loose SELECT id, name, checksum, applied_at FROM schema_migrations');
      db.exec('DROP TABLE schema_migrations');
      db.exec('ALTER TABLE schema_migrations_loose RENAME TO schema_migrations');
    });
    await expectRefused(bad, /unexpected structure/);
  });

  it('accepts a genuine OLDER database (migrations 1-3 only) and the application then migrates it forward', async () => {
    const oldFiles = temp('sacacuenta-p10t03-migrations3-');
    for (const migration of discoverMigrations(MIGRATIONS_DIR).slice(0, 3)) copyFileSync(join(MIGRATIONS_DIR, `${String(migration.id).padStart(4, '0')}_${migration.name}.sql`), join(oldFiles, `${String(migration.id).padStart(4, '0')}_${migration.name}.sql`));
    const oldData = temp('sacacuenta-p10t03-old-');
    const db = openDatabase({ dataDir: oldData });
    expect(runMigrations(db, { migrationsDir: oldFiles, now: () => FIXED_NOW }).applied).toEqual([1, 2, 3]);
    db.close();
    closeDatabase();
    const made = await sh(BACKUP_SH, ['--data-dir', oldData, '--backup-dir', join(oldData, 'backups')]); // a genuine backup of an old release
    expect(made.code, made.stderr).toBe(0);

    const fresh = temp('sacacuenta-p10t03-fresh-');
    const restored = await sh(RESTORE_SH, ['--data-dir', fresh, publishedBackup(made.stdout)]);
    expect(restored.code, restored.stderr).toBe(0);
    expect(areMigrationsCurrent(fresh, { migrationsDir: MIGRATIONS_DIR })).toBe(false); // behind, not incompatible
    const reopened = openDatabase({ dataDir: fresh });
    expect(runMigrations(reopened, { migrationsDir: MIGRATIONS_DIR, now: () => FIXED_NOW }).applied).toEqual([4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20]);
    reopened.close();
    closeDatabase();
  });

  it('judges the backup against the migration files it is given: edited, truncated or unreadable sets are refused', async () => {
    const { backupFile } = await makeBackup();
    const edited = temp('sacacuenta-p10t03-migrations-edited-');
    for (const migration of discoverMigrations(MIGRATIONS_DIR)) {
      const name = `${String(migration.id).padStart(4, '0')}_${migration.name}.sql`;
      writeFileSync(join(edited, name), readFileSync(join(MIGRATIONS_DIR, name), 'utf8') + (migration.id === 3 ? '\n-- edited after it was applied\n' : ''));
    }
    await expectRefused(backupFile, /checksum of a recorded migration does not match/, { extraArgs: ['--migrations-dir', edited] });

    const nine = temp('sacacuenta-p10t03-migrations-nine-');
    for (const migration of discoverMigrations(MIGRATIONS_DIR).slice(0, 9)) {
      const name = `${String(migration.id).padStart(4, '0')}_${migration.name}.sql`;
      copyFileSync(join(MIGRATIONS_DIR, name), join(nine, name));
    }
    await expectRefused(backupFile, /does not have/, { extraArgs: ['--migrations-dir', nine] }); // a backup from a NEWER release than these files

    await expectRefused(backupFile, /migration files .* cannot be read/, { extraArgs: ['--migrations-dir', join(nine, 'missing')] });
    await expectRefused(backupFile, /migration files .* cannot be read/, { extraArgs: ['--migrations-dir', temp('sacacuenta-p10t03-migrations-empty-')] });
  });

  it('still restores a genuine backup (default migration files, and when run from another working directory)', async () => {
    const { backupFile } = await makeBackup();
    const fresh = temp('sacacuenta-p10t03-fresh-');
    const out = await sh(RESTORE_SH, ['--data-dir', fresh, backupFile]);
    expect(out.code, out.stderr).toBe(0);
    expect((await fingerprint(join(fresh, DB_FILE))).integrity).toEqual(['ok']);
    const elsewhere = temp('sacacuenta-p10t03-fresh-');
    const viaCwd = await new Promise<Outcome>((resolve) => {
      execFile('sh', [RESTORE_SH, '--data-dir', elsewhere, backupFile], { cwd: tmpdir(), env: scriptEnv() as NodeJS.ProcessEnv }, (error, stdout, stderr) => resolve({ code: error === null ? 0 : 1, stdout, stderr }));
    });
    expect(viaCwd.code, viaCwd.stderr).toBe(0);
  });
});

const dockerImage = process.env['SACACUENTA_BACKUP_DOCKER_IMAGE'];

describe.skipIf(dockerImage === undefined || dockerImage === '')('Docker rehearsal: backup, destroy volume, restore (set SACACUENTA_BACKUP_DOCKER_IMAGE)', () => {
  const prefix = `sacacuenta-p10t03-${new Date().toISOString().replace(/\D/g, '').slice(0, 14)}-${process.pid}`;
  const names = { data1: `${prefix}-data1`, data2: `${prefix}-data2`, backups: `${prefix}-bk`, app1: `${prefix}-app1`, app2: `${prefix}-app2` };
  const image = dockerImage ?? '';
  const docker = (args: readonly string[]): Promise<Outcome> => run('docker', args, { PATH: process.env['PATH'] ?? '', HOME: process.env['HOME'] ?? '/', COOKIE_SECRET: FAKE_ENV_SECRET });
  const hardening = ['--read-only', '--tmpfs', '/tmp', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges'];
  const mounts = (data: string): string[] => ['-v', `${data}:/data`, '-v', `${names.backups}:/backups`, '-v', `${join(root, 'scripts')}:/ops:ro`];
  const appArgs = (name: string, data: string): string[] => ['run', '-d', '--name', name, ...hardening, '-e', 'COOKIE_SECRET', '-e', 'RATE_PROVIDER=manual', ...mounts(data), image];
  const exec = (name: string, args: readonly string[]): Promise<Outcome> => docker(['exec', name, ...args]);

  async function waitReady(name: string): Promise<void> {
    const probe = "fetch('http://127.0.0.1:3000/ready').then((r)=>process.exit(r.status===200?0:1),()=>process.exit(1))";
    const deadline = Date.now() + 90_000;
    for (;;) {
      const out = await exec(name, ['node', '-e', probe]);
      if (out.code === 0) return;
      if (Date.now() > deadline) throw new Error(`${name} did not become ready: ${(await docker(['logs', '--tail', '20', name])).stdout}`);
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }

  it('backs up the live app, loses the data volume, restores into a new volume and the data is intact', async () => {
    try {
      // 1-2. new volumes, application started (it applies the migrations and serves /ready)
      for (const volume of [names.data1, names.data2, names.backups]) expect((await docker(['volume', 'create', volume])).code).toBe(0);
      // the preserved backup storage must be writable by the runtime user (UID 10001); a one-off root step prepares it
      const prep = await docker(['run', '--rm', '-u', '0', '--entrypoint', 'sh', '-v', `${names.backups}:/backups`, image, '-c', 'chown 10001:10001 /backups && chmod 700 /backups']);
      expect(prep.code, prep.stderr).toBe(0);
      const started = await docker(appArgs(names.app1, names.data1));
      expect(started.code, started.stderr).toBe(0);
      await waitReady(names.app1);

      // 3. synthetic data through a second connection of the running application's database
      const populated = await exec(names.app1, ['node', '-e', POPULATE_SRC, '/data/sacacuenta.sqlite']);
      expect(populated.code, populated.stderr).toBe(0);
      const before = JSON.parse((await exec(names.app1, ['node', '-e', FINGERPRINT_SRC, '/data/sacacuenta.sqlite'])).stdout) as Fingerprint;
      expect(before.integrity).toEqual(['ok']);
      expect(before.journalMode).toBe('wal');
      expect((before['users'] as { count: number }).count).toBe(25);
      expect((before['rate_snapshots'] as { count: number }).count).toBe(40);

      // 4. online backup of the RUNNING application into the preserved volume, as the runtime user
      const taken = await exec(names.app1, ['sh', '/ops/backup.sh', '--backup-dir', '/backups']);
      expect(taken.code, taken.stderr).toBe(0);
      expect(taken.stdout).toContain('integrity_check: ok');
      const backupInContainer = publishedBackup(taken.stdout);
      expect(backupInContainer.startsWith('/backups/sacacuenta-')).toBe(true);
      const afterBackup = JSON.parse((await exec(names.app1, ['node', '-e', FINGERPRINT_SRC, '/data/sacacuenta.sqlite'])).stdout) as Fingerprint;
      expect(afterBackup).toEqual(before); // the application was idle: the reference did not move during the backup

      // 4b. restoring over the volume of a RUNNING application is refused (rc 3), nothing changes
      const refused = await docker(['run', '--rm', '--entrypoint', 'sh', ...hardening, ...mounts(names.data1), image, '/ops/restore.sh', backupInContainer]);
      expect(refused.code).toBe(3);
      expect(refused.stderr).toContain('in use');

      // 5-6. stop the container and DESTROY the original data volume
      expect((await docker(['rm', '-f', names.app1])).code).toBe(0);
      expect((await docker(['volume', 'rm', names.data1])).code).toBe(0);

      // 7-8. restore into the NEW (empty) volume, as the runtime user
      const restored = await docker(['run', '--rm', '--entrypoint', 'sh', ...hardening, '-v', `${names.data2}:/data`, '-v', `${names.backups}:/backups:ro`, '-v', `${join(root, 'scripts')}:/ops:ro`, image, '/ops/restore.sh', backupInContainer]);
      expect(restored.code, restored.stderr).toBe(0);
      expect(restored.stdout).toContain('integrity_check: ok');

      // data is intact BEFORE the application touches the restored database
      const direct = await docker(['run', '--rm', '--entrypoint', 'node', ...hardening, '-v', `${names.data2}:/data`, image, '-e', FINGERPRINT_SRC, '/data/sacacuenta.sqlite']);
      expect(direct.code, direct.stderr).toBe(0);
      const restoredPrint = JSON.parse(direct.stdout) as Fingerprint;
      expect(restoredPrint.integrity).toEqual(['ok']);
      expect({ ...restoredPrint, journalMode: '' }).toEqual({ ...before, journalMode: '' });

      // 9-11. start the application on the new volume: ready, WAL back on, same data, still healthy
      const second = await docker(appArgs(names.app2, names.data2));
      expect(second.code, second.stderr).toBe(0);
      await waitReady(names.app2);
      const owner = await exec(names.app2, ['sh', '-c', 'stat -c "%u:%g" /data/sacacuenta.sqlite']);
      expect(owner.stdout.trim()).toBe('10001:10001');
      const after = JSON.parse((await exec(names.app2, ['node', '-e', FINGERPRINT_SRC, '/data/sacacuenta.sqlite'])).stdout) as Fingerprint;
      expect(after.integrity).toEqual(['ok']);
      expect(after.journalMode).toBe('wal');
      for (const table of Object.keys(before).filter((k) => !['integrity', 'journalMode'].includes(k))) expect(after[table]).toEqual(before[table]);
    } finally {
      for (const name of [names.app1, names.app2]) await docker(['rm', '-f', name]);
      for (const volume of [names.data1, names.data2, names.backups]) await docker(['volume', 'rm', '-f', volume]);
      const left = (await docker(['ps', '-a', '--filter', `name=${prefix}`, '--format', '{{.Names}}'])).stdout + (await docker(['volume', 'ls', '--filter', `name=${prefix}`, '--format', '{{.Name}}'])).stdout;
      expect(left.trim()).toBe('');
    }
  }, 300_000);
});
