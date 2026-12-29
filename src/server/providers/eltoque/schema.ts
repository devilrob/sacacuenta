/** Author: Roberto Martin — www.getconnection.us */

import { isUsableInstrument, type InstrumentKind, type ProviderAnswer, type PublishedInstrument, type RateCalculation } from '../../../domain/rates/catalog';
import { ProviderInvalidResponse } from '../../../domain/rates/errors';
import { CUP_PER_UNIT_PATTERN } from '../../../domain/rates/model';
import { JsonNumber } from './json';

/**
 * Reading of the `GET /v2/tasas` answer (official OpenAPI document, version 2.0.0). Pure: untrusted JSON read by `json.ts` goes in, a `ProviderAnswer` or a
 * `ProviderInvalidResponse` comes out. Error messages are constants: no upstream text is ever echoed.
 *
 * Tolerant where the provider may grow (unknown fields, types and codes are accepted), strict where a price depends on it:
 * - one malformed entry is reported and skipped, and the others are kept;
 * - an answer without a usable date, or without a single usable rate, is rejected whole;
 * - published numbers are never rounded or adjusted: one with more precision than a rate can hold is a malformed entry.
 */

/** How far ahead of this server's clock an answer may be dated. */
export const CLOCK_TOLERANCE_MS = 120_000;
const MAX_ENTRIES = 500;
const TIME_ZONE = 'America/Havana';
const CODE = /^[A-Z][A-Z0-9_]{1,31}$/;
/** Control and invisible formatting characters: a name is shown to people. */
const UNSAFE_NAME = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;
const KINDS: ReadonlyMap<unknown, InstrumentKind> = new Map([['divisa', 'CURRENCY'], ['metodo_pago', 'PAYMENT_METHOD'], ['cripto', 'CRYPTO']]);
const CALCULATIONS: ReadonlyMap<unknown, RateCalculation> = new Map([['mediana', 'MEDIAN'], ['ema', 'EMA']]);

const invalid = (): ProviderInvalidResponse => new ProviderInvalidResponse();

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * The provider documents every date as Havana time. The conversion uses the zone's real rules through `Intl`, with the zone named, so it
 * never depends on the timezone of the process.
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
 * Every instant whose Havana civil time is exactly the requested one: none (DST gap), one (unambiguous) or two (DST overlap).
 * `civilAsUtcMs` is the requested civil time written as if it were UTC. A real offset applying to the civil time can only be one of the two offsets in force a day before and a day after it (the zone has at most one transition in that window), so each one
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

/** The instants of a documented `YYYY-MM-DD` and `HH:MM:SS` pair. */
function instantsOf(date: unknown, time: unknown): number[] {
  const day = typeof date === 'string' ? /^(\d{4})-(\d{2})-(\d{2})$/.exec(date) : null;
  const clock = typeof time === 'string' ? /^([01]\d|2[0-3]):([0-5]\d):([0-5]\d)$/.exec(time) : null;
  if (day === null || clock === null) throw invalid();
  const civil = new Date(0);
  civil.setUTCFullYear(Number(day[1]), Number(day[2]) - 1, Number(day[3]));
  civil.setUTCHours(Number(clock[1]), Number(clock[2]), Number(clock[3]), 0);
  // An impossible day (2026-02-31) rolls over to another one: reject it.
  if (civil.toISOString().slice(0, 10) !== date) throw invalid();
  return havanaInstantsFor(civil.getTime());
}

/** When the provider answered. In the hour that repeats every autumn, the instant next to our own clock. */
function answeredAt(body: Record<string, unknown>, receivedMs: number): number {
  const instants = instantsOf(body['fecha'], body['hora']);
  const candidates = instants.length < 2 ? instants : instants.filter((instant) => Math.abs(instant - receivedMs) <= CLOCK_TOLERANCE_MS);
  const [answered] = candidates;
  if (candidates.length !== 1 || answered === undefined) throw invalid();
  if (answered - receivedMs > CLOCK_TOLERANCE_MS) throw new ProviderInvalidResponse('Rate provider answer is dated in the future', 'CLOCK');
  return answered;
}

