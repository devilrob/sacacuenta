/** Author: Roberto Martin — www.getconnection.us */
import type { AdminAuditLog, AdminAuditRepository } from '../../domain/admin/repository';
import { migrationExecutor, type Database } from './connection';

/**
 * SQLite adapter of the `AdminAuditRepository` port (ARC-ENT-13, ARC-ADM-3, ARC-DB-4) over the schema of
 * `migrations/0008_admin_audit.sql`. INSERT on `admin_audit` only — never UPDATE or DELETE (the table is append-only and
 * its triggers reject both) — on the ONE managed connection through the DB layer's internal executor, so an append made
 * inside a transaction of that connection belongs to that transaction. No schema change, no other table, no environment
 * read and no HTTP concern. Store failures (including a CHECK violation) are thrown as they are.
 */
export function createAdminAuditRepository(db: Database): AdminAuditRepository {
  const sql = migrationExecutor(db);

  return {
    append(record) {
      sql.run(
        'INSERT INTO admin_audit (id, at, action, target, summary, request_id) VALUES (?, ?, ?, ?, ?, ?)',
        record.id,
        record.at,
        record.action,
        record.target,
        record.summary,
        record.requestId,
      );
    },
  };
}

/** Reads the trail. Rows are only ever appended, so `rowid` is the order of writing. The request id and the summary stay in the database. */
export function createAdminAuditLog(db: Database): AdminAuditLog {
  const sql = migrationExecutor(db);
  return {
    recent(limit, before = Number.MAX_SAFE_INTEGER) {
      return sql.all('SELECT rowid AS position, at, action, target FROM admin_audit WHERE rowid < ? ORDER BY rowid DESC LIMIT ?', before, limit).map(({ position, at, action, target }) => {
        if (typeof position !== 'number' || typeof at !== 'string' || typeof action !== 'string' || (target !== null && typeof target !== 'string')) throw new TypeError('admin_audit returned an unexpected row shape');
        return { position, at, action, target };
      });
    },
    countSince(action, since) {
      return Number(sql.all('SELECT COUNT(*) AS n FROM admin_audit WHERE action = ? AND at >= ?', action, since)[0]?.['n'] ?? 0);
    },
  };
}
