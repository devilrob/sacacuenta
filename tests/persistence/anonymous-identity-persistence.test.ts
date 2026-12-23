/** Author: Roberto Martin — www.getconnection.us */
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { assertOwner, OwnershipError } from '../../src/domain/identity/ownership';
import { closeDatabase, openDatabase } from '../../src/server/db';
import { runMigrations } from '../../src/server/db/migrate';
import { createIdentityRepository } from '../../src/server/db/identity-repository';
import { getOrCreateSession } from '../../src/server/identity/http';
import { createRenewableIdentityService } from '../../src/server/identity/service';
import { FakeClock, T0, seededIds, seededRandom } from '../identity/support';

/**
 * Persistence and isolation proof (ARC-ID-3/5/6/12/13, ARC-DOCKER-4): the real managed SQLite database is
 * closed and reopened on the same DATA_DIR. Tokens remain test-local and are never rendered in failure messages.
 */

const dirs: string[] = [];
afterEach(() => {
  closeDatabase();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function dataDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'sacacuenta-persistence-'));
  dirs.push(dir);
  return dir;
}

function service(dir: string, seed: string, clock: FakeClock) {
  const db = openDatabase({ dataDir: dir });
  runMigrations(db);
  return createRenewableIdentityService({ repository: createIdentityRepository(db), clock, random: seededRandom(seed), ids: seededIds(seed) });
}

function rawDatabaseContains(dbPath: string, value: string): boolean {
  const files = [dbPath, `${dbPath}-wal`].filter(existsSync);
  return Buffer.concat(files.map((file) => readFileSync(file))).includes(Buffer.from(value));
}

describe('anonymous identity restart and isolation', () => {
  it('preserves A and B server-side identities over restart, rejects forged material, and persists only token hashes', async () => {
    const dir = dataDir();
    const clock = new FakeClock(T0);
    const beforeRestart = service(dir, 'before-restart', clock);
    const a = await beforeRestart.createAnonymousUser();
    const b = await beforeRestart.createAnonymousUser();

    // Two independently created anonymous users are separate ownership boundaries before restart.
    expect(a.userId).not.toBe(b.userId);
    expect(a.token).not.toBe(b.token);
    expect(await beforeRestart.resolveSession(a.token)).toEqual({ userId: a.userId });
    expect(await beforeRestart.resolveSession(b.token)).toEqual({ userId: b.userId });
    expect(() => assertOwner(a.userId, a.userId)).not.toThrow();
    expect(() => assertOwner(a.userId, b.userId)).toThrow(OwnershipError);

    // This is the process boundary: close the manager, then reopen and rerun the real migration runner on the same DATA_DIR.
    closeDatabase();
    const afterRestart = service(dir, 'after-restart', clock);
    expect(await afterRestart.resolveSession(a.token)).toEqual({ userId: a.userId });
    expect(await afterRestart.resolveSession(b.token)).toEqual({ userId: b.userId });

    // A well-formed altered token never impersonates/adopts A or B; the existing valid token remains A's only continuity key.
    const altered = `${a.token.slice(0, 42)}${a.token.endsWith('A') ? 'B' : 'A'}`;
    expect(await afterRestart.resolveSession(altered)).toBeNull();
    const replacement = await getOrCreateSession(new Request('http://localhost:3000/api/session', { headers: { cookie: `sc_session=${altered}` } }), {
      identity: afterRestart,
      trustProxy: false,
    });
    expect(replacement.outcome).toBe('created');
    expect(replacement.userId).not.toBe(a.userId);
    expect(replacement.userId).not.toBe(b.userId);
    expect(await afterRestart.resolveSession(a.token)).toEqual({ userId: a.userId });
    expect(await afterRestart.resolveSession(b.token)).toEqual({ userId: b.userId });

    // The persisted artifact contains each authoritative SHA-256 digest and neither plaintext bearer token.
    closeDatabase();
    const dbPath = join(dir, 'sacacuenta.sqlite');
    for (const token of [a.token, b.token]) {
      expect(rawDatabaseContains(dbPath, token)).toBe(false);
      expect(rawDatabaseContains(dbPath, createHash('sha256').update(token, 'ascii').digest('hex'))).toBe(true);
    }
  });
});
