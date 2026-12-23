/** Author: Roberto Martin — www.getconnection.us */

import { ProviderInvalidResponse } from '../../../domain/rates/errors';
import { CUP_PER_UNIT_PATTERN, type RateQuote } from '../../../domain/rates/model';

/**
 * Strict validation and normalization of the `GET /v1/trmi` 200 body (5 and 12).
 * Everything here is pure: untrusted upstream JSON goes in, normalized `RateQuote` values (or `ProviderInvalidResponse`) come out.
 * Error messages are constants: no upstream value, key name or credential is ever echoed (ARC-SEC-12).
 */

/**
 * The only provider keys the evidence maps to a registry code (contract section 5: `USD` and `MLC`, identical names,
 * OBSERVED_AND_MAPPABLE). `ECU`, `USDT_TRC20`, `TRX`, `BTC` and every other key are NOT mapped, `ZELLE` / `CLA` / `EUR` /
 * `CAD` / `MXN` are not inferred, and no alias exists (section 12; project: no alias decision).
 */
export const ELTOQUE_MAPPED_CODES = ['USD', 'MLC'] as const;
export type EltoqueMappedCode = (typeof ELTOQUE_MAPPED_CODES)[number];

export const ELTOQUE_SOURCE = 'eltoque';

export interface EltoqueSnapshot {
  /** Provider payload clock read as `America/Havana` civil time, as ISO-8601 UTC (see `observedAtFromClock`). */
  readonly observedAt: string;
  /** Mapped, validated decimal strings keyed by registry code. */
  readonly rates: ReadonlyMap<EltoqueMappedCode, string>;
}

const invalid = (): ProviderInvalidResponse => new ProviderInvalidResponse();

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function integerInRange(value: unknown, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) throw invalid();
  return value;
}

/**
 * The payload states `date`, `hour`, `minutes`, `seconds` and no timezone; SacaCuenta
 * reads them as civil time in the IANA zone `America/Havana`. This is an internal SacaCuenta design decision, not a fact documented
 * by the provider (D7). The conversion uses the zone's real rules for the represented date, taken from the runtime's IANA data
 * through an `Intl.DateTimeFormat` with the zone named explicitly, so the result never depends on the process timezone (`TZ`).
 */
const HAVANA_CLOCK = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/Havana',
  hourCycle: 'h23',
  year: 'numeric',
  month: 'numeric',
  day: 'numeric',
  hour: 'numeric',
  minute: 'numeric',
  second: 'numeric',
});
const ONE_DAY_MS = 86_400_000;

/** The Havana civil fields of an instant, expressed as the epoch milliseconds those same fields would have in UTC. */
function havanaCivilAsUtcMs(instantMs: number): number {
  const field = new Map(HAVANA_CLOCK.formatToParts(new Date(instantMs)).map((part) => [part.type, Number(part.value)]));
  const civil = new Date(0);
  civil.setUTCFullYear(field.get('year') ?? Number.NaN, (field.get('month') ?? Number.NaN) - 1, field.get('day'));
  civil.setUTCHours(field.get('hour') ?? Number.NaN, field.get('minute'), field.get('second'), 0);
  return civil.getTime();
}

/**
 * Every instant whose Havana civil time is exactly the requested one: none (DST gap, D4), one (unambiguous, D2) or two (DST overlap,
 * D5). `civilAsUtcMs` is the requested civil time written as if it were UTC. A real offset applying to the civil time can only be one
 * of the two offsets in force a day before and a day after it (the zone has at most one transition in that window), so each one
 * yields a candidate instant, and a candidate counts only if it round-trips to the same civil time.
 */
function havanaInstantsFor(civilAsUtcMs: number): number[] {
  const offsets = new Set([ONE_DAY_MS * -1, ONE_DAY_MS].map((shift) => {
    const probe = civilAsUtcMs + shift;
    return havanaCivilAsUtcMs(probe) - probe;
  }));
  const instants = new Set<number>();
  for (const offset of offsets) {
    const candidate = civilAsUtcMs - offset;
    if (havanaCivilAsUtcMs(candidate) === civilAsUtcMs) instants.add(candidate);
  }
  return [...instants];
}

