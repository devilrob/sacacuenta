/** Author: Roberto Martin — www.getconnection.us */
import { ROUNDING_MODES, type AmountBasis, type MarginMode, type RoundingMode } from '../../domain/calc';
import { INVENTORY_LIMITS, PERSONAL_RATE_SNAPSHOT_SOURCE, USER_RATE_SNAPSHOT_SOURCE, type AcquisitionRateSnapshot, type CalendarDate, type EntityId } from '../../domain/inventory/model';
import { ACQUISITION_BASIS_FIELDS, CorrectionReasonInvalidError, PRODUCT_PATCH_FIELDS, normalizeCorrectionReason } from '../../domain/inventory/mutations';
import { INVENTORY_LIST_LIMITS, type InventoryListQuery, type NewAcquisition, type NewAdditionalCost, type NewProduct, type ProductPatch, type SeenProduct } from '../../domain/inventory/repository';
import type { CurrencyCode } from '../../domain/rates/currencies';
import { isAcceptedCurrency } from '../rates/currencies';

/**
 * Request schemas of the product API (ARC-API-3/7/9, ARC-SEC-7, ARC-NUM-3/8, ARC-ENT-8/9/10). Pure boundary
 * validation of already-parsed JSON: no I/O and no clock of its own (the caller passes `now`, ARC-LAYER-1 style).
 *
 * - Unknown fields are rejected, never dropped (`UNKNOWN_FIELD`); ownership never comes from a body, so `userId`,
 *   `id` and timestamps are unknown fields too (ARC-API-10).
 * - Decimals are strings in the ARC-NUM-3 grammar of their kind and are returned EXACTLY as accepted (ARC-NUM-8
 *   verbatim form: `710.00` stays `710.00`); they are never converted to a JavaScript number.
 * - Failures are `{ path, code, message }` with the ARC-API-7 field codes; messages are fixed per code and never echo
 *   the submitted value. At most 20 issues are reported.
 * - A PATCH naming an acquisition-basis field is `BASIS_FIELD_IMMUTABLE` before any other check (the basis changes only
 *   through a correction, ARC-COST-3).
 * - Creation defaults (service defaults, no DB defaults): `marginMode` `MARKUP_ON_COST`, `roundingMode`
 *   `HALF_UP` and `roundingStep` `1`, `notes` `null`, no additional costs. `amountBasis` has no default.
 * - The origin of a rate snapshot is never taken from the body. It may bring a `reference` that the server gave with a
 *   rate of the site, `recordedIn` (the acquisition version that already has it) or `personal: true` (the reader's own);
 *   whoever calls verifies the first two, and what is not verified is `source: "user"`, unknown. A CUP purchase has no
 *   snapshot (ARC-COST-9). Rates are never read here.
 */

export type FieldIssueCode =
  | 'REQUIRED'
  | 'INVALID_TYPE'
  | 'INVALID_FORMAT'
  | 'INVALID_DECIMAL'
  | 'INVALID_ENUM'
  | 'OUT_OF_RANGE'
  | 'TOO_SHORT'
  | 'TOO_LONG'
  | 'BEFORE_LAST_PURCHASE'
  | 'UNKNOWN_FIELD';

export interface FieldIssue {
  readonly path: string;
  readonly code: FieldIssueCode;
  readonly message: string;
}

/** ARC-API-7: at most 20 entries in `details.fields`. */
export const MAX_FIELD_ISSUES = 20;

const FIELD_MESSAGES: Record<FieldIssueCode, string> = {
  REQUIRED: 'This field is required.',
  INVALID_TYPE: 'This field has the wrong type.',
  INVALID_FORMAT: 'This field has an invalid format.',
  INVALID_DECIMAL: 'This field must be a plain decimal string.',
  INVALID_ENUM: 'This field must be one of the allowed values.',
  OUT_OF_RANGE: 'This field is out of range.',
  TOO_SHORT: 'This field is too short.',
  TOO_LONG: 'This field is too long.',
  BEFORE_LAST_PURCHASE: 'This date is before the purchase that the product already has.',
  UNKNOWN_FIELD: 'This field is not allowed.',
};

export type SchemaResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly code: 'VALIDATION_FAILED'; readonly issues: readonly FieldIssue[] }
  | { readonly ok: false; readonly code: 'BASIS_FIELD_IMMUTABLE' };

const MARGIN_MODES: readonly MarginMode[] = Object.freeze(['MARKUP_ON_COST', 'MARGIN_ON_PRICE']);
const AMOUNT_BASES: readonly AmountBasis[] = Object.freeze(['PER_UNIT', 'PER_LOT']);

