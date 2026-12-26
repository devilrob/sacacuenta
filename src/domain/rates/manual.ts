/** Author: Roberto Martin — www.getconnection.us */
import { isQuotableCurrency, type CurrencyCode } from './currencies';
import { CUP_PER_UNIT_PATTERN, type RateQuote, type RateSet } from './model';

/**
 * Manual rate model, persistence port and service (ARC-RATE-11, ARC-ENT-7). A manual rate is an
 * immutable entry for one non-CUP registry code; revocation sets `revokedAt` once; "changing" a rate creates a new
 * entry. Time and ids are injected (ARC-LAYER-1): nothing here reads the system clock or generates randomness.
 * How OVERRIDE and FALLBACK entries combine with provider data is the resolver's job, not this module's.
 */

export const MANUAL_RATE_MODES = ['OVERRIDE', 'FALLBACK'] as const;
export type ManualRateMode = (typeof MANUAL_RATE_MODES)[number];

export const MANUAL_RATE_REASON_MAX_LENGTH = 500;

/** `admin:<ADMIN_USERNAME>`; the username grammar is the ARC-CFG `ADMIN_USERNAME` one. */
export const MANUAL_RATE_CREATED_BY_PATTERN = /^admin:[A-Za-z0-9._-]{3,64}$/;

export type QuotableCurrencyCode = Exclude<CurrencyCode, 'CUP'>;

export interface ManualRate {
  readonly id: string;
  readonly code: QuotableCurrencyCode;
  /** ARC-NUM-3 rate string, stored and returned verbatim (ARC-NUM-8). */
  readonly cupPerUnit: string;
  readonly mode: ManualRateMode;
  readonly reason: string;
  readonly createdBy: string;
  readonly createdAt: string;
  readonly expiresAt: string | null;
  readonly revokedAt: string | null;
}

/** Persistence port for `manual_rates` (ARC-DB-4, ARC-LAYER-2). There is no update or delete method. */
export interface ManualRateRepository {
  insert(rate: ManualRate): void;
  /** Sets `revoked_at` on an entry whose `revoked_at` is still NULL (SET-ONCE); otherwise throws. */
  setRevokedAt(id: string, revokedAt: string): void;
  findById(id: string): ManualRate | null;
  /** Every entry for `code` (revoked and expired included), newest `created_at` first, ties by greater `id`. */
  history(code: QuotableCurrencyCode): readonly ManualRate[];
}

export interface ManualRateClock {
  now(): Date;
}

export interface ManualRateIdGenerator {
  newId(): string;
}

export type ManualRateErrorCode =
  | 'INVALID_CODE'
  | 'INVALID_RATE'
  | 'INVALID_MODE'
  | 'INVALID_REASON'
  | 'INVALID_CREATED_BY'
  | 'INVALID_EXPIRES_AT'
  | 'INVALID_NOW'
  | 'NOT_FOUND'
  | 'ALREADY_REVOKED';

export class ManualRateError extends Error {
  readonly code: ManualRateErrorCode;

  constructor(code: ManualRateErrorCode, message: string) {
    super(message);
    this.name = 'ManualRateError';
    this.code = code;
  }
}

export interface CreateManualRateInput {
  readonly code: unknown;
  readonly cupPerUnit: unknown;
  readonly mode: unknown;
  readonly reason: unknown;
  readonly createdBy: unknown;
  /** Omitted or `null` means no expiry. */
  readonly expiresAt?: unknown;
}

/** The newest active entry per mode for one code; `null` when that mode has none. */
export type ActiveManualRates = Readonly<Record<ManualRateMode, ManualRate | null>>;

export interface ManualRateService {
  create(input: CreateManualRateInput): ManualRate;
  revoke(id: string): ManualRate;
  activeFor(code: QuotableCurrencyCode, now: Date): ActiveManualRates;
  history(code: QuotableCurrencyCode): readonly ManualRate[];
}

export interface ManualRateServiceDependencies {
  readonly repository: ManualRateRepository;
  readonly clock: ManualRateClock;
  readonly ids: ManualRateIdGenerator;
  /** Codes outside the built-in list that are also accepted (instruments the administrator activated). Default: none. */
  readonly isKnownCode?: (code: string) => boolean;
}

function isUtcIsoTimestamp(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const parsed = new Date(value);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString() === value;
}

export function isManualRateMode(value: unknown): value is ManualRateMode {
  return typeof value === 'string' && (MANUAL_RATE_MODES as readonly string[]).includes(value);
}

/** ARC-NUM-3 rate grammar and range (> 0), without coercion: the same rule as `validateRateQuote`. */
function isRateString(value: unknown): value is string {
  return typeof value === 'string' && CUP_PER_UNIT_PATTERN.test(value) && /[1-9]/.test(value);
}

/** Length in characters (code points), matching SQLite `length()` on TEXT. */
function characterLength(value: string): number {
  return [...value].length;
}

function validCode(code: unknown, isKnownCode: (code: string) => boolean = () => false): QuotableCurrencyCode {
  if (typeof code === 'string' && code !== 'CUP' && isKnownCode(code)) return code as QuotableCurrencyCode;
  if (!isQuotableCurrency(code)) throw new ManualRateError('INVALID_CODE', 'Manual rate code must be a quotable (non-CUP) registry code');
  return code;
}