/**
 * `observedAt` is the single UTC instant of the payload's civil fields read in `America/Havana` (D1-D2). Never read as UTC and never
 * replaced, normalized or clamped by `fetchedAt` (D3). A civil time that does not exist (D4) or is ambiguous (D5, the payload carries
 * nothing to choose between the two instants) is rejected, and so is an unambiguous instant later than `fetchedAt` (D6); an instant
 * equal to or earlier than `fetchedAt` is not rejected by D6. The provider supplies whole seconds only; `.000Z` is a representation.
 */
function observedAtFromClock(date: unknown, hour: unknown, minutes: unknown, seconds: unknown, fetchedAt: Date): string {
  if (typeof date !== 'string') throw invalid();
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (match === null) throw invalid();
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const h = integerInRange(hour, 0, 23);
  const m = integerInRange(minutes, 0, 59);
  const s = integerInRange(seconds, 0, 59);
  const civil = new Date(0);
  civil.setUTCFullYear(year, month - 1, day);
  civil.setUTCHours(h, m, s, 0);
  // The civil fields are only a calendar carrier here; an impossible calendar day (2026-02-31) rolls over, so reject it instead of accepting another day.
  if (civil.getUTCFullYear() !== year || civil.getUTCMonth() !== month - 1 || civil.getUTCDate() !== day) throw invalid();
  const instants = havanaInstantsFor(civil.getTime());
  const [observed] = instants;
  if (instants.length !== 1 || observed === undefined) throw invalid();
  if (observed > fetchedAt.getTime()) throw invalid();
  return new Date(observed).toISOString();
}

/**
 * A JSON number becomes a decimal string through its shortest round-trip form, which is exact for the ARC-NUM-3 grammar
 * (at most 9 integer + 6 fractional digits, 15 significant digits, so a double round-trips). Exponent forms (`1e21`, `1e-7`),
 * negative, zero, NaN/Infinity, more than 6 fractional digits or more than 9 integer digits do not match the grammar and are
 * rejected, never rounded.
 */
export function decimalStringFromNumber(value: unknown): string {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) throw invalid();
  const text = String(value);
  if (!CUP_PER_UNIT_PATTERN.test(text) || !/[1-9]/.test(text)) throw invalid();
  return text;
}

/**
 * Validates the parsed body. Required: `date` (calendar date), `hour` / `minutes` / `seconds` (integers in range) and `tasas`
 * (a plain object whose every value is a finite number: the key set is open, contract section 4). Unknown extra top-level
 * fields are ignored and never read. Only the mapped keys present are converted (strictly: positive, ARC-NUM-3); a body with
 * no mapped key is invalid because it carries no usable rate.
 */
export function parseEltoqueBody(body: unknown, fetchedAt: Date): EltoqueSnapshot {
  if (!isPlainObject(body)) throw invalid();
  const observedAt = observedAtFromClock(body['date'], body['hour'], body['minutes'], body['seconds'], fetchedAt);
  const tasas = body['tasas'];
  if (!isPlainObject(tasas)) throw invalid();
  for (const value of Object.values(tasas)) {
    if (typeof value !== 'number' || !Number.isFinite(value)) throw invalid();
  }
  const rates = new Map<EltoqueMappedCode, string>();
  for (const code of ELTOQUE_MAPPED_CODES) {
    if (Object.prototype.hasOwnProperty.call(tasas, code)) rates.set(code, decimalStringFromNumber(tasas[code]));
  }
  if (rates.size === 0) throw invalid();
  return Object.freeze({ observedAt, rates });
}

/** Builds the normalized quotes: `source: "eltoque"`, `isMock: false`, provider timestamp as `observedAt`, client time as `fetchedAt`. */
export function toQuotes(snapshot: EltoqueSnapshot, fetchedAt: Date): readonly RateQuote[] {
  return [...snapshot.rates].map(([code, cupPerUnit]) => ({
    code,
    cupPerUnit,
    observedAt: snapshot.observedAt,
    fetchedAt: fetchedAt.toISOString(),
    source: ELTOQUE_SOURCE,
    isMock: false,
  }));
}