/** Service creation defaults. */
export const PRODUCT_CREATION_DEFAULTS = Object.freeze({
  marginMode: 'MARKUP_ON_COST' as MarginMode,
  roundingMode: 'HALF_UP' as RoundingMode,
  roundingStep: '1',
});

/* ------------------------------------------------------------------------------------------------------------------ */
/* Decimal kinds (ARC-NUM-3)                                                                                           */
/* ------------------------------------------------------------------------------------------------------------------ */

interface DecimalKind {
  readonly integerDigits: number;
  readonly fractionDigits: number;
  /** `true`: the value must be > 0; `false`: ≥ 0. */
  readonly positive: boolean;
}

const RATE: DecimalKind = { integerDigits: 9, fractionDigits: 6, positive: true };
const PURCHASE_AMOUNT: DecimalKind = { integerDigits: 12, fractionDigits: 6, positive: true };
const ADDITIONAL_COST_AMOUNT: DecimalKind = { integerDigits: 12, fractionDigits: 6, positive: false };
const ROUNDING_STEP: DecimalKind = { integerDigits: 9, fractionDigits: 6, positive: true };
const PERCENT: DecimalKind = { integerDigits: 5, fractionDigits: 4, positive: false };

/** Plain decimal notation: no sign, exponent, whitespace, separator or leading zero (`0` and `0.x` are fine). */
const PLAIN_DECIMAL = /^(0|[1-9][0-9]*)(\.[0-9]+)?$/;

/** Checks a decimal string of `kind`; `null` when valid. Grammar and fractional-digit violations are `INVALID_DECIMAL`. */
function decimalIssue(text: string, kind: DecimalKind): FieldIssueCode | null {
  const match = PLAIN_DECIMAL.exec(text);
  if (match === null) return 'INVALID_DECIMAL';
  const integer = match[1] as string;
  const fraction = match[2] === undefined ? '' : match[2].slice(1);
  if (fraction.length > kind.fractionDigits) return 'INVALID_DECIMAL';
  if (integer.length > kind.integerDigits) return 'OUT_OF_RANGE';
  if (kind.positive && !/[1-9]/.test(text)) return 'OUT_OF_RANGE';
  return null;
}

/** ARC-NUM-3 percent range for the mode: `MARKUP_ON_COST` 0 ≤ p ≤ 10 000, `MARGIN_ON_PRICE` 0 ≤ p < 100. */
function percentInRange(text: string, mode: MarginMode): boolean {
  const [integer = '', fraction = ''] = text.split('.');
  const whole = Number.parseInt(integer, 10); // at most 5 digits: exact
  if (mode === 'MARGIN_ON_PRICE') return whole < 100;
  return whole < 10000 || (whole === 10000 && !/[1-9]/.test(fraction));
}

/* ------------------------------------------------------------------------------------------------------------------ */
/* Dates (ARC-ENT-1(b), ARC-ENT-9)                                                                                     */
/* ------------------------------------------------------------------------------------------------------------------ */

const CALENDAR_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

function isCalendarDate(text: string): boolean {
  const match = CALENDAR_DATE.exec(text);
  if (match === null) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year < 1 || month < 1 || month > 12 || day < 1) return false;
  const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1] as number;
  return day <= days;
}

/**
 * ARC-ENT-9: `purchasedAt` is not later than today + 1 day, "today" being the UTC calendar date of `now` (the injected
 * clock). Migration 0004 leaves this rule to the entry point because a CHECK cannot read the time.
 */
export function latestPurchaseDate(now: Date): CalendarDate {
  const next = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1));
  return next.toISOString().slice(0, 10);
}

/* ------------------------------------------------------------------------------------------------------------------ */
/* Collector                                                                                                           */
/* ------------------------------------------------------------------------------------------------------------------ */

type Json = Record<string, unknown>;