/** ARC-RATE-11 activity: not revoked, and no expiry or an expiry strictly later than `now`. */
export function isManualRateActive(rate: ManualRate, now: Date): boolean {
  return rate.revokedAt === null && (rate.expiresAt === null || Date.parse(rate.expiresAt) > now.getTime());
}

function newerFirst(a: ManualRate, b: ManualRate): number {
  const byCreatedAt = Date.parse(b.createdAt) - Date.parse(a.createdAt);
  if (byCreatedAt !== 0) return byCreatedAt;
  return a.id < b.id ? 1 : a.id > b.id ? -1 : 0;
}

/** ARC-RATE-11 precedence: among active entries the newest `createdAt` wins per mode (ties: greater `id`). */
export function selectActiveManualRates(entries: readonly ManualRate[], now: Date): ActiveManualRates {
  const active = entries.filter((entry) => isManualRateActive(entry, now)).sort(newerFirst);
  return {
    OVERRIDE: active.find((entry) => entry.mode === 'OVERRIDE') ?? null,
    FALLBACK: active.find((entry) => entry.mode === 'FALLBACK') ?? null,
  };
}

export function createManualRateService({ repository, clock, ids, isKnownCode }: ManualRateServiceDependencies): ManualRateService {
  return {
    create(input: CreateManualRateInput): ManualRate {
      const code = validCode(input.code, isKnownCode);
      if (!isRateString(input.cupPerUnit)) {
        throw new ManualRateError('INVALID_RATE', 'cupPerUnit must be a positive plain decimal rate (ARC-NUM-3)');
      }
      if (!isManualRateMode(input.mode)) throw new ManualRateError('INVALID_MODE', 'mode must be OVERRIDE or FALLBACK');
      if (typeof input.reason !== 'string') throw new ManualRateError('INVALID_REASON', 'reason is mandatory');
      const reason = input.reason.trim();
      const reasonLength = characterLength(reason);
      if (reasonLength < 1 || reasonLength > MANUAL_RATE_REASON_MAX_LENGTH) {
        throw new ManualRateError('INVALID_REASON', 'reason must be 1–500 characters after trimming');
      }
      if (typeof input.createdBy !== 'string' || !MANUAL_RATE_CREATED_BY_PATTERN.test(input.createdBy)) {
        throw new ManualRateError('INVALID_CREATED_BY', 'createdBy must be admin:<ADMIN_USERNAME>');
      }
      const createdAt = clock.now().toISOString();
      let expiresAt: string | null = null;
      if (input.expiresAt !== undefined && input.expiresAt !== null) {
        if (!isUtcIsoTimestamp(input.expiresAt)) {
          throw new ManualRateError('INVALID_EXPIRES_AT', 'expiresAt must be an ISO-8601 UTC timestamp with milliseconds');
        }
        if (Date.parse(input.expiresAt) <= Date.parse(createdAt)) {
          throw new ManualRateError('INVALID_EXPIRES_AT', 'expiresAt must be later than createdAt');
        }
        expiresAt = input.expiresAt;
      }
      const rate: ManualRate = {
        id: ids.newId(),
        code,
        cupPerUnit: input.cupPerUnit,
        mode: input.mode,
        reason,
        createdBy: input.createdBy,
        createdAt,
        expiresAt,
        revokedAt: null,
      };
      repository.insert(rate);
      return rate;
    },

    revoke(id: string): ManualRate {
      const existing = repository.findById(id);
      if (existing === null) throw new ManualRateError('NOT_FOUND', 'Manual rate not found');
      if (existing.revokedAt !== null) throw new ManualRateError('ALREADY_REVOKED', 'Manual rate is already revoked');
      repository.setRevokedAt(id, clock.now().toISOString());
      const revoked = repository.findById(id);
      if (revoked === null) throw new ManualRateError('NOT_FOUND', 'Manual rate not found');
      return revoked;
    },

    activeFor(code: QuotableCurrencyCode, now: Date): ActiveManualRates {
      const validatedCode = validCode(code, isKnownCode);
      if (!(now instanceof Date) || Number.isNaN(now.getTime())) throw new ManualRateError('INVALID_NOW', 'now must be a valid Date');
      return selectActiveManualRates(repository.history(validatedCode), now);
    },

    history(code: QuotableCurrencyCode): readonly ManualRate[] {
      return repository.history(validCode(code, isKnownCode));
    },
  };
}

/** A manual quote: the normalized ARC-RATE-2 quote plus its ARC-RATE-11 provenance. */
export interface ManualRateQuote extends RateQuote {
  readonly code: QuotableCurrencyCode;
  readonly source: 'manual';
  readonly isMock: false;
  /** The manual entry id (also the quote's `sourceRef`). */
  readonly manualRateId: string;
  readonly mode: ManualRateMode;
  readonly createdBy: string;
  readonly reason: string;
  readonly expiresAt: string | null;
}

export interface ManualRateSet extends RateSet {
  readonly quotes: readonly ManualRateQuote[];
}

/** The entry was observed and obtained when it was entered, so both quote timestamps are its `createdAt`. */
export function toManualRateQuote(rate: ManualRate): ManualRateQuote {
  return {
    code: rate.code,
    cupPerUnit: rate.cupPerUnit,
    observedAt: rate.createdAt,
    fetchedAt: rate.createdAt,
    source: 'manual',
    sourceRef: rate.id,
    isMock: false,
    manualRateId: rate.id,
    mode: rate.mode,
    createdBy: rate.createdBy,
    reason: rate.reason,
    expiresAt: rate.expiresAt,
  };
}
