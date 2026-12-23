/** Author: Roberto Martin — www.getconnection.us */
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { closeDatabase, openDatabase } from '../../src/server/db/connection';
import { areMigrationsCurrent, discoverMigrations, MigrationError, runMigrations } from '../../src/server/db/migrate';

/**
 * Upgrade / restart persistence and migration safety.
 *
 * Contracts verified: ARC-DOCKER-4 (state survives replacement of the container by the same or a newer image on the same
 * /data volume), ARC-DB-2 (forward-only numbered migrations applied once at startup, tracked in schema_migrations,
 * checksum mismatch refuses to start), ARC-DB-3 (an accepted migration is never edited), ARC-DB-6 (the rollback path uses
 * the verified online backup and the verified restore), ARC-DOCKER-7 (no `latest`, nothing is published).
 *
 * Two layers, both deterministic (no sleeps as assertions, no randomness, no timestamps compared except the injected clock):
 *   1. always: the migration rules with the REAL migration files and the REAL runner (an "older release" is the same
 *      directory without its newest files), the REAL backup.sh / restore.sh, and static contracts of upgrade-check.sh and
 *      UPGRADES.md;
 *   2. with Docker (set SACACUENTA_UPGRADE_NEW_IMAGE to a local image, N+1): the canonical `bash scripts/upgrade-check.sh <old> <new>`
 *      rehearsal itself, plus its refusals.
 */

const root = fileURLToPath(new URL('../..', import.meta.url));
const UPGRADE_SH = join(root, 'scripts', 'upgrade-check.sh');
const BACKUP_SH = join(root, 'scripts', 'backup.sh');
const RESTORE_SH = join(root, 'scripts', 'restore.sh');
const UPGRADES_MD = join(root, 'docs', 'operations', 'UPGRADES.md');
const MIGRATIONS_DIR = join(root, 'migrations');
const DB_FILE = 'sacacuenta.sqlite';
const FIXED_NOW = new Date('2026-10-06T12:00:00.000Z');
const LATER_NOW = new Date('2026-10-06T13:30:00.000Z');

const scriptEnv = (): Record<string, string> => ({
  PATH: `${dirname(process.execPath)}${delimiter}${process.env['PATH'] ?? ''}`,
  HOME: process.env['HOME'] ?? '/',
});