function isObject(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function has(object: Json, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(object, key);
}

function join(path: string, key: string): string {
  return path === '' ? key : `${path}.${key}`;
}

/** Code-point length, as SQLite `length()` counts TEXT (the storage backstop of migration 0004). */
function codePoints(text: string): number {
  return [...text].length;
}

class Issues {
  readonly list: FieldIssue[] = [];

  add(path: string, code: FieldIssueCode): void {
    this.list.push({ path, code, message: FIELD_MESSAGES[code] });
  }

  get empty(): boolean {
    return this.list.length === 0;
  }

  /** Rejects every key of `object` outside `allowed`. */
  unknown(object: Json, path: string, allowed: readonly string[]): void {
    for (const key of Object.keys(object)) if (!allowed.includes(key)) this.add(join(path, key), 'UNKNOWN_FIELD');
  }

  /** A present value (`undefined` = absent); `REQUIRED` when missing and required. */
  field(object: Json, path: string, key: string, required: boolean): unknown {
    if (has(object, key)) return object[key];
    if (required) this.add(join(path, key), 'REQUIRED');
    return undefined;
  }

  /** A string trimmed and then 1…`max` code points long. */
  trimmedText(value: unknown, path: string, max: number): string | undefined {
    if (typeof value !== 'string') return this.wrongType(path);
    const trimmed = value.trim();
    const length = codePoints(trimmed);
    if (length === 0) return this.fail(path, 'TOO_SHORT');
    if (length > max) return this.fail(path, 'TOO_LONG');
    return trimmed;
  }

  integer(value: unknown, path: string, min: number, max: number): number | undefined {
    if (typeof value !== 'number' || !Number.isInteger(value)) return this.wrongType(path);
    if (value < min || value > max) return this.fail(path, 'OUT_OF_RANGE');
    return value;
  }

  decimal(value: unknown, path: string, kind: DecimalKind): string | undefined {
    if (typeof value !== 'string') return this.wrongType(path);
    const issue = decimalIssue(value, kind);
    return issue === null ? value : this.fail(path, issue);
  }

  member<T extends string>(value: unknown, path: string, allowed: readonly T[]): T | undefined {
    if (typeof value !== 'string') return this.wrongType(path);
    return (allowed as readonly string[]).includes(value) ? (value as T) : this.fail(path, 'INVALID_ENUM');
  }

  currency(value: unknown, path: string): CurrencyCode | undefined {
    if (typeof value !== 'string') return this.wrongType(path);
    return isAcceptedCurrency(value) ? (value as CurrencyCode) : this.fail(path, 'INVALID_ENUM');
  }

  object(value: unknown, path: string): Json | undefined {
    return isObject(value) ? value : this.wrongType(path);
  }

  array(value: unknown, path: string): readonly unknown[] | undefined {
    return Array.isArray(value) ? value : this.wrongType(path);
  }

  wrongType(path: string): undefined {
    return this.fail(path, 'INVALID_TYPE');
  }

  fail(path: string, code: FieldIssueCode): undefined {
    this.add(path, code);
    return undefined;
  }

  result<T>(value: () => T): SchemaResult<T> {
    if (!this.empty) return { ok: false, code: 'VALIDATION_FAILED', issues: this.list.slice(0, MAX_FIELD_ISSUES) };
    return { ok: true, value: value() };
  }
}

/* ------------------------------------------------------------------------------------------------------------------ */
/* Shared parts                                                                                                        */
/* ------------------------------------------------------------------------------------------------------------------ */

const ACQUISITION_FIELDS = ['purchaseAmount', 'purchaseCurrency', 'amountBasis', 'quantityPurchased', 'purchasedAt', 'rateSnapshot'] as const;
const RATE_SNAPSHOT_FIELDS = ['cupPerUnit', 'reference', 'recordedIn', 'personal'] as const;
const MAX_REFERENCE_LENGTH = 1024;
const ADDITIONAL_COST_FIELDS = ['label', 'amount', 'currency', 'basis'] as const;

/** What a body says about the origin of its rate. It is a claim: only the caller can verify it. */
export type RateClaim = { readonly kind: 'reference'; readonly reference: string } | { readonly kind: 'recordedIn'; readonly acquisitionId: EntityId };
/** The verified snapshot for a claim, or `null` when it does not hold. */
export type RateVerifier = (claim: RateClaim, purchase: { readonly currency: CurrencyCode; readonly cupPerUnit: string; readonly purchasedAt: CalendarDate }) => AcquisitionRateSnapshot | null;
const NOTHING_VERIFIED: RateVerifier = () => null;

type RateOrigin = RateClaim | { readonly kind: 'personal' } | { readonly kind: 'none' };

/** The one origin a snapshot claims; two at once contradict each other. */
function rateOriginOf(issues: Issues, snapshot: Json, path: string): RateOrigin | undefined {
  const claimed = ['reference', 'recordedIn', 'personal'].filter((key) => has(snapshot, key));
  if (claimed.length === 0) return { kind: 'none' };
  if (claimed.length > 1) return issues.fail(path, 'INVALID_FORMAT');
  const key = claimed[0] as string;
  const value = snapshot[key];
  if (key === 'personal') return value === true ? { kind: 'personal' } : issues.wrongType(join(path, key));
  if (typeof value !== 'string') return issues.wrongType(join(path, key));
  if (value.length > MAX_REFERENCE_LENGTH) return issues.fail(join(path, key), 'TOO_LONG');
  return key === 'reference' ? { kind: 'reference', reference: value } : { kind: 'recordedIn', acquisitionId: value };
}

function acquisitionOf(issues: Issues, raw: unknown, path: string, now: Date, verify: RateVerifier): NewAcquisition | undefined {
  const object = issues.object(raw, path);
  if (object === undefined) return undefined;
  issues.unknown(object, path, ACQUISITION_FIELDS);
  const at = (key: string): string => join(path, key);

  const rawAmount = issues.field(object, path, 'purchaseAmount', true);
  const purchaseAmount = rawAmount === undefined ? undefined : issues.decimal(rawAmount, at('purchaseAmount'), PURCHASE_AMOUNT);
  const rawCurrency = issues.field(object, path, 'purchaseCurrency', true);
  const purchaseCurrency = rawCurrency === undefined ? undefined : issues.currency(rawCurrency, at('purchaseCurrency'));
  const rawBasis = issues.field(object, path, 'amountBasis', true);
  const amountBasis = rawBasis === undefined ? undefined : issues.member(rawBasis, at('amountBasis'), AMOUNT_BASES);
  const rawQuantity = issues.field(object, path, 'quantityPurchased', true);
  const quantityPurchased =
    rawQuantity === undefined ? undefined : issues.integer(rawQuantity, at('quantityPurchased'), 1, INVENTORY_LIMITS.quantityPurchasedMax);

  let purchasedAt: string | undefined;
  const rawDate = issues.field(object, path, 'purchasedAt', true);
  if (rawDate !== undefined) {
    if (typeof rawDate !== 'string') issues.wrongType(at('purchasedAt'));
    else if (!isCalendarDate(rawDate)) issues.fail(at('purchasedAt'), 'INVALID_FORMAT');
    else if (rawDate > latestPurchaseDate(now)) issues.fail(at('purchasedAt'), 'OUT_OF_RANGE');
    else purchasedAt = rawDate;
  }

  let cupPerUnit: string | null | undefined = null;
  let origin: RateOrigin | undefined = { kind: 'none' };
  const rawSnapshot = issues.field(object, path, 'rateSnapshot', false);
  if (rawSnapshot !== undefined && rawSnapshot !== null) {
    cupPerUnit = undefined;
    const snapshot = issues.object(rawSnapshot, at('rateSnapshot'));
    if (snapshot !== undefined) {
      issues.unknown(snapshot, at('rateSnapshot'), RATE_SNAPSHOT_FIELDS);
      const rawRate = issues.field(snapshot, at('rateSnapshot'), 'cupPerUnit', true);
      cupPerUnit = rawRate === undefined ? undefined : issues.decimal(rawRate, join(at('rateSnapshot'), 'cupPerUnit'), RATE);
      origin = rateOriginOf(issues, snapshot, at('rateSnapshot'));
    }
    // ARC-COST-9: a CUP purchase has no snapshot (the rate is 1 by definition).
    if (purchaseCurrency === 'CUP') issues.wrongType(at('rateSnapshot'));
  }

  if (
    purchaseAmount === undefined ||
    purchaseCurrency === undefined ||
    amountBasis === undefined ||
    quantityPurchased === undefined ||
    purchasedAt === undefined ||
    cupPerUnit === undefined ||
    origin === undefined
  ) {
    return undefined;
  }
  const snapshotOf = (rate: string, from: RateOrigin): AcquisitionRateSnapshot => {
    const unverified = (source: string): AcquisitionRateSnapshot => ({ cupPerUnit: rate, source, isMock: false });
    if (from.kind === 'personal') return unverified(PERSONAL_RATE_SNAPSHOT_SOURCE);
    return (from.kind === 'none' ? null : verify(from, { currency: purchaseCurrency, cupPerUnit: rate, purchasedAt })) ?? unverified(USER_RATE_SNAPSHOT_SOURCE);
  };
  return {
    purchaseAmount,
    purchaseCurrency,
    amountBasis,
    quantityPurchased,
    purchasedAt,
    rateSnapshot: cupPerUnit === null ? null : snapshotOf(cupPerUnit, origin),
  };
}

function additionalCostsOf(issues: Issues, raw: unknown, path: string): NewAdditionalCost[] | undefined {
  const array = issues.array(raw, path);
  if (array === undefined) return undefined;
  const costs: NewAdditionalCost[] = [];
  array.forEach((item, index) => {
    const itemPath = `${path}[${index}]`;
    const object = issues.object(item, itemPath);
    if (object === undefined) return;
    issues.unknown(object, itemPath, ADDITIONAL_COST_FIELDS);
    const rawLabel = issues.field(object, itemPath, 'label', true);
    const label = rawLabel === undefined ? undefined : issues.trimmedText(rawLabel, join(itemPath, 'label'), INVENTORY_LIMITS.additionalCostLabelMaxLength);
    const rawAmount = issues.field(object, itemPath, 'amount', true);
    const amount = rawAmount === undefined ? undefined : issues.decimal(rawAmount, join(itemPath, 'amount'), ADDITIONAL_COST_AMOUNT);
    const rawCurrency = issues.field(object, itemPath, 'currency', true);
    const currency = rawCurrency === undefined ? undefined : issues.currency(rawCurrency, join(itemPath, 'currency'));
    const rawBasis = issues.field(object, itemPath, 'basis', true);
    const basis = rawBasis === undefined ? undefined : issues.member(rawBasis, join(itemPath, 'basis'), AMOUNT_BASES);
    if (label !== undefined && amount !== undefined && currency !== undefined && basis !== undefined) costs.push({ label, amount, currency, basis });
  });
  return costs;
}

function notesOf(issues: Issues, raw: unknown, path: string): string | null | undefined {
  if (raw === null) return null;
  if (typeof raw !== 'string') return issues.wrongType(path);
  const length = codePoints(raw);
  // ARC-ENT-1(f): an empty string never stands in for NULL.
  if (length === 0) return issues.fail(path, 'TOO_SHORT');
  if (length > INVENTORY_LIMITS.productNotesMaxLength) return issues.fail(path, 'TOO_LONG');
  return raw;
}

function percentOf(issues: Issues, raw: unknown, path: string, mode: MarginMode | undefined): string | undefined {
  const percent = issues.decimal(raw, path, PERCENT);
  if (percent === undefined || mode === undefined) return undefined;
  return percentInRange(percent, mode) ? percent : issues.fail(path, 'OUT_OF_RANGE');
}

function rootObject(issues: Issues, body: unknown): Json | undefined {
  return issues.object(body, '');
}

/* ------------------------------------------------------------------------------------------------------------------ */
/* POST /api/products                                                                                                  */
/* ------------------------------------------------------------------------------------------------------------------ */

const CREATE_FIELDS = [
  'name',
  'notes',
  'quantityOnHand',
  'marginMode',
  'marginPercent',
  'roundingMode',
  'roundingStep',
  'acquisition',
  'additionalCosts',
] as const;

export function parseCreateProduct(body: unknown, now: Date, verify: RateVerifier = NOTHING_VERIFIED): SchemaResult<NewProduct> {
  const issues = new Issues();
  const object = rootObject(issues, body);
  if (object === undefined) return issues.result(() => undefined as never);
  issues.unknown(object, '', CREATE_FIELDS);

  const rawName = issues.field(object, '', 'name', true);
  const name = rawName === undefined ? undefined : issues.trimmedText(rawName, 'name', INVENTORY_LIMITS.productNameMaxLength);
  const rawNotes = issues.field(object, '', 'notes', false);
  const notes = rawNotes === undefined ? null : notesOf(issues, rawNotes, 'notes');
  const rawQuantity = issues.field(object, '', 'quantityOnHand', true);
  const quantityOnHand = rawQuantity === undefined ? undefined : issues.integer(rawQuantity, 'quantityOnHand', 0, INVENTORY_LIMITS.quantityOnHandMax);
  const rawMode = issues.field(object, '', 'marginMode', false);
  const marginMode = rawMode === undefined ? PRODUCT_CREATION_DEFAULTS.marginMode : issues.member(rawMode, 'marginMode', MARGIN_MODES);
  const rawPercent = issues.field(object, '', 'marginPercent', true);
  const marginPercent = rawPercent === undefined ? undefined : percentOf(issues, rawPercent, 'marginPercent', marginMode);
  const rawRounding = issues.field(object, '', 'roundingMode', false);
  const roundingMode = rawRounding === undefined ? PRODUCT_CREATION_DEFAULTS.roundingMode : issues.member(rawRounding, 'roundingMode', ROUNDING_MODES);
  const rawStep = issues.field(object, '', 'roundingStep', false);
  const roundingStep = rawStep === undefined ? PRODUCT_CREATION_DEFAULTS.roundingStep : issues.decimal(rawStep, 'roundingStep', ROUNDING_STEP);
  const rawAcquisition = issues.field(object, '', 'acquisition', true);
  const acquisition = rawAcquisition === undefined ? undefined : acquisitionOf(issues, rawAcquisition, 'acquisition', now, verify);
  const rawCosts = issues.field(object, '', 'additionalCosts', false);
  const additionalCosts = rawCosts === undefined ? [] : additionalCostsOf(issues, rawCosts, 'additionalCosts');

  return issues.result(() => ({
    name: name as string,
    notes: notes as string | null,
    quantityOnHand: quantityOnHand as number,
    marginMode: marginMode as MarginMode,
    marginPercent: marginPercent as string,
    roundingMode: roundingMode as RoundingMode,
    roundingStep: roundingStep as string,
    acquisition: acquisition as NewAcquisition,
    additionalCosts: additionalCosts as NewAdditionalCost[],
  }));
}

/* ------------------------------------------------------------------------------------------------------------------ */
/* PATCH /api/products/:id                                                                                             */
/* ------------------------------------------------------------------------------------------------------------------ */

/**
 * A non-basis patch (the repository's `ProductPatch`). An omitted field is unchanged and `notes: null` clears the notes;
 * `{}` changes nothing. `marginMode` and `marginPercent` are independently mutable (ARC-ENT-8): each may be sent alone.
 * When both are sent, the pair is checked here; a lone percent is checked against the widest range (any mode). Whether
 * a lone field fits the STORED counterpart needs the current product, so the caller checks the resulting pair with
 * `isValidMarginPair` before writing. Removal ids are passed on unchanged: an id that is not an active cost of this
 * product is `NOT_FOUND`, exactly like a missing one.
 */
export function parseProductPatch(body: unknown): SchemaResult<ProductPatch> {
  if (isObject(body) && Object.keys(body).some((key) => ACQUISITION_BASIS_FIELDS.includes(key))) {
    return { ok: false, code: 'BASIS_FIELD_IMMUTABLE' };
  }
  const issues = new Issues();
  const object = rootObject(issues, body);
  if (object === undefined) return issues.result(() => undefined as never);
  issues.unknown(object, '', PRODUCT_PATCH_FIELDS);
  const patch: { -readonly [K in keyof ProductPatch]: ProductPatch[K] } = {};

  if (has(object, 'name')) patch.name = issues.trimmedText(object['name'], 'name', INVENTORY_LIMITS.productNameMaxLength);
  if (has(object, 'notes')) patch.notes = notesOf(issues, object['notes'], 'notes');
  if (has(object, 'quantityOnHand')) patch.quantityOnHand = issues.integer(object['quantityOnHand'], 'quantityOnHand', 0, INVENTORY_LIMITS.quantityOnHandMax);
  if (has(object, 'marginMode')) patch.marginMode = issues.member(object['marginMode'], 'marginMode', MARGIN_MODES);
  if (has(object, 'marginPercent')) {
    // Alone: the widest range (MARKUP_ON_COST contains MARGIN_ON_PRICE); with a valid mode: that mode's range.
    patch.marginPercent = percentOf(issues, object['marginPercent'], 'marginPercent', has(object, 'marginMode') ? patch.marginMode : 'MARKUP_ON_COST');
  }
  if (has(object, 'roundingMode')) patch.roundingMode = issues.member(object['roundingMode'], 'roundingMode', ROUNDING_MODES);
  if (has(object, 'roundingStep')) patch.roundingStep = issues.decimal(object['roundingStep'], 'roundingStep', ROUNDING_STEP);
  if (has(object, 'addAdditionalCosts')) patch.addAdditionalCosts = additionalCostsOf(issues, object['addAdditionalCosts'], 'addAdditionalCosts');
  if (has(object, 'removeAdditionalCostIds')) {
    const ids = issues.array(object['removeAdditionalCostIds'], 'removeAdditionalCostIds');
    if (ids !== undefined) {
      ids.forEach((id, index) => {
        if (typeof id !== 'string') issues.wrongType(`removeAdditionalCostIds[${index}]`);
      });
      if (issues.empty && new Set(ids).size !== ids.length) issues.fail('removeAdditionalCostIds', 'INVALID_FORMAT');
      patch.removeAdditionalCostIds = ids as EntityId[];
    }
  }
  return issues.result(() => patch);
}

/**
 * ARC-ENT-8 / ARC-NUM-3: is `(mode, percent)` a valid stored margin pair? `percent` must already be a valid percent-kind
 * decimal string (it is compared as text, never as a JavaScript number).
 */
export function isValidMarginPair(mode: MarginMode, percent: string): boolean {
  return percentInRange(percent, mode);
}

/** The issue for a lone margin field that does not fit the stored counterpart; generic, so it never reveals that value. */
export function marginPairIssue(path: 'marginMode' | 'marginPercent'): FieldIssue {
  return { path, code: 'OUT_OF_RANGE', message: FIELD_MESSAGES.OUT_OF_RANGE };
}

/* ------------------------------------------------------------------------------------------------------------------ */
/* POST /api/products/:id/corrections                                                                                  */
/* ------------------------------------------------------------------------------------------------------------------ */

export interface CorrectionRequest {
  readonly acquisition: NewAcquisition;
  /** Already trimmed and 1–500 characters (ARC-COST-8). */
  readonly reason: string;
}

const CORRECTION_FIELDS = ['acquisition', 'reason'] as const;

/** A correction: the complete new acquisition basis plus a mandatory reason, validated by the domain rule itself. */
export function parseCorrection(body: unknown, now: Date, verify: RateVerifier = NOTHING_VERIFIED): SchemaResult<CorrectionRequest> {
  const issues = new Issues();
  const object = rootObject(issues, body);
  if (object === undefined) return issues.result(() => undefined as never);
  issues.unknown(object, '', CORRECTION_FIELDS);
  const rawAcquisition = issues.field(object, '', 'acquisition', true);
  const acquisition = rawAcquisition === undefined ? undefined : acquisitionOf(issues, rawAcquisition, 'acquisition', now, verify);
  let reason: string | undefined;
  const rawReason = issues.field(object, '', 'reason', true);
  if (rawReason !== undefined) {
    if (typeof rawReason !== 'string') issues.wrongType('reason');
    else {
      try {
        reason = normalizeCorrectionReason(rawReason);
      } catch (error) {
        if (!(error instanceof CorrectionReasonInvalidError)) throw error;
        issues.fail('reason', rawReason.trim() === '' ? 'TOO_SHORT' : 'TOO_LONG');
      }
    }
  }
  return issues.result(() => ({ acquisition: acquisition as NewAcquisition, reason: reason as string }));
}

/** Another purchase; `seen` is the product on which it was decided, as the preview gave it. */
export interface PurchaseRequest {
  readonly acquisition: NewAcquisition;
  readonly seen: SeenProduct;
}

/** `preview`: there is nothing seen yet. */
export function parsePurchase(body: unknown, now: Date, verify: RateVerifier, preview: true): SchemaResult<Pick<PurchaseRequest, 'acquisition'>>;
export function parsePurchase(body: unknown, now: Date, verify: RateVerifier, preview: false): SchemaResult<PurchaseRequest>;
export function parsePurchase(body: unknown, now: Date, verify: RateVerifier, preview: boolean): SchemaResult<Partial<PurchaseRequest>> {
  const issues = new Issues();
  const object = rootObject(issues, body);
  if (object === undefined) return issues.result(() => ({}));
  issues.unknown(object, '', preview ? ['acquisition'] : ['acquisition', 'seen']);
  const rawAcquisition = issues.field(object, '', 'acquisition', true);
  const acquisition = rawAcquisition === undefined ? undefined : acquisitionOf(issues, rawAcquisition, 'acquisition', now, verify);
  if (preview) return issues.result(() => ({ acquisition }));
  const seen = issues.field(object, '', 'seen', true);
  if (seen !== undefined && !isObject(seen)) issues.wrongType('seen');
  const whole = (key: keyof SeenProduct): number => {
    const value = isObject(seen) ? issues.field(seen, 'seen', key, true) : undefined;
    if (value !== undefined && !Number.isInteger(value)) issues.wrongType(join('seen', key));
    return value as number;
  };
  if (isObject(seen)) issues.unknown(seen, 'seen', ['version', 'quantityOnHand']);
  const [version, quantityOnHand] = [whole('version'), whole('quantityOnHand')];
  return issues.result(() => ({ acquisition, seen: { version, quantityOnHand } }));
}

/** The issue of a purchase that is well formed and does not fit with the product (`PurchaseRefusedError`). */
export function purchaseIssue(field: 'quantityPurchased' | 'purchasedAt', path = 'acquisition'): FieldIssue {
  const code = field === 'purchasedAt' ? 'BEFORE_LAST_PURCHASE' : 'OUT_OF_RANGE';
  return { path: join(path, field), code, message: FIELD_MESSAGES[code] };
}

/* ------------------------------------------------------------------------------------------------------------------ */
/* GET /api/products (query)                                                                                           */
/* ------------------------------------------------------------------------------------------------------------------ */

const CURSOR = /^[A-Za-z0-9_-]{1,512}$/;

/** `limit` 1…100 (default 50) and an opaque base64url `cursor` (ARC-API-9). Other query parameters are ignored. */
export function parseListQuery(params: URLSearchParams): SchemaResult<InventoryListQuery> {
  const issues = new Issues();
  const query: { limit?: number; cursor?: string | null } = {};
  const limits = params.getAll('limit');
  if (limits.length > 1) issues.fail('limit', 'INVALID_FORMAT');
  else if (limits.length === 1) {
    const text = limits[0] as string;
    if (!/^[1-9][0-9]{0,5}$/.test(text)) issues.fail('limit', 'INVALID_FORMAT');
    else if (Number(text) > INVENTORY_LIST_LIMITS.maxLimit) issues.fail('limit', 'OUT_OF_RANGE');
    else query.limit = Number(text);
  }
  const cursors = params.getAll('cursor');
  if (cursors.length > 1 || (cursors.length === 1 && !CURSOR.test(cursors[0] as string))) issues.fail('cursor', 'INVALID_FORMAT');
  else if (cursors.length === 1) query.cursor = cursors[0] as string;
  return issues.result(() => query);
}

/* ------------------------------------------------------------------------------------------------------------------ */
/* GET /api/products/overview (query)                                                                                  */
/* ------------------------------------------------------------------------------------------------------------------ */

const SHOW = ['ALL', 'IN_STOCK', 'OUT_OF_STOCK', 'NO_PRICE', 'COST_UP'] as const;

export interface OverviewQuery {
  /** Words to find in the name; empty for every product. */
  readonly search: string;
  readonly show: (typeof SHOW)[number];
  /** Bought in this currency; `null` for any. */
  readonly currency: string | null;
  readonly limit: number;
  /** The last product of the previous page. */
  readonly after: { readonly createdAt: string; readonly id: EntityId } | null;
}

const POSITION = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z)\|([0-9a-f-]{36})$/;

