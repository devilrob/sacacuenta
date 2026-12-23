/** Author: Roberto Martin — www.getconnection.us */
import type { CurrencyCode } from '../../domain/rates/currencies';
import type { RateSnapshotHistoryQuery, RateSnapshotRepository, RateSnapshotRow, RateSnapshotSet } from '../../domain/rates/repository';
import { migrationExecutor, type Database, type SqlRow } from './connection';

/**
 * SQLite adapter of the `RateSnapshotRepository` port over the accepted `rate_snapshots` schema
 * (ARC-ENT-5, ARC-RATE-6, ARC-DB-4). It runs on the ONE managed connection through the DB layer's internal
 * executor, exactly like the migration runner and the identity repository: no second connection, no raw driver
 * handle, no SQL outside `src/server/db`. The schema itself belongs to `migrations/0002_rate_snapshots.sql`; this
 * module only inserts and reads rows. There is no update/delete path (the table's own triggers refuse both).
 */
export function createRateSnapshotRepository(db: Database): RateSnapshotRepository {
  const sql = migrationExecutor(db);

  return {
    appendSet(set: RateSnapshotSet): void {
      sql.transaction(() => {
        for (const quote of set.quotes) {
          sql.run(
            `INSERT INTO rate_snapshots (id, set_id, code, cup_per_unit, observed_at, fetched_at, source, source_ref, is_mock, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            quote.id,
            set.setId,
            quote.code,
            quote.cupPerUnit,
            quote.observedAt,
            quote.fetchedAt,
            quote.source,
            quote.sourceRef ?? null,
            quote.isMock ? 1 : 0,
            set.createdAt,
          );
        }
      });
    },

    latest(code: CurrencyCode): RateSnapshotRow | null {
      const rows = sql.all(
        'SELECT * FROM rate_snapshots WHERE code = ? ORDER BY observed_at DESC, fetched_at DESC LIMIT 1',
        code,
      );
      const row = rows[0];
      return row === undefined ? null : toRow(row);
    },

    latestSet(): readonly RateSnapshotRow[] | null {
      const head = sql.all('SELECT set_id FROM rate_snapshots ORDER BY created_at DESC, set_id DESC LIMIT 1');
      const headRow = head[0];
      if (headRow === undefined) return null;
      const setId = headRow['set_id'];
      const rows = sql.all('SELECT * FROM rate_snapshots WHERE set_id = ? ORDER BY code ASC', setId as string);
      return rows.map(toRow);
    },

    history(code: CurrencyCode, query: RateSnapshotHistoryQuery = {}): readonly RateSnapshotRow[] {
      const conditions = ['code = ?'];
      const params: (string | number)[] = [code];
      if (query.from !== undefined) {
        conditions.push('observed_at >= ?');
        params.push(query.from);
      }
      if (query.to !== undefined) {
        conditions.push('observed_at <= ?');
        params.push(query.to);
      }
      let statement = `SELECT * FROM rate_snapshots WHERE ${conditions.join(' AND ')} ORDER BY observed_at DESC, fetched_at DESC`;
      if (query.limit !== undefined) {
        statement += ' LIMIT ?';
        params.push(query.limit);
      }
      return sql.all(statement, ...params).map(toRow);
    },
  };
}

function toRow(row: SqlRow): RateSnapshotRow {
  const {
    id,
    set_id: setId,
    code,
    cup_per_unit: cupPerUnit,
    observed_at: observedAt,
    fetched_at: fetchedAt,
    source,
    source_ref: sourceRef,
    is_mock: isMock,
    created_at: createdAt,
  } = row;
  if (
    typeof id !== 'string'
    || typeof setId !== 'string'
    || typeof code !== 'string'
    || typeof cupPerUnit !== 'string'
    || typeof observedAt !== 'string'
    || typeof fetchedAt !== 'string'
    || typeof source !== 'string'
    || typeof createdAt !== 'string'
    || (isMock !== 0 && isMock !== 1)
  ) {
    throw new TypeError('rate_snapshots returned an unexpected row shape');
  }
  return {
    id,
    setId,
    code: code as CurrencyCode,
    cupPerUnit,
    observedAt,
    fetchedAt,
    source,
    sourceRef: typeof sourceRef === 'string' ? sourceRef : undefined,
    isMock: isMock === 1,
    createdAt,
  };
}
