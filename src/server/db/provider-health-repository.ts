/** Author: Roberto Martin — www.getconnection.us */
import type { ProviderHealthCategory, ProviderHealthLog, ProviderHealthRecord, ProviderHealthSummary } from '../../domain/rates/provider-health';
import { PROVIDER_HEALTH_CATEGORIES } from '../../domain/rates/provider-health';
import { migrationExecutor, type Database, type SqlRow } from './connection';
import { markOf, originOf } from './origin';

/**
 * SQLite adapter of the `ProviderHealthRepository` port over the schema of `migrations/0009_provider_health.sql` and `0015`
 * (ARC-ENT-13, ARC-RATE-10, ARC-DB-4). INSERT and SELECT on `provider_health` only — never UPDATE or DELETE (the table is
 * append-only and its triggers reject both) — on the ONE managed connection through the DB layer's internal executor. No
 * schema change, no other table, no environment read and no HTTP concern. Store failures are thrown as they are.
 */
export function createProviderHealthRepository(db: Database): ProviderHealthLog {
  const sql = migrationExecutor(db);

  const newest = (providerId: string, outcome: 'SUCCESS' | 'FAILURE'): ProviderHealthRecord | null => {
    const row = sql.all(
      'SELECT id, provider_id, at, outcome, error_category, is_mock FROM provider_health WHERE provider_id = ? AND outcome = ? ORDER BY at DESC, id DESC LIMIT 1',
      providerId,
      outcome,
    )[0];
    return row === undefined ? null : toRecord(row);
  };

  return {
    append(record) {
      sql.run(
        'INSERT INTO provider_health (id, provider_id, at, outcome, error_category, is_mock) VALUES (?, ?, ?, ?, ?, ?)',
        record.id,
        record.providerId,
        record.at,
        record.outcome,
        record.errorCategory,
        markOf(record.origin),
      );
    },

    summary(providerId): ProviderHealthSummary {
      return { lastSuccess: newest(providerId, 'SUCCESS'), lastFailure: newest(providerId, 'FAILURE') };
    },

    latest(providerId) {
      // Rows are only ever appended, so `rowid` is the order of writing. The unary `+` keeps SQLite from sorting the whole index of the provider.
      const row = sql.all('SELECT id, provider_id, at, outcome, error_category, is_mock FROM provider_health WHERE +provider_id = ? ORDER BY rowid DESC LIMIT 1', providerId)[0];
      return row === undefined ? null : toRecord(row);
    },

    recentFailures(providerId, limit) {
      return sql
        .all("SELECT id, provider_id, at, outcome, error_category, is_mock FROM provider_health WHERE provider_id = ? AND outcome = 'FAILURE' ORDER BY at DESC, id DESC LIMIT ?", providerId, limit)
        .map(toRecord);
    },
  };
}

function toRecord(row: SqlRow): ProviderHealthRecord {
  const { id, provider_id: providerId, at, outcome, error_category: errorCategory } = row;
  if (
    typeof id !== 'string' ||
    typeof providerId !== 'string' ||
    typeof at !== 'string' ||
    (outcome !== 'SUCCESS' && outcome !== 'FAILURE') ||
    (errorCategory !== null && !(PROVIDER_HEALTH_CATEGORIES as readonly unknown[]).includes(errorCategory))
  ) {
    throw new TypeError('provider_health returned an unexpected row shape');
  }
  const origin = originOf(row['is_mock']);
  return { id, providerId, at, outcome, errorCategory: errorCategory as ProviderHealthCategory | null, ...(origin === 'UNKNOWN' ? {} : { origin }) };
}
