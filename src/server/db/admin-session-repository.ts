/** Author: Roberto Martin — www.getconnection.us */
import { types } from 'node:util';
import type { AdminSession, AdminSessionRepository, AdminSessionStore, AdminTransaction } from '../../domain/admin/repository';
import { createAdminAuditRepository } from './admin-audit-repository';
import { migrationExecutor, type Database, type MigrationExecutor, type SqlRow } from './connection';

/**
 * SQLite adapter of the `AdminSessionRepository` port (ARC-ENT-13, ARC-ID-16, ARC-DB-4) over the schema of
 * `migrations/0007_admin_sessions.sql`. Data manipulation on `admin_sessions` only, on the ONE managed connection through the
 * DB layer's internal executor (like every other repository): no schema change, no other table, no environment read and
 * no HTTP concern. Lookups are by equality on the unique `token_hash`; the plaintext token never reaches this module.
 * Store failures are thrown as they are, never reported as "no session".
 *
 * `transaction(work)` runs `work` in one `BEGIN IMMEDIATE … COMMIT` on that same connection and hands it
 * these session operations plus the `admin_audit` repository, so a session write and its audit row commit together or
 * not at all (any throw rolls both back).
 *
 * The SQLite transaction is synchronous and is never presented as asynchronous. A `work` result
 * that is a Promise or other thenable is refused INSIDE the transaction (it throws there, so the transaction rolls back
 * instead of committing), and the `tx` handed to `work` stops working the moment the transaction ends, so a continuation
 * that runs after an `await` cannot write through it. `findLive` is the read-only counterpart of `touchLive`.
 *
 * a genuine Promise is recognised by its internal Promise slot (`types.isPromise`), never by
 * its visible `then`, so shadowing, deleting or replacing that property cannot pass it off as a synchronous result. *
 * The refused Promise's rejection is absorbed even when its own `constructor` is hostile (see
 * `absorbRejection`).
 */
export function createAdminSessionRepository(db: Database): AdminSessionRepository {
  const sql = migrationExecutor(db);

  const store: AdminSessionStore = {
    create(session) {
      sql.run(
        'INSERT INTO admin_sessions (id, token_hash, created_at, last_seen_at, expires_at, revoked_at) VALUES (?, ?, ?, ?, ?, NULL)',
        session.id,
        session.tokenHash,
        session.createdAt,
        session.createdAt,
        session.expiresAt,
      );
    },

    findLive(tokenHash, now, idleSince) {
      // Read only (ARC-SEC-8): the same liveness guard as touchLive, without recording the use.
      const rows = sql.all(
        `SELECT id, token_hash, created_at, last_seen_at, expires_at, revoked_at FROM admin_sessions
          WHERE token_hash = ? AND revoked_at IS NULL AND expires_at > ? AND last_seen_at > ?`,
        tokenHash,
        now,
        idleSince,
      );
      const row = rows[0];
      return row === undefined ? null : toAdminSession(row);
    },

    touchLive(tokenHash, now, idleSince) {
      // One statement: the liveness guard and the last-use write cannot be separated by a concurrent revoke or expiry.
      // `max` keeps `last_seen_at` monotonic when a concurrent request (or a clock step) carries an older `now`.
      const rows = sql.all(
        `UPDATE admin_sessions SET last_seen_at = max(last_seen_at, ?)
          WHERE token_hash = ? AND revoked_at IS NULL AND expires_at > ? AND last_seen_at > ?
        RETURNING id, token_hash, created_at, last_seen_at, expires_at, revoked_at`,
        now,
        tokenHash,
        now,
        idleSince,
      );
      const row = rows[0];
      return row === undefined ? null : toAdminSession(row);
    },

    revoke(tokenHash, revokedAt) {
      const rows = sql.all('UPDATE admin_sessions SET revoked_at = ? WHERE token_hash = ? AND revoked_at IS NULL RETURNING id', revokedAt, tokenHash);
      return rows.length === 1;
    },

    revokeAll(revokedAt, exceptTokenHash = '') {
      const rows = sql.all('UPDATE admin_sessions SET revoked_at = ? WHERE revoked_at IS NULL AND token_hash <> ? RETURNING expires_at', revokedAt, exceptTokenHash);
      return rows.filter((row) => String(row['expires_at']) > revokedAt).length;
    },
  };
  const audit = createAdminAuditRepository(db);

  return {
    ...store,
    listLive: (now, idleSince) =>
      sql
        .all(
          `SELECT id, token_hash, created_at, last_seen_at, expires_at, revoked_at FROM admin_sessions
            WHERE revoked_at IS NULL AND expires_at > ? AND last_seen_at > ? ORDER BY last_seen_at DESC, id`,
          now,
          idleSince,
        )
        .map(toAdminSession),
    newestCreatedAt() {
      const at = sql.all('SELECT MAX(created_at) AS at FROM admin_sessions')[0]?.['at'];
      return typeof at === 'string' ? at : null;
    },
    transaction: (work) =>
      runSynchronousTransaction(sql, (scoped) => {
        const tx: AdminTransaction = {
          adminSessions: { create: scoped(store.create), findLive: scoped(store.findLive), touchLive: scoped(store.touchLive), revoke: scoped(store.revoke), revokeAll: scoped(store.revokeAll) },
          audit: { append: scoped(audit.append) },
        };
        return tx;
      }, work),
  };
}