interface Outcome {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

function run(file: string, args: readonly string[], env: Record<string, string> = scriptEnv(), timeout = 120_000): Promise<Outcome> {
  return new Promise((resolve) => {
    execFile(file, [...args], { env: env as NodeJS.ProcessEnv, maxBuffer: 8 << 20, timeout }, (error, stdout, stderr) => {
      const code = error === null ? 0 : typeof error.code === 'number' ? error.code : 1;
      resolve({ code, stdout, stderr });
    });
  });
}

const sh = (script: string, args: readonly string[]): Promise<Outcome> => run('sh', [script, ...args]);

const temps: string[] = [];
afterEach(() => {
  closeDatabase();
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function temp(name = 'sacacuenta-p10t04-'): string {
  const dir = mkdtempSync(join(tmpdir(), name));
  temps.push(dir);
  return dir;
}

const sha256File = (file: string): string => createHash('sha256').update(readFileSync(file)).digest('hex');
const listing = (dir: string): string => JSON.stringify(readdirSync(dir).sort().map((name) => [name, statSync(join(dir, name)).size]));

/** `schema_migrations` exactly as stored (the evidence of "applied once": ids, names, checksums AND applied_at). */
function recorded(dataDir: string): string[][] {
  const db = new DatabaseSync(join(dataDir, DB_FILE), { readOnly: true });
  try {
    return db.prepare('SELECT id, name, checksum, applied_at FROM schema_migrations ORDER BY id').all().map((r) => [String(r['id']), String(r['name']), String(r['checksum']), String(r['applied_at'])]);
  } finally {
    db.close();
  }
}

const realMigrations = discoverMigrations(MIGRATIONS_DIR);
const TOTAL = realMigrations.length;
const OLD_COUNT = TOTAL - 1; // the "previous release" lacks the newest migration

/** An older release: the real migration files without the newest `TOTAL - OLD_COUNT` ones, copied byte for byte. */
function olderRelease(): string {
  const dir = temp('sacacuenta-p10t04-older-');
  for (const migration of realMigrations.slice(0, OLD_COUNT)) copyFileSync(join(MIGRATIONS_DIR, migration.fileName), join(dir, migration.fileName));
  return dir;
}

/** A data directory migrated by the older release only, with deterministic rows. */
function databaseAtOlderRelease(olderDir: string): string {
  const dataDir = temp('sacacuenta-p10t04-data-');
  const db = openDatabase({ dataDir });
  runMigrations(db, { migrationsDir: olderDir, now: () => FIXED_NOW });
  db.close();
  closeDatabase();
  const raw = new DatabaseSync(join(dataDir, DB_FILE));
  const T = '2026-09-21T20:00:00.000Z';
  for (let i = 1; i <= 5; i += 1) {
    raw.prepare('INSERT INTO users (id, created_at, last_seen_at, status) VALUES (?, ?, ?, ?)').run(`00000000-0000-4000-8000-${i.toString(16).padStart(12, '0')}`, T, T, 'ACTIVE');
  }
  raw.close();
  return dataDir;
}

function upgradeTo(dataDir: string, migrationsDir: string, now: Date): readonly number[] {
  const db = openDatabase({ dataDir });
  try {
    return runMigrations(db, { migrationsDir, now: () => now }).applied;
  } finally {
    db.close();
    closeDatabase();
  }
}

function rowsOf(dataDir: string): string {
  const db = new DatabaseSync(join(dataDir, DB_FILE), { readOnly: true });
  try {
    return JSON.stringify(db.prepare('SELECT * FROM users ORDER BY rowid').all());
  } finally {
    db.close();
  }
}

describe('Migration safety with the real runner and real migration files (ARC-DB-2, ARC-DB-3)', () => {
  it('the previous release is a strict, unchanged prefix of the current migration set', () => {
    expect(TOTAL).toBeGreaterThanOrEqual(2);
    const older = discoverMigrations(olderRelease());
    expect(older).toHaveLength(OLD_COUNT);
    expect(older.map((m) => [m.id, m.name, m.checksum])).toEqual(realMigrations.slice(0, OLD_COUNT).map((m) => [m.id, m.name, m.checksum]));
  });

  it('ARC-DB-2: upgrading applies exactly the missing migrations once; a second start applies nothing and rewrites no row', () => {
    const older = olderRelease();
    const dataDir = databaseAtOlderRelease(older);
    const before = recorded(dataDir);
    expect(before).toHaveLength(OLD_COUNT);
    const usersBefore = rowsOf(dataDir);

    expect(upgradeTo(dataDir, MIGRATIONS_DIR, LATER_NOW)).toEqual(realMigrations.slice(OLD_COUNT).map((m) => m.id));
    const after = recorded(dataDir);
    expect(after).toHaveLength(TOTAL);
    expect(after.slice(0, OLD_COUNT)).toEqual(before); // identical: id, name, checksum and applied_at
    expect(after.slice(OLD_COUNT).map((r) => r[3])).toEqual(realMigrations.slice(OLD_COUNT).map(() => LATER_NOW.toISOString()));
    expect(after.map((r) => r[0])).toEqual(realMigrations.map((m) => String(m.id)));
    expect(rowsOf(dataDir)).toBe(usersBefore);
    expect(areMigrationsCurrent(dataDir, { migrationsDir: MIGRATIONS_DIR })).toBe(true);
    closeDatabase();

    // restart of the new release: nothing to apply, nothing rewritten
    expect(upgradeTo(dataDir, MIGRATIONS_DIR, new Date('2026-10-06T15:00:00.000Z'))).toEqual([]);
    expect(recorded(dataDir)).toEqual(after);
    expect(rowsOf(dataDir)).toBe(usersBefore);
  });

  it('ARC-DB-2: the older release REFUSES a database already migrated by the newer one (UNKNOWN_APPLIED) and changes nothing', () => {
    const older = olderRelease();
    const dataDir = databaseAtOlderRelease(older);
    upgradeTo(dataDir, MIGRATIONS_DIR, LATER_NOW);
    const migrated = recorded(dataDir);
    const users = rowsOf(dataDir);

    const db = openDatabase({ dataDir });
    let caught: unknown;
    try {
      runMigrations(db, { migrationsDir: older });
    } catch (error) {
      caught = error;
    }
    db.close();
    closeDatabase();
    expect(caught).toBeInstanceOf(MigrationError);
    expect((caught as MigrationError).code).toBe('UNKNOWN_APPLIED');
    expect((caught as MigrationError).message).toContain('is not in the migration set');
    // readiness of the older release is false, and the database is exactly as the newer release left it
    expect(areMigrationsCurrent(dataDir, { migrationsDir: older })).toBe(false);
    closeDatabase();
    expect(recorded(dataDir)).toEqual(migrated);
    expect(rowsOf(dataDir)).toBe(users);
  });

  it('ARC-DB-3: an applied migration that was edited afterwards refuses the start (CHECKSUM_MISMATCH) and nothing is rewritten', () => {
    const dataDir = databaseAtOlderRelease(olderRelease());
    const edited = temp('sacacuenta-p10t04-edited-');
    for (const migration of realMigrations) {
      const body = readFileSync(join(MIGRATIONS_DIR, migration.fileName), 'utf8');
      writeFileSync(join(edited, migration.fileName), migration.id === 1 ? `${body}\n-- edited after it was applied\n` : body);
    }
    const before = recorded(dataDir);
    const db = openDatabase({ dataDir });
    let caught: unknown;
    try {
      runMigrations(db, { migrationsDir: edited });
    } catch (error) {
      caught = error;
    }
    db.close();
    closeDatabase();
    expect((caught as MigrationError).code).toBe('CHECKSUM_MISMATCH');
    expect(recorded(dataDir)).toEqual(before);
  });

  it('ARC-DB-2: the supported rollback is backup -> upgrade -> restore -> older release; afterwards the upgrade can be done again', async () => {
    const older = olderRelease();
    const dataDir = databaseAtOlderRelease(older);
    const original = recorded(dataDir);
    const usersBefore = rowsOf(dataDir);

    // 1. mandatory pre-upgrade backup, made with the accepted online backup
    const backupDir = temp('sacacuenta-p10t04-backups-');
    const made = await sh(BACKUP_SH, ['--data-dir', dataDir, '--backup-dir', join(backupDir, 'b')]);
    expect(made.code, made.stderr).toBe(0);
    const backupFile = /^backup: (.+)$/m.exec(made.stdout)?.[1] ?? '';
    expect(existsSync(backupFile)).toBe(true);

    // 2. upgrade
    upgradeTo(dataDir, MIGRATIONS_DIR, LATER_NOW);
    expect(recorded(dataDir)).toHaveLength(TOTAL);

    // 3. the unsafe way back is not available: the older release refuses the migrated database (previous test), so restore:
    const restored = await sh(RESTORE_SH, ['--data-dir', dataDir, '--migrations-dir', older, backupFile]);
    expect(restored.code, restored.stderr).toBe(0);
    expect(restored.stdout).toContain('integrity_check: ok');
    expect(readdirSync(dataDir).filter((n) => n.startsWith(`${DB_FILE}.pre-restore-`))).toHaveLength(1); // the migrated database is kept

    // 4. the older release runs on the restored database: current, nothing to apply, data and schema_migrations as before the upgrade
    expect(recorded(dataDir)).toEqual(original);
    expect(rowsOf(dataDir)).toBe(usersBefore);
    expect(areMigrationsCurrent(dataDir, { migrationsDir: older })).toBe(true);
    closeDatabase();
    expect(upgradeTo(dataDir, older, new Date('2026-10-06T16:00:00.000Z'))).toEqual([]);

    // 5. rolling forward again later still works and applies the missing migration(s) once
    expect(upgradeTo(dataDir, MIGRATIONS_DIR, new Date('2026-10-06T17:00:00.000Z'))).toEqual(realMigrations.slice(OLD_COUNT).map((m) => m.id));
    expect(recorded(dataDir).slice(0, OLD_COUNT)).toEqual(original);
  });

  it('a truncated backup, or one that records the newer schema, is refused by the rollback and leaves the migrated database untouched (ARC-DB-2, ARC-DB-6)', async () => {
    const older = olderRelease();
    const dataDir = databaseAtOlderRelease(older);
    upgradeTo(dataDir, MIGRATIONS_DIR, LATER_NOW); // closed again: the database is one self-contained file
    const live = join(dataDir, DB_FILE);
    const hash = sha256File(live);
    const dirBefore = listing(dataDir);
    const offered = temp('sacacuenta-p10t04-offered-');

    const truncated = join(offered, 'truncated.sqlite');
    copyFileSync(live, truncated);
    truncateSync(truncated, 3000);
    const refused = await sh(RESTORE_SH, ['--data-dir', dataDir, '--migrations-dir', older, truncated]);
    expect(refused.code).toBe(1);
    expect(sha256File(live)).toBe(hash);
    expect(listing(dataDir)).toBe(dirBefore);

    // a backup of the NEWER schema offered to the older release is refused as well (it records a migration the older release lacks)
    const newer = join(offered, 'newer.sqlite');
    copyFileSync(live, newer);
    const refusedNewer = await sh(RESTORE_SH, ['--data-dir', dataDir, '--migrations-dir', older, newer]);
    expect(refusedNewer.code).toBe(1);
    expect(refusedNewer.stderr).toContain('does not have');
    expect(sha256File(live)).toBe(hash);
    expect(listing(dataDir)).toBe(dirBefore);
  });
});

describe('scripts/upgrade-check.sh and docs/operations/UPGRADES.md contracts (ARC-DOCKER-4, ARC-DOCKER-7, ARC-DB-6)', () => {
  const script = readFileSync(UPGRADE_SH, 'utf8');
  const code = script.replace(/^\s*#.*$/gm, '');

  it('is a bash script with the attribution header, strict mode and a cleanup trap that removes only its own objects', () => {
    expect(script.startsWith('#!/usr/bin/env bash\n# Author: Roberto Martin — www.getconnection.us')).toBe(true);
    expect(code).toContain('set -Eeuo pipefail');
    expect(code).toMatch(/trap cleanup EXIT/);
    expect(code).toMatch(/PREFIX="sacacuenta-p10t04-/);
    expect(code).not.toMatch(/\beval\b/);
    // every removal is scoped to this invocation's prefix, its volumes or the baseline it built itself
    expect(code).not.toMatch(/docker (system|volume|image|container) prune/);
    expect(code).not.toMatch(/docker rm -f \$\(/);
  });

  it('never publishes, logs in, tags Git or pulls: no registry or Git tag command anywhere (ARC-DOCKER-7)', () => {
    expect(code).not.toMatch(/docker\s+(push|login|logout|pull|tag)\b/);
    expect(code).not.toMatch(/git\s+(tag|push|commit|checkout|reset|clean)\b/);
    for (const line of code.split('\n').filter((l) => l.includes(':latest'))) expect(line).toMatch(/!= \*:latest|never :latest/); // only the rule and the messages that REFUSE it
  });

  it('uses the accepted backup and restore scripts (no raw copy of a database) and requires the backup before the upgrade (ARC-DB-6)', () => {
    expect(code).toContain('/ops/backup.sh');
    expect(code).toContain('/ops/restore.sh');
    expect(code).not.toMatch(/\b(cp|rsync|tar -c|dd|sqlite3)\b[^\n]*sqlite/);
    const backupAt = code.indexOf('backup.sh --backup-dir');
    const upgradeAt = code.indexOf('start_app "$app_new"');
    expect(backupAt).toBeGreaterThan(0);
    expect(upgradeAt).toBeGreaterThan(backupAt);
    expect(code).toMatch(/the upgrade is not started/);
  });

  it('rejects bad usage before touching Docker: no arguments, one argument, identical tags, :latest and untagged references', async () => {
    for (const args of [[], ['only-one:1.0.0'], ['a:1', 'a:1'], ['a:latest', 'b:1'], ['a:1', 'b:latest'], ['a', 'b:1'], ['a:1', 'b'], ['a:1', 'b:1', 'c:1'], ['-bad:1', 'b:1']]) {
      const out = await run('bash', [UPGRADE_SH, ...args]);
      expect(out.code, `${args.join(' ')} -> ${out.stderr}`).toBe(2);
      expect(out.stderr).toContain('usage: bash scripts/upgrade-check.sh <oldTag> <newTag>');
      expect(out.stdout).toBe(''); // usage errors create and touch nothing: no trap, no Docker call
    }
  });

  it('bash -n accepts it', async () => {
    const out = await run('bash', ['-n', UPGRADE_SH]);
    expect(out.code, out.stderr).toBe(0);
  });

  it('UPGRADES.md documents preparation, the mandatory backup, the upgrade, validation, migrations, why a direct downgrade is forbidden, the rollback and the abort rule', () => {
    const doc = readFileSync(UPGRADES_MD, 'utf8');
    expect(doc.startsWith('# Upgrades')).toBe(true);
    for (const heading of [/^## Preparation/m, /^## Mandatory backup/m, /^## Upgrade/m, /^## Verify/m, /^## Migrations/m, /^## Why a direct downgrade is refused/m, /^## Rollback/m, /^## Success or abort/m, /^## Rehearsal/m]) {
      expect(doc).toMatch(heading);
    }
    for (const needle of [
      'bash scripts/upgrade-check.sh',
      'scripts/backup.sh',
      'scripts/restore.sh',
      'forward-only',
      'not in the migration set',
      'ARC-DOCKER-4',
      'ARC-DB-2',
      'ARC-DB-3',
    ]) {
      expect(doc).toContain(needle);
    }
    expect(doc).toMatch(/rollback is not running the old image against the migrated database/i);
    expect(doc).not.toMatch(/blue[ /-]?green|multi-instance|horizontal scal/i); // out of scope
  });
});

// ---- the canonical Docker rehearsal ---------------------------------------------------------------------------------

const newImage = process.env['SACACUENTA_UPGRADE_NEW_IMAGE'];

describe.skipIf(newImage === undefined || newImage === '')('Docker rehearsal: bash scripts/upgrade-check.sh <oldTag> <newTag> (set SACACUENTA_UPGRADE_NEW_IMAGE)', () => {
  const image = newImage ?? '';
  const dockerEnv = (): Record<string, string> => ({ ...scriptEnv(), TMPDIR: process.env['TMPDIR'] ?? '/tmp' });
  const leftovers = async (): Promise<string> => {
    const containers = await run('docker', ['ps', '-a', '--filter', 'name=sacacuenta-p10t04-', '--format', '{{.Names}}'], dockerEnv());
    const volumes = await run('docker', ['volume', 'ls', '--filter', 'name=sacacuenta-p10t04-', '--format', '{{.Name}}'], dockerEnv());
    return `${containers.stdout}${volumes.stdout}`.trim();
  };

  it('upgrades N to N+1 on one volume and rolls back by restore: every assertion of the script passes (rc 0) and nothing is left behind', async () => {
    const before = await leftovers();
    const oldTag = `sacacuenta-p10t04-test-baseline:t${process.pid}`;
    const out = await run('bash', [UPGRADE_SH, oldTag, image], dockerEnv(), 840_000);
    expect(out.code, `${out.stdout}\n${out.stderr}`).toBe(0);
    for (const marker of [
      /PASS: \S+ ships \d+ migrations; \S+ ships the same \d+ unchanged plus \d+ new \(ARC-DB-2, ARC-DB-3\)/,
      /PASS: restart of N: rows, identity cookie and the recorded migrations are unchanged \(ARC-DOCKER-4\)/,
      /PASS: mandatory pre-upgrade backup sacacuenta-\d{8}T\d{9}Z\.sqlite \(online, integrity ok\) equals the live data of N/,
      /PASS: N\+1 sees every table of N with identical row counts and content hashes \(ARC-DOCKER-4\)/,
      /PASS: N\+1 applied exactly the \d+ missing migration\(s\) once; the \d+ earlier rows are byte-identical \(ARC-DB-2\)/,
      /PASS: the identity cookie created under N resolves to the same stored user under N\+1, with no new cookie issued/,
      /PASS: restart of N\+1 applied no migration again; data and identity are unchanged/,
      /PASS: N against the migrated database refused to start \(exit [1-9]\d*: schema_migrations records a migration that is not in its migration set\) and changed nothing/,
      /PASS: scripts\/restore\.sh \(from N\) verified and restored the pre-upgrade backup; the migrated database was kept aside/,
      /PASS: N runs again on the restored database: ready, data and schema_migrations are the pre-upgrade ones, the identity cookie is valid/,
      /^RESULT: PASS \(/m,
      /PASS: cleanup removed every container, volume, baseline image and build directory created by this invocation/,
    ]) {
      expect(out.stdout).toMatch(marker);
    }
    expect(out.stdout).not.toContain('test-only-not-a-secret'); // the cookie secret and the identity cookie are never printed
    expect(await leftovers()).toBe(before);
    expect((await run('docker', ['image', 'inspect', oldTag], dockerEnv())).code).not.toBe(0); // the baseline it built is gone
  }, 900_000);

  it('refuses a pair with no schema change between N and N+1 and a missing N+1, and cleans up', async () => {
    const before = await leftovers();
    const alias = `sacacuenta-p10t04-test-same:t${process.pid}`;
    expect((await run('docker', ['tag', image, alias], dockerEnv())).code).toBe(0); // a local, ephemeral image alias (not a Git tag, not published)
    try {
      const same = await run('bash', [UPGRADE_SH, alias, image], dockerEnv(), 300_000);
      expect(same.code, same.stdout).toBe(1);
      expect(same.stderr).toContain('there is no schema change to upgrade across');
      expect(same.stdout).not.toContain('RESULT: PASS');
      const missing = await run('bash', [UPGRADE_SH, alias, `sacacuenta-p10t04-test-missing:t${process.pid}`], dockerEnv(), 300_000);
      expect(missing.code).toBe(1);
      expect(missing.stderr).toContain('does not exist locally');
    } finally {
      await run('docker', ['image', 'rm', alias], dockerEnv());
    }
    expect(await leftovers()).toBe(before);
  }, 600_000);
});
