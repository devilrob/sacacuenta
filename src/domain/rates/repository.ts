/** Author: Roberto Martin — www.getconnection.us */
import type { CurrencyCode } from './currencies';
import type { RateQuote } from './model';

/**
 * Persistence port for `rate_snapshots` (ARC-ENT-5, ARC-DB-4, ARC-LAYER-2). Ids and timestamps are injected
 * by the caller (ARC-ENT-1a/b), never generated here: the domain never reads the clock or an id source directly.
 * The table and every row are APPEND-ONLY (ARC-RATE-6): there is no update/delete method on this port.
 */

/** One quote of a fetched set, with the row id it will be stored under. */
export interface RateSnapshotEntry extends RateQuote {
  readonly id: string;
}

/** One provider fetch: every quote it returned, grouped under one `set_id`/`created_at`. */
export interface RateSnapshotSet {
  readonly setId: string;
  readonly createdAt: string;
  readonly quotes: readonly RateSnapshotEntry[];
}

/** A stored row, as read back. */
export interface RateSnapshotRow extends RateSnapshotEntry {
  readonly setId: string;
  readonly createdAt: string;
}

export interface RateSnapshotHistoryQuery {
  /** Inclusive lower bound on `observed_at`. */
  readonly from?: string;
  /** Inclusive upper bound on `observed_at`. */
  readonly to?: string;
  readonly limit?: number;
}

export interface RateSnapshotRepository {
  /** Inserts every quote of one fetch atomically. */
  appendSet(set: RateSnapshotSet): void;
  /** The row with the greatest `observed_at` for `code` (ties broken by the greatest `fetched_at`), or `null`. */
  latest(code: CurrencyCode): RateSnapshotRow | null;
  /** Every row of the most recently appended set (by `created_at`, ties broken by `set_id`), or `null` if empty. */
  latestSet(): readonly RateSnapshotRow[] | null;
  /** Rows for `code`, newest `observed_at` first, filtered by `query` and capped at `query.limit`. */
  history(code: CurrencyCode, query?: RateSnapshotHistoryQuery): readonly RateSnapshotRow[];
}