/** Wraps one operation so it refuses to run once the transaction it belongs to has ended. */
export type TransactionScope = <A extends unknown[], R>(operation: (...args: A) => R) => (...args: A) => R;

/**
 * The hardened synchronous transaction runner, shared by every unit of work on the managed
 * connection: ONE `BEGIN IMMEDIATE … COMMIT`; `makeTx` builds the handle whose operations are wrapped with `scoped`; a `work`
 * result that is a Promise or other thenable is refused INSIDE the transaction (so it rolls back, never commits) and its
 * rejection is absorbed; and the handle stops working the moment the transaction ends. Any throw rolls everything back.
 */
export function runSynchronousTransaction<Tx, T>(sql: MigrationExecutor, makeTx: (scoped: TransactionScope) => Tx, work: (tx: Tx) => T): T {
  return sql.transaction(() => {
    let open = true;
    const scoped: TransactionScope =
      (operation) =>
      (...args) => {
        if (!open) throw new Error('admin transaction scope has ended: no write is possible outside its transaction');
        return operation(...args);
      };
    const tx = makeTx(scoped);
    try {
      const result = work(tx);
      if (types.isPromise(result) || isThenable(result)) {
        // The caller gets this error synchronously; the orphaned continuation can only fail against the closed scope.
        absorbRejection(result);
        throw new TypeError('admin transaction work must be synchronous: a Promise result is refused and the transaction rolled back');
      }
      return result;
    } finally {
      open = false;
    }
  });
}

/** The intrinsic `then`, captured once at load: later changes to `Promise.prototype` cannot redirect the absorption. */
const promiseThen = Promise.prototype.then;

/**
 * Absorbs the rejection of refused asynchronous work (no unhandled rejection) without calling anything on it now. A genuine
 * Promise gets a handler through the intrinsic `Promise.prototype.then`, so its own (possibly shadowed) `then` is never read
 * or called; any other thenable goes through `Promise.resolve`, which defers its `then` to a later microtask.
 *
 * The intrinsic `then` reads `value.constructor` (species lookup) before it attaches the
 * handler, so a throwing `constructor` getter left the rejection unhandled. While the handler is attached, `constructor` is
 * therefore redefined as an own `undefined` (the species lookup then uses the intrinsic Promise and reads nothing else), and
 * the original own descriptor, if any, is put back afterwards. Out of contract (project decision): a Promise whose
 * hostile `constructor` cannot be redefined (non-configurable, sealed or frozen); it is still refused and rolled back, but
 * no process-level handler is installed to absorb its rejection.
 */
function absorbRejection(value: PromiseLike<unknown>): void {
  const ignore = (): undefined => undefined;
  try {
    if (types.isPromise(value)) {
      const own = Reflect.getOwnPropertyDescriptor(value, 'constructor');
      const neutralised = Reflect.defineProperty(value, 'constructor', { value: undefined, writable: true, enumerable: false, configurable: true });
      try {
        Reflect.apply(promiseThen, value, [ignore, ignore]);
      } finally {
        if (neutralised) {
          if (own === undefined) Reflect.deleteProperty(value, 'constructor');
          else Reflect.defineProperty(value, 'constructor', own);
        }
      }
    } else Promise.resolve(value).catch(ignore);
  } catch {
    // Only a Promise whose hostile `constructor` could not be redefined lands here; the refusal and the rollback do not depend on it.
  }
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return (typeof value === 'object' || typeof value === 'function') && value !== null && typeof (value as { then?: unknown }).then === 'function';
}

function toAdminSession(row: SqlRow): AdminSession {
  const { id, token_hash: tokenHash, created_at: createdAt, last_seen_at: lastSeenAt, expires_at: expiresAt, revoked_at: revokedAt } = row;
  if (
    typeof id !== 'string' ||
    typeof tokenHash !== 'string' ||
    typeof createdAt !== 'string' ||
    typeof lastSeenAt !== 'string' ||
    typeof expiresAt !== 'string' ||
    (revokedAt !== null && typeof revokedAt !== 'string')
  ) {
    throw new TypeError('admin_sessions returned an unexpected row shape');
  }
  return { id, tokenHash, createdAt, lastSeenAt, expiresAt, revokedAt };
}
