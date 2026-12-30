/** Author: Roberto Martin — www.getconnection.us */
import type { InstrumentRepository } from '../../domain/rates/catalog';
import { CURRENCIES } from '../../domain/rates/currencies';
import { ProviderError, ProviderRateLimited } from '../../domain/rates/errors';
import type { ManualRateMode, ManualRateService, QuotableCurrencyCode } from '../../domain/rates/manual';
import { RateValidationError, validateRateSet, type RateQuote, type RateSet } from '../../domain/rates/model';
import type { ExchangeRateProvider } from '../../domain/rates/provider';
import type { ProviderHealthRepository } from '../../domain/rates/provider-health';
import type { RateSnapshotRepository } from '../../domain/rates/repository';
import { resolveRate, unavailableRate, type ResolvedRate } from '../../domain/rates/resolver';
import type { RatesConfig } from '../config/rates';
import { catalogProvenance, catalogRules, isCatalogSource } from './currencies';

/**
 * Rate refresh orchestration and resolution (ARC-RATE-4/6/9/10/11, ARC-STACK-3). No background scheduler:
 * every read refreshes on demand, at most once per `refreshMinIntervalSeconds`, and concurrent readers share one in-flight
 * refresh (single-flight). A successful fetch is validated and persisted as one append-only snapshot set through the
 * Repository port. A provider failure never reaches callers: it is recorded as one of the ARC-RATE-10 categories
 * and the resolution degrades to last-known / manual data. Resolution itself is the pure domain `resolveRate`.
 *
 * An HTTP 429 carries a `Retry-After` (`ProviderRateLimited.retryAfter`, whole seconds). The provider is not called again
 * before that delay has passed, in addition to (never instead of) the minimum refresh interval: the next refresh waits for the later
 * of the two. The delay is measured on the injected scheduling clock from the moment the 429 was observed; reads blocked by it change
 * nothing, so the deadline never slides.
 */

/** ARC-RATE-10 provider failure categories. */
export const PROVIDER_ERROR_CATEGORIES = [
  'ProviderUnavailable',
  'ProviderTimeout',
  'ProviderAuthFailed',
  'ProviderRateLimited',
  'ProviderInvalidResponse',
] as const;
export type ProviderErrorCategory = (typeof PROVIDER_ERROR_CATEGORIES)[number];

export interface RefreshRecord {
  /** When the attempt started (injected clock). */
  readonly attemptedAt: string;
  readonly outcome: 'SUCCESS' | 'FAILURE';
  /** `null` for a `SUCCESS`, and for an attempt that was interrupted or whose result could not be stored: the reason is not known. */
  readonly errorCategory: ProviderErrorCategory | null;
}

export interface RateServiceClock {
  now(): Date;
}

export interface RateServiceIdGenerator {
  newId(): string;
}

export interface RateServiceDependencies {
  /**
   * The primary (fetched) provider, or `null` when there is none (e.g. `RATE_PROVIDER=manual`: manual entries reach the
   * resolver only through `manualRates`). Its quotes are stored in `rate_snapshots`, whose `source` is a fetched provider
   * (ARC-ENT-5), so a `manual` provider is refused here.
   */
  readonly provider: ExchangeRateProvider | null;
  readonly snapshots: RateSnapshotRepository;
  readonly manualRates: Pick<ManualRateService, 'activeFor'>;
  readonly config: Pick<RatesConfig, 'freshMaxAgeSeconds' | 'staleMaxAgeSeconds' | 'refreshMinIntervalSeconds'>;
  readonly clock: RateServiceClock;
  readonly ids: RateServiceIdGenerator;
  /**
   * Where the outcome of each real refresh attempt is appended (provider id, attempt time,
   * SUCCESS/FAILURE and, for a failure, the category only). Optional: without it nothing is recorded.
   */
  readonly health?: ProviderHealthRepository;
  /** Every code that can have a rate. Default: the built-in list. */
  readonly codes?: () => readonly QuotableCurrencyCode[];
  /**
   * The instruments elTOQUE announced while it was the provider. Its publication, visibility and eligibility rules hold after changing to this
   * service: a withdrawn automatic value does not come back from the history, and a hidden currency stays hidden. What it said about each currency
   * (withdrawn, how it was calculated) is still told.
   */
  readonly catalog?: Pick<InstrumentRepository, 'list' | 'syncState'>;
}

