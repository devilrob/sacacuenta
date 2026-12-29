/** Author: Roberto Martin — www.getconnection.us */
import type { Origin } from './catalog';

/**
 * The provider-health persistence port (ARC-ENT-13 `provider_health`, ARC-RATE-10, ARC-LAYER-2, ARC-DB-4). One row
 * per real refresh attempt of the rate provider: its outcome and, for a failure, ONLY the ARC-RATE-10 category — never a raw
 * error message, response body, header or secret (there is no field for one). The server layer implements it
 * (`src/server/db/provider-health-repository.ts`); nothing here performs I/O, reads a clock or makes randomness: every
 * identifier and timestamp is supplied by the caller (ARC-LAYER-1). Timestamps are UTC ISO-8601 with milliseconds and `Z`.
 */

/** ARC-RATE-10 provider failure categories. */
export const PROVIDER_HEALTH_CATEGORIES = [
  'ProviderUnavailable',
  'ProviderTimeout',
  'ProviderAuthFailed',
  'ProviderRateLimited',
  'ProviderInvalidResponse',
] as const;
export type ProviderHealthCategory = (typeof PROVIDER_HEALTH_CATEGORIES)[number];

export interface ProviderHealthRecord {
  readonly id: string;
  /** The provider's own id (`ExchangeRateProvider.id`). */
  readonly providerId: string;
  /** When the refresh attempt started. */
  readonly at: string;
  readonly outcome: 'SUCCESS' | 'FAILURE';
  /** `null` iff `outcome` is `SUCCESS`. */
  readonly errorCategory: ProviderHealthCategory | null;
  /** Who was asked: the real service or a simulation. Absent when it is not known, as in every row older than this mark. */
  readonly origin?: Exclude<Origin, 'UNKNOWN'>;
}

/** The newest success and the newest failure of one provider; `null` when there has been none. */
export interface ProviderHealthSummary {
  readonly lastSuccess: ProviderHealthRecord | null;
  readonly lastFailure: ProviderHealthRecord | null;
}

/** Append-only: insert and read; nothing changes or removes a row through this port. */
export interface ProviderHealthRepository {
  append(record: ProviderHealthRecord): void;
  summary(providerId: string): ProviderHealthSummary;
}

/** The same log with its recent failures, for the owner's dashboard. */
export interface ProviderHealthLog extends ProviderHealthRepository {
  /** The attempt recorded last, by order of writing: a server clock that was moved does not change which one it is. */
  latest(providerId: string): ProviderHealthRecord | null;
  /** Newest first. */
  recentFailures(providerId: string, limit: number): readonly ProviderHealthRecord[];
}
