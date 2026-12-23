/** Author: Roberto Martin — www.getconnection.us */
import type { CurrencyCode } from '../../domain/rates/currencies';
import type { AdminRatesUnitOfWork } from '../../domain/admin/repository';
import type { ManualRate, ManualRateMode, ManualRateRepository, QuotableCurrencyCode } from '../../domain/rates/manual';
import { createAdminAuditRepository } from './admin-audit-repository';
import { runSynchronousTransaction } from './admin-session-repository';
import { migrationExecutor, type Database, type SqlRow } from './connection';

/**
 * SQLite adapter of the `ManualRateRepository` port over `manual_rates` (ARC-ENT-7, ARC-RATE-11,
 * ARC-DB-4). Like the rate snapshot repository it runs on the ONE managed connection through the DB layer's internal
 * executor and holds data manipulation only; the schema, CHECKs and immutability triggers belong to
 * `migrations/0003_manual_rates.sql`. The only UPDATE is the SET-ONCE revocation; there is no delete path.
 *
 * With `{ inTransaction: true }` the operations run inside a transaction the CALLER already opened (see
 * `createAdminRatesUnitOfWork`), so the revocation does not open a second, nested one; the SET-ONCE check is unchanged.
 */
export function createManualRateRepository(db: Database, options: { readonly inTransaction?: boolean } = {}): ManualRateRepository {
  const sql = migrationExecutor(db);
  const inTransaction = options.inTransaction === true;

  const findById = (id: string): ManualRate | null => {
    const row = sql.all('SELECT * FROM manual_rates WHERE id = ?', id)[0];
    return row === undefined ? null : toManualRate(row);
  };

  return {
    insert(rate: ManualRate): void {
      sql.run(
        `INSERT INTO manual_rates (id, code, cup_per_unit, mode, reason, created_by, created_at, expires_at, revoked_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        rate.id,
        rate.code,
        rate.cupPerUnit,
        rate.mode,
        rate.reason,
        rate.createdBy,
        rate.createdAt,
        rate.expiresAt,
        rate.revokedAt,
      );
    },

    setRevokedAt(id: string, revokedAt: string): void {
      const revoke = (): void => {
        sql.run('UPDATE manual_rates SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL', revokedAt, id);
        const after = findById(id);
        if (after === null || after.revokedAt !== revokedAt) {
          throw new Error('manual_rates revocation did not apply: the entry is missing or already revoked');
        }
      };
      if (inTransaction) revoke();
      else sql.transaction(revoke);
    },

    findById,

    history(code: QuotableCurrencyCode): readonly ManualRate[] {
      return sql.all('SELECT * FROM manual_rates WHERE code = ? ORDER BY created_at DESC, id DESC', code).map(toManualRate);
    },
  };
}

/**
 * The SQLite adapter of `AdminRatesUnitOfWork` (ARC-ADM-3): ONE `BEGIN IMMEDIATE … COMMIT` on the managed
 * connection, reusing the hardened synchronous runner of `admin-session-repository.ts` (Promise/thenable refusal before
 * COMMIT, rollback on any throw, handle closed when the transaction ends). The `manual_rates` operations and the `admin_audit`
 * INSERT it hands to `work` run inside that one transaction, so a manual-rate mutation and its audit row commit or roll back
 * together; no second, nested or compensating transaction exists.
 */
export function createAdminRatesUnitOfWork(db: Database): AdminRatesUnitOfWork {
  const manual = createManualRateRepository(db, { inTransaction: true });
  const audit = createAdminAuditRepository(db);
  return {
    transaction: (work) =>
      runSynchronousTransaction(
        migrationExecutor(db),
        (scoped) => ({
          manualRates: { insert: scoped(manual.insert), setRevokedAt: scoped(manual.setRevokedAt), findById: scoped(manual.findById), history: scoped(manual.history) },
          audit: { append: scoped(audit.append) },
        }),
        work,
      ),
  };
}

function toManualRate(row: SqlRow): ManualRate {
  const {
    id,
    code,
    cup_per_unit: cupPerUnit,
    mode,
    reason,
    created_by: createdBy,
    created_at: createdAt,
    expires_at: expiresAt,
    revoked_at: revokedAt,
  } = row;
  if (
    typeof id !== 'string'
    || typeof code !== 'string'
    || typeof cupPerUnit !== 'string'
    || (mode !== 'OVERRIDE' && mode !== 'FALLBACK')
    || typeof reason !== 'string'
    || typeof createdBy !== 'string'
    || typeof createdAt !== 'string'
    || (expiresAt !== null && typeof expiresAt !== 'string')
    || (revokedAt !== null && typeof revokedAt !== 'string')
  ) {
    throw new TypeError('manual_rates returned an unexpected row shape');
  }
  return {
    id,
    code: code as Exclude<CurrencyCode, 'CUP'>,
    cupPerUnit,
    mode: mode as ManualRateMode,
    reason,
    createdBy,
    createdAt,
    expiresAt,
    revokedAt,
  };
}
