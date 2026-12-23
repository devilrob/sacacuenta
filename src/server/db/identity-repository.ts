/** Author: Roberto Martin — www.getconnection.us */
import type { IdentityRepository, LiveSession } from '../../domain/identity';
import { migrationExecutor, type Database, type SqlRow } from './connection';

/**
 * SQLite adapter of the `IdentityRepository` port over the accepted identity schema (ARC-ENT-2, ARC-ENT-3,
 * ARC-DB-4). It runs on the ONE managed connection through the DB layer's internal executor, exactly like the migration
 * runner: no second connection, no raw driver handle, no SQL outside `src/server/db`. Only data manipulation here; the
 * schema belongs to `migrations/0001_identity.sql`.
 *
 * Lookups are by equality on the unique `token_hash` (ARC-ID-12); nothing is loaded and compared in memory, and the
 * plaintext token never reaches this module. Store failures are thrown as they are (a `DatabaseError` or the driver's
 * error): they are never reported as "unknown session".
 */
/**
 * The identity repository plus the sliding-renewal persistence (ARC-ID-11). Declared here, structurally, so the domain
 * port stays unchanged.
 */
export type RenewableIdentityRepository = IdentityRepository & {
  /**
   * Sets `expires_at = newExpiresAt` for the live session with this token hash iff it is not revoked, not expired at `now`,
   * its user is ACTIVE and `expires_at <= renewBefore` (at least 24 h since the last renewal). The guard is evaluated by the
   * UPDATE itself, so a stale or concurrent renewal can never shorten `expires_at` (new expiry > any value that passes the
   * guard). Returns whether a row was renewed. It never touches `last_seen_at`.
   */
  renewSession(tokenHash: string, now: string, renewBefore: string, newExpiresAt: string): boolean;
};

export function createIdentityRepository(db: Database): RenewableIdentityRepository {
  const sql = migrationExecutor(db);

  return {
    createUserWithSession(identity) {
      sql.transaction(() => {
        sql.run("INSERT INTO users (id, created_at, last_seen_at, status) VALUES (?, ?, ?, 'ACTIVE')", identity.userId, identity.createdAt, identity.createdAt);
        sql.run(
          'INSERT INTO sessions (id, user_id, token_hash, created_at, last_seen_at, expires_at, revoked_at) VALUES (?, ?, ?, ?, ?, ?, NULL)',
          identity.sessionId,
          identity.userId,
          identity.tokenHash,
          identity.createdAt,
          identity.createdAt,
          identity.expiresAt,
        );
      });
    },

    findLiveSession(tokenHash, now) {
      const rows = sql.all(
        `SELECT s.id AS session_id, s.user_id AS user_id, s.last_seen_at AS session_last_seen_at, u.last_seen_at AS user_last_seen_at
           FROM sessions s JOIN users u ON u.id = s.user_id
          WHERE s.token_hash = ? AND s.revoked_at IS NULL AND s.expires_at > ? AND u.status = 'ACTIVE'`,
        tokenHash,
        now,
      );
      const row = rows[0];
      return row === undefined ? null : toLiveSession(row);
    },

    recordSeen(session, seenAt, notAfter) {
      // The `<=` guard makes the throttle atomic: a concurrent resolver that already wrote inside the window changes nothing.
      sql.transaction(() => {
        sql.run('UPDATE sessions SET last_seen_at = ? WHERE id = ? AND last_seen_at <= ?', seenAt, session.sessionId, notAfter);
        sql.run('UPDATE users SET last_seen_at = ? WHERE id = ? AND last_seen_at <= ?', seenAt, session.userId, notAfter);
      });
    },

    revokeSession(tokenHash, revokedAt) {
      sql.run('UPDATE sessions SET revoked_at = ? WHERE token_hash = ? AND revoked_at IS NULL', revokedAt, tokenHash);
    },

    renewSession(tokenHash, now, renewBefore, newExpiresAt) {
      // A read first, so a session that is not due (the normal case) costs no write lock; the UPDATE re-checks every condition.
      const due = sql.all('SELECT 1 AS due FROM sessions WHERE token_hash = ? AND revoked_at IS NULL AND expires_at > ? AND expires_at <= ?', tokenHash, now, renewBefore);
      if (due.length === 0) return false;
      const renewed = sql.all(
        `UPDATE sessions SET expires_at = ?
          WHERE token_hash = ? AND revoked_at IS NULL AND expires_at > ? AND expires_at <= ?
            AND user_id IN (SELECT id FROM users WHERE status = 'ACTIVE')
        RETURNING id`,
        newExpiresAt,
        tokenHash,
        now,
        renewBefore,
      );
      return renewed.length === 1;
    },
  };
}

function toLiveSession(row: SqlRow): LiveSession {
  const { session_id: sessionId, user_id: userId, session_last_seen_at: sessionLastSeenAt, user_last_seen_at: userLastSeenAt } = row;
  if (typeof sessionId !== 'string' || typeof userId !== 'string' || typeof sessionLastSeenAt !== 'string' || typeof userLastSeenAt !== 'string') {
    throw new TypeError('identity tables returned an unexpected row shape');
  }
  return { sessionId, userId, sessionLastSeenAt, userLastSeenAt };
}