/** The end of the 24 h window the rates describe (`ventana.hasta`), or the answer time when the provider leaves the window out. */
function observedAt(body: Record<string, unknown>, answered: number): number {
  const window = body['ventana'];
  if (window === undefined || window === null) return answered;
  if (!isPlainObject(window) || typeof window['hasta'] !== 'string') throw invalid();
  const [date, time, ...rest] = window['hasta'].split(' ');
  if (rest.length > 0) throw invalid();
  const instants = instantsOf(date, time).filter((instant) => instant <= answered + CLOCK_TOLERANCE_MS);
  if (instants.length === 0) throw invalid();
  return Math.max(...instants);
}

/** Far beyond any price, and small enough to write out in full. */
const MAX_EXPONENT = 30;

/**
 * A JSON number as an exact decimal string of the rate grammar (at most 9 integer and 6 fractional digits), or `null`. It works on the digits that were
 * sent and never on a floating-point value, so nothing is rounded: `500.00000000000001` is refused, while `500.0` and `5e2` are exactly 500.
 */
export function exactRate(value: unknown): string | null {
  const parts = value instanceof JsonNumber ? /^([0-9]+)(?:\.([0-9]+))?(?:[eE]([+-]?[0-9]+))?$/.exec(value.source) : null;
  if (parts === null) return null;
  const [, whole = '', fraction = '', power = '0'] = parts;
  const exponent = Number(power);
  if (Math.abs(exponent) > MAX_EXPONENT) return null;
  const digits = '0'.repeat(MAX_EXPONENT) + whole + fraction + '0'.repeat(MAX_EXPONENT);
  const point = MAX_EXPONENT + whole.length + exponent;
  const integer = digits.slice(0, point).replace(/^0+(?=[0-9])/, '');
  const decimals = digits.slice(point).replace(/0+$/, '');
  const text = decimals === '' ? integer : `${integer}.${decimals}`;
  return CUP_PER_UNIT_PATTERN.test(text) && /[1-9]/.test(text) ? text : null;
}

function nameOf(value: unknown, code: string): string {
  const name = typeof value === 'string' ? value.trim() : '';
  return name === '' || [...name].length > 80 || UNSAFE_NAME.test(name) ? code : name;
}

export function parseCurrentRates(body: unknown, receivedAt: Date): ProviderAnswer {
  if (!isPlainObject(body)) throw invalid();
  if (body['zona_horaria'] !== undefined && body['zona_horaria'] !== TIME_ZONE) throw invalid();
  const observed = observedAt(body, answeredAt(body, receivedAt.getTime()));
  const entries = body['tasas'];
  if (!Array.isArray(entries) || entries.length > MAX_ENTRIES) throw invalid();

  const instruments = new Map<string, PublishedInstrument>();
  const rejected = new Set<string>();
  /** Entries of each readable code. */
  const seen = new Map<string, number>();
  let unidentified = 0;
  for (const entry of entries as unknown[]) {
    const code = isPlainObject(entry) ? entry['moneda'] : undefined;
    if (!isPlainObject(entry) || typeof code !== 'string' || !CODE.test(code) || code === 'CUP') {
      unidentified += 1;
      continue;
    }
    // The same code twice is a contradiction: neither value is trusted.
    const times = (seen.get(code) ?? 0) + 1;
    seen.set(code, times);
    if (times > 1) {
      instruments.delete(code);
      rejected.add(code);
      continue;
    }
    const kind = KINDS.get(entry['tipo']) ?? 'OTHER';
    const usable = isUsableInstrument(kind, code);
    const cupPerUnit = usable ? exactRate(entry['valor']) : null;
    if (usable && cupPerUnit === null) rejected.add(code);
    else instruments.set(code, { code, name: nameOf(entry['nombre'], code), kind, calculation: CALCULATIONS.get(entry['calculo']) ?? null, cupPerUnit });
  }
  if (![...instruments.values()].some((instrument) => instrument.cupPerUnit !== null)) throw invalid();
  const repeated = [...seen.values()].reduce((total, times) => (times > 1 ? total + times : total), 0);
  return { observedAt: new Date(observed).toISOString(), receivedAt: receivedAt.toISOString(), instruments: [...instruments.values()], rejectedCodes: [...rejected], unidentified, received: entries.length, repeated };
}