export interface RateService {
  /** Refreshes if due (single-flight), then resolves every quotable registry code, in registry order. */
  getRates(): Promise<readonly ResolvedRate[]>;
  /** Refreshes if due (single-flight), then resolves one code. */
  getRate(code: QuotableCurrencyCode): Promise<ResolvedRate>;
  /** The outcome of the most recent refresh attempt, or `null` before the first one. */
  lastRefresh(): RefreshRecord | null;
}

/**
 * a `RateService` that can also report the CURRENT resolution of every quotable code
 * WITHOUT refreshing: `snapshotRates()` never calls the provider, never persists a snapshot or a health row and never changes
 * what `getRates()` would later return. Before any refresh it resolves from the stored last-known data and the manual entries
 * (or `UNAVAILABLE`), exactly as the resolver does.
 */
export interface ObservableRateService extends RateService {
  /** `without`: as it would be with no manual rate of that mode, to tell the Owner what removing it does. */
  snapshotRates(without?: ManualRateMode): readonly ResolvedRate[];
}

const QUOTABLE_CODES: readonly QuotableCurrencyCode[] = CURRENCIES
  .filter((currency) => currency.quotable)
  .map((currency) => currency.code as QuotableCurrencyCode);

/** Maps what a provider call threw to its ARC-RATE-10 category. Anything unclassified counts as the provider being unavailable. */
export function providerErrorCategory(error: unknown): ProviderErrorCategory {
  if (error instanceof RateValidationError) return 'ProviderInvalidResponse';
  if (error instanceof ProviderError && (PROVIDER_ERROR_CATEGORIES as readonly string[]).includes(error.name)) {
    return error.name as ProviderErrorCategory;
  }
  return 'ProviderUnavailable';
}

/**
 * Structural check of what a provider call returned, before `validateRateSet` reads its fields. The port is typed, but a
 * provider result is external data: a malformed shape is a `RateValidationError` (`ProviderInvalidResponse`), not a
 * `TypeError` that would be counted as the provider being unavailable.
 */
function assertRateSetShape(result: unknown): asserts result is RateSet {
  if (typeof result !== 'object' || result === null) throw new RateValidationError('Rate provider result must be an object');
  const { quotes } = result as { quotes?: unknown };
  if (!Array.isArray(quotes)) throw new RateValidationError('Rate provider result quotes must be an array');
  for (const quote of quotes as unknown[]) {
    if (typeof quote !== 'object' || quote === null) throw new RateValidationError('Rate provider quote must be an object');
  }
}