/** `q`, `show`, `currency`, and the same `limit` and `cursor` as the list. Other query parameters are ignored. */
export function parseOverviewQuery(params: URLSearchParams): SchemaResult<OverviewQuery> {
  const issues = new Issues();
  const one = (key: string): string | null => {
    const values = params.getAll(key);
    if (values.length > 1) issues.fail(key, 'INVALID_FORMAT');
    return values.length === 1 && values[0] !== '' ? (values[0] as string) : null;
  };
  const search = (one('q') ?? '').trim();
  if (codePoints(search) > INVENTORY_LIMITS.productNameMaxLength) issues.fail('q', 'TOO_LONG');
  const show = issues.member(one('show') ?? 'ALL', 'show', SHOW);
  const currency = one('currency');
  if (currency !== null && !/^[A-Z][A-Z0-9_]{1,31}$/.test(currency)) issues.fail('currency', 'INVALID_FORMAT');
  const page = parseListQuery(params);
  if (!page.ok && page.code === 'VALIDATION_FAILED') issues.list.push(...page.issues);
  const cursor = page.ok ? (page.value.cursor ?? null) : null;
  const position = cursor === null ? null : POSITION.exec(Buffer.from(cursor, 'base64url').toString('utf8'));
  if (cursor !== null && position === null) issues.fail('cursor', 'INVALID_FORMAT');
  return issues.result(() => ({
    search,
    show: show as OverviewQuery['show'],
    currency,
    limit: page.ok ? (page.value.limit ?? INVENTORY_LIST_LIMITS.defaultLimit) : INVENTORY_LIST_LIMITS.defaultLimit,
    after: position === null ? null : { createdAt: position[1] as string, id: position[2] as string },
  }));
}

/** The ARC-API-7 issue for a well-formed cursor the repository could not decode. */
export function invalidCursorIssue(): FieldIssue {
  return { path: 'cursor', code: 'INVALID_FORMAT', message: FIELD_MESSAGES.INVALID_FORMAT };
}