export function createRateService(deps: RateServiceDependencies): ObservableRateService {
  const { provider, snapshots, manualRates, config, clock, ids, health, codes = () => QUOTABLE_CODES, catalog } = deps;
  if (provider !== null && provider.kind === 'manual') {
    throw new TypeError('The primary rate provider must be a fetched provider; manual rates are resolved from manual entries');
  }
  const intervalMs = config.refreshMinIntervalSeconds * 1000;

  let providerQuotes: ReadonlyMap<string, RateQuote> | null = null;
  let lastAttemptMs: number | null = null;
  /** Scheduling deadline (injected clock, epoch ms) set by the last 429 that carried a `Retry-After`; `null` when none applies. */
  let rateLimitedUntilMs: number | null = null;
  let record: RefreshRecord | null = null;
  let inFlight: Promise<void> | null = null;

  /**
   * Appends one `provider_health` row for the finished attempt. The row carries the category only (never the error
   * message). It is diagnostic data: a failure to write it never changes what the caller gets, and never hides or replaces the
   * provider failure, which the in-memory `record` already holds.
   */
  function recordHealth(startedAt: Date, outcome: 'SUCCESS' | 'FAILURE', errorCategory: ProviderErrorCategory | null): void {
    if (health === undefined || provider === null) return;
    try {
      health.append({ id: ids.newId(), providerId: provider.id, at: startedAt.toISOString(), outcome, errorCategory, ...(provider.kind === 'mock' ? { origin: 'SIMULATION' as const } : {}) });
    } catch {
      // Deliberately not propagated (see above).
    }
  }

  /** One refresh attempt. Only failures of the provider call and its result are caught; persistence errors propagate. */
  async function refresh(startedAt: Date): Promise<void> {
    if (provider === null) return;
    let quotes: readonly RateQuote[];
    try {
      const signal = new AbortController().signal;
      const result: unknown = await provider.getRates({ now: startedAt, signal });
      assertRateSetShape(result);
      quotes = validateRateSet(result).quotes;
    } catch (error) {
      providerQuotes = null;
      // Every real attempt replaces the previous cooldown: only this failure can set a new one (a 429 with a Retry-After).
      rateLimitedUntilMs = error instanceof ProviderRateLimited && typeof error.retryAfter === 'number'
        ? clock.now().getTime() + error.retryAfter * 1000
        : null;
      const errorCategory = providerErrorCategory(error);
      record = { attemptedAt: startedAt.toISOString(), outcome: 'FAILURE', errorCategory };
      recordHealth(startedAt, 'FAILURE', errorCategory);
      return;
    }
    rateLimitedUntilMs = null;
    // The provider answered and its result validated, so this real attempt is recorded as `SUCCESS` exactly once
    // whether or not the functional persistence below succeeds. `recordHealth` never throws, so the `finally` cannot replace a
    // snapshot error: that error stays the one the caller observes, and the state below is unchanged when it is thrown.
    try {
      snapshots.appendSet({
        setId: ids.newId(),
        createdAt: startedAt.toISOString(),
        quotes: quotes.map((quote) => ({ ...quote, id: ids.newId() })),
      });
      providerQuotes = new Map(quotes.map((quote) => [quote.code, quote]));
      record = { attemptedAt: startedAt.toISOString(), outcome: 'SUCCESS', errorCategory: null };
    } finally {
      recordHealth(startedAt, 'SUCCESS', null);
    }
  }

  /** Starts a refresh when due; every caller awaits the same in-flight attempt. */
  function refreshIfDue(): Promise<void> {
    if (inFlight !== null) return inFlight;
    if (provider === null) return Promise.resolve();
    const now = clock.now();
    if (lastAttemptMs !== null && now.getTime() - lastAttemptMs < intervalMs) return Promise.resolve();
    if (rateLimitedUntilMs !== null && now.getTime() < rateLimitedUntilMs) return Promise.resolve();
    lastAttemptMs = now.getTime();
    inFlight = refresh(now).finally(() => {
      inFlight = null;
    });
    return inFlight;
  }

  function resolve(code: QuotableCurrencyCode, now: Date, rules: ReturnType<typeof catalogRules>, without?: ManualRateMode): ResolvedRate {
    const rule = rules?.(code, () => snapshots.latest(code));
    if (rule?.ineligible === true) return { ...unavailableRate(code), ...catalogProvenance(rule), hidden: true, ineligible: true };
    const active = manualRates.activeFor(code, now);
    const rate = resolveRate({
      code,
      now,
      thresholds: config,
      override: without === 'OVERRIDE' ? null : active.OVERRIDE,
      providerQuote: providerQuotes?.get(code) ?? null,
      lastKnown: rule === undefined ? snapshots.latest(code) : rule.lastKnown,
      fallback: without === 'FALLBACK' ? null : active.FALLBACK,
    });
    if (rule === undefined) return rate;
    // The catalog says nothing about the value of another fetched source.
    if (rate.source !== null && rate.source !== 'manual' && !isCatalogSource(rate.source)) return { ...rate, hidden: rule.hidden };
    return { ...rate, ...catalogProvenance(rule), calculation: isCatalogSource(rate.source) ? (rule.instrument?.calculation ?? null) : null };
  }

  const currentRules = (): ReturnType<typeof catalogRules> => (catalog === undefined ? null : catalogRules(catalog));

  function resolveAll(without?: ManualRateMode): readonly ResolvedRate[] {
    const now = clock.now();
    const rules = currentRules();
    return codes().map((code) => resolve(code, now, rules, without));
  }

  return {
    async getRates() {
      await refreshIfDue();
      return resolveAll();
    },
    async getRate(code: QuotableCurrencyCode) {
      if (!codes().includes(code)) throw new TypeError('Rate code must be a quotable registry code');
      await refreshIfDue();
      return resolve(code, clock.now(), currentRules());
    },
    lastRefresh() {
      return record;
    },
    snapshotRates: resolveAll,
  };
}
