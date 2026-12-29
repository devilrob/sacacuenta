/** Author: Roberto Martin — www.getconnection.us */
import {
  compareDecimal,
  CUP,
  InvalidMargin,
  InvalidRoundingStep,
  MissingRate,
  NonPositiveCost,
  NonPositiveRate,
  parseDecimal,
  RoundedPriceNotPositive,
  ROUNDING_MODES,
  toNumberForDisplay,
  UnknownCurrency,
  valuate,
  type AmountBasis,
  type Decimal,
  type MarginMode,
  type RoundingMode,
  type Valuation,
  type ValuationInput,
} from '../../domain/calc';
import { formatAmount } from '../../i18n/number';
import { isUsable, type RateView } from '../../ui/rates/model';

/**
 * Quick-calculator logic (ARC-CALC-6, ARC-NUM-3/10, ARC-UX-2). Pure and framework-free: it turns the text the
 * user typed into the engine's input and the engine's output into a calculator outcome. It performs NO arithmetic:
 * every cost, extra, margin, price and rounding comes from `valuate()` of the public facade `src/domain/calc`; the only
 * transformations here are textual (`,` → `.`), syntactic (ARC-NUM-3 grammar per kind), comparisons, and the
 * ARC-NUM-10 display conversion through the engine's display helper.
 */

/** One resolved rate as the public rates layer returns it (ARC-RATE-9/10). */
export type CalculatorRate = RateView;

export type ExtraForm = { readonly label: string; readonly amount: string; readonly currency: string; readonly basis: AmountBasis };

/** The calculator's form state: exactly what the user typed (strings), plus the fixed quick-calculation lot. */
export type CalculatorForm = {
  readonly amount: string;
  readonly currency: string;
  /** Quick calculation: one unit, priced per unit (not rendered; the golden replay exercises other lots). */
  readonly basis: AmountBasis;
  readonly quantity: string;
  readonly extras: readonly ExtraForm[];
  readonly marginMode: MarginMode;
  readonly marginPercent: string;
  readonly roundingMode: RoundingMode;
  readonly roundingStep: string;
};

/** Default margin mode; default rounding (ARC-CALC-9: defaults belong to the UI, never the engine). */
export const DEFAULT_MARGIN_MODE: MarginMode = 'MARKUP_ON_COST';
export const DEFAULT_ROUNDING_MODE: RoundingMode = 'HALF_UP';
export const DEFAULT_ROUNDING_STEP = '1';
export const MARGIN_MODES: readonly MarginMode[] = Object.freeze(['MARKUP_ON_COST', 'MARGIN_ON_PRICE'] as const);
export { ROUNDING_MODES };
/** What each extra is called: `Gasto 1`, `Gasto 2`… */
export const EXTRA_NUMBERS = ['1', '2', '3', '4', '5', '6', '7', '8', '9', '10'] as const;
export const MAX_EXTRAS = EXTRA_NUMBERS.length;
/** Where the public calculator starts; `initialForm` itself assumes no percentage. */
export const DEFAULT_MARGIN_PERCENT = '30';
export const MARGIN_PRESETS = ['20', '30', '50'] as const;
/** The engine always rounds to a step (ARC-NUM-6), so "without rounding" is to the cent. */
export const NO_ROUNDING_STEP = '0.01';
export const ROUNDING_STEPS = ['1', '5', '10', '50', '100'] as const;

export function initialForm(currency: string): CalculatorForm {
  return {
    amount: '',
    currency,
    basis: 'PER_UNIT',
    quantity: '1',
    extras: [],
    marginMode: DEFAULT_MARGIN_MODE,
    marginPercent: '',
    roundingMode: DEFAULT_ROUNDING_MODE,
    roundingStep: DEFAULT_ROUNDING_STEP,
  };
}

/* ------------------------------------------------------------------------------------------------------------------ */
/* Input: `.` and `,` decimal separators, ARC-NUM-3 grammar per kind                                                    */
/* ------------------------------------------------------------------------------------------------------------------ */

/**
 * Accepts `.` or `,` as the decimal separator. A single `,` becomes `.` when the text has no `.`; anything
 * else is left as typed, so the strict grammar rejects it (`1.234,5`, `1,2,3`, spaces, signs, exponents…).
 */
export function normalizeDecimalText(text: string): string {
  return text.includes('.') ? text : text.replace(',', '.');
}

/** ARC-NUM-3 value grammar per kind (digit caps). Signs are not accepted for user input. */
const GRAMMAR = {
  amount: /^(0|[1-9][0-9]{0,11})(\.[0-9]{1,6})?$/,
  percent: /^(0|[1-9][0-9]{0,4})(\.[0-9]{1,4})?$/,
  step: /^(0|[1-9][0-9]{0,8})(\.[0-9]{1,6})?$/,
  rate: /^(0|[1-9][0-9]{0,8})(\.[0-9]{1,6})?$/,
  quantity: /^[1-9][0-9]{0,6}$/,
} as const;
const MAX_QUANTITY = 1_000_000n;
const ZERO = parseDecimal('0');

export type FieldError = 'number' | 'amountPositive' | 'ratePositive' | 'marginRange' | 'step' | 'quantity';

export type FormErrors = {
  readonly amount?: FieldError;
  readonly marginPercent?: FieldError;
  readonly roundingStep?: FieldError;
  readonly quantity?: FieldError;
  /** One entry per extra (undefined when that extra is valid). */
  readonly extras?: readonly (FieldError | undefined)[];
};

type Parsed = { readonly empty: true } | { readonly error: FieldError } | { readonly value: Decimal };

function parseKind(kind: 'amount' | 'percent' | 'step' | 'rate', text: string): Parsed {
  if (text === '') return { empty: true };
  const normalized = normalizeDecimalText(text);
  return GRAMMAR[kind].test(normalized) ? { value: parseDecimal(normalized) } : { error: 'number' };
}

/** What is wrong with an amount of money that must be greater than zero, or `null`. */
export function amountError(text: string): FieldError | null {
  const parsed = parseKind('amount', text.trim());
  if (!('value' in parsed)) return 'number';
  return compareDecimal(parsed.value, ZERO) === 'GT' ? null : 'amountPositive';
}

/* ------------------------------------------------------------------------------------------------------------------ */
/* Mapping to the engine                                                                                               */
/* ------------------------------------------------------------------------------------------------------------------ */

/**
 * Structural mapping of the form to the engine input: every decimal text is normalized (`,` → `.`) and parsed by the
 * engine's own strict parser; nothing is computed, defaulted or clamped. The calculator has no acquisition history,
 * so its snapshot is `null` (the golden replay passes the vector's snapshot to prove the mapping is faithful).
 */
export function toValuationInput(form: CalculatorForm, rates: readonly Pick<CalculatorRate, 'code' | 'cupPerUnit'>[], acquisitionRateSnapshot: Decimal | null = null): ValuationInput {
  const decimal = (text: string) => parseDecimal(normalizeDecimalText(text));
  return {
    purchase: { amount: decimal(form.amount), currency: form.currency, basis: form.basis },
    quantity: BigInt(form.quantity),
    additionalCosts: form.extras.map((extra) => ({ label: extra.label, amount: decimal(extra.amount), currency: extra.currency, basis: extra.basis })),
    acquisitionRateSnapshot,
    rates: rates.map((rate) => ({ code: rate.code, cupPerUnit: rate.cupPerUnit })),
    margin: { mode: form.marginMode, percent: decimal(form.marginPercent) },
    rounding: { mode: form.roundingMode, step: decimal(form.roundingStep) },
  };
}

/* ------------------------------------------------------------------------------------------------------------------ */
/* Outcome                                                                                                             */
/* ------------------------------------------------------------------------------------------------------------------ */

export type CalculatorOutcome =
  /** A required field is still empty: nothing to show yet (not an error). */
  | { readonly kind: 'incomplete' }
  /** Inline field errors; no result. */
  | { readonly kind: 'invalid'; readonly errors: FormErrors }
  /** A needed rate is UNAVAILABLE: explanation, no price (ARC-COST-5). */
  | { readonly kind: 'unavailable'; readonly codes: readonly string[]; readonly rates: readonly CalculatorRate[] }
  /** A needed rate is EXPIRED: explanation, no price (ARC-ENT-11 current-status semantics, ARC-RATE-4). */
  | { readonly kind: 'expired'; readonly codes: readonly string[]; readonly rates: readonly CalculatorRate[] }
  /** Usable rates, but the rounded price is not positive (ARC-CALC-9 RoundedPriceNotPositive, ARC-ENT-11). */
  | { readonly kind: 'priceNotPositive'; readonly rates: readonly CalculatorRate[] }
  /** Any other engine refusal: a safe message, never the exception text. */
  | { readonly kind: 'error' }
  | { readonly kind: 'ok'; readonly valuation: Valuation; readonly rates: readonly CalculatorRate[] };

function validate(form: CalculatorForm): { errors: FormErrors; hasErrors: boolean; hasEmpty: boolean } {
  let hasEmpty = false;
  const amount = parseKind('amount', form.amount);
  const percent = parseKind('percent', form.marginPercent);
  const step = parseKind('step', form.roundingStep);
  const extras = form.extras.map((extra) => parseKind('amount', extra.amount));
  const errorOf = (parsed: Parsed): FieldError | undefined => ('error' in parsed ? parsed.error : undefined);
  for (const parsed of [amount, percent, step, ...extras]) if ('empty' in parsed) hasEmpty = true;
  const amountError = 'value' in amount && compareDecimal(amount.value, ZERO) !== 'GT' ? 'amountPositive' : errorOf(amount);
  const quantityError = GRAMMAR.quantity.test(form.quantity) && BigInt(form.quantity) <= MAX_QUANTITY ? undefined : 'quantity';
  const extrasErrors = extras.map(errorOf);
  const errors: FormErrors = {
    ...(amountError ? { amount: amountError } : {}),
    ...(errorOf(percent) ? { marginPercent: errorOf(percent) } : {}),
    ...(errorOf(step) ? { roundingStep: errorOf(step) } : {}),
    ...(quantityError ? { quantity: quantityError } : {}),
    ...(extrasErrors.some(Boolean) ? { extras: extrasErrors } : {}),
  };
  return { errors, hasErrors: Object.keys(errors).length > 0, hasEmpty };
}

/** Distinct non-CUP currencies the calculation converts, purchase first, then extras in order. */
export function neededCodes(form: CalculatorForm): string[] {
  return [...new Set([form.currency, ...form.extras.map((extra) => extra.currency)])].filter((code) => code !== CUP);
}

/** The rate row for each needed code; a code the rates layer did not return is UNAVAILABLE (never a guessed rate). */
export function ratesUsed(codes: readonly string[], rates: readonly CalculatorRate[]): CalculatorRate[] {
  return codes.map(
    (code) => rates.find((rate) => rate.code === code) ?? { code, cupPerUnit: null, status: 'UNAVAILABLE', ageSeconds: null, source: null, isMock: false, isFallback: false },
  );
}

/**
 * The calculator: validate the text, check the trust state of every rate the calculation needs (the service status,
 * never re-derived from age), then run the engine. FRESH/STALE rates are usable (STALE stays labelled STALE);
 * EXPIRED/UNAVAILABLE give an explanation and no numbers. Engine refusals map to inline errors or safe states.
 */
export function calculate(form: CalculatorForm, rates: readonly CalculatorRate[]): CalculatorOutcome {
  const { errors, hasErrors, hasEmpty } = validate(form);
  if (hasErrors) return { kind: 'invalid', errors };
  if (hasEmpty) return { kind: 'incomplete' };
  const used = ratesUsed(neededCodes(form), rates);
  const unavailable = used.filter((rate) => rate.status === 'UNAVAILABLE' || rate.cupPerUnit === null).map((rate) => rate.code);
  if (unavailable.length > 0) return { kind: 'unavailable', codes: unavailable, rates: used };
  const expired = used.filter((rate) => rate.status === 'EXPIRED').map((rate) => rate.code);
  if (expired.length > 0) return { kind: 'expired', codes: expired, rates: used };
  try {
    return { kind: 'ok', valuation: valuate(toValuationInput(form, rates)), rates: used };
  } catch (error) {
    if (error instanceof InvalidMargin) return { kind: 'invalid', errors: { marginPercent: 'marginRange' } };
    if (error instanceof InvalidRoundingStep) return { kind: 'invalid', errors: { roundingStep: 'step' } };
    if (error instanceof NonPositiveCost) return { kind: 'invalid', errors: { amount: 'amountPositive' } };
    if (error instanceof RoundedPriceNotPositive) return { kind: 'priceNotPositive', rates: used };
    if (error instanceof MissingRate || error instanceof UnknownCurrency || error instanceof NonPositiveRate) return { kind: 'unavailable', codes: used.map((rate) => rate.code), rates: used };
    return { kind: 'error' };
  }
}

/* ------------------------------------------------------------------------------------------------------------------ */
/* What the public screen adds: the reader's own rate, and extras left empty                                           */
/* ------------------------------------------------------------------------------------------------------------------ */

/** The source of a rate the reader typed. It is never attributed to anybody and is not kept. */
export const OWN_RATE_SOURCE = 'user';

export type OwnRate = { readonly rates: readonly CalculatorRate[]; readonly error: FieldError | null };

/** Does this currency need a rate that the site cannot give now? */
export const needsOwnRate = (code: string, rates: readonly CalculatorRate[]): boolean => ratesUsed([code], rates).some((rate) => rate.code !== CUP && !isUsable(rate));

/**
 * The rates with the reader's own one for `code`, only where the site has none that can be used: it never replaces a usable rate. An expired
 * value stays out of the calculation, as always. Empty or invalid text changes nothing.
 */
export function withOwnRate(code: string, text: string, rates: readonly CalculatorRate[]): OwnRate {
  const trimmed = text.trim();
  if (trimmed === '' || !needsOwnRate(code, rates)) return { rates, error: null };
  const parsed = parseKind('rate', trimmed);
  if (!('value' in parsed)) return { rates, error: 'number' };
  if (compareDecimal(parsed.value, ZERO) !== 'GT') return { rates, error: 'ratePositive' };
  const own: CalculatorRate = { code, cupPerUnit: normalizeDecimalText(trimmed), status: 'FRESH', ageSeconds: null, source: OWN_RATE_SOURCE, isMock: false, isFallback: false };
  const known = rates.some((rate) => rate.code === code);
  return { rates: known ? rates.map((rate) => (rate.code === code ? own : rate)) : [...rates, own], error: null };
}

/** The public calculator: `calculate` with the reader's own rate and without the empty extras. A missing rate is told even before there is an amount.
 * `rates` are the ones it worked with, the reader's own included. */
export function quickCalculate(form: CalculatorForm, ownRateText: string, rates: readonly CalculatorRate[]): { readonly outcome: CalculatorOutcome; readonly ownRateError: FieldError | null; readonly rates: readonly CalculatorRate[] } {
  const own = withOwnRate(form.currency, ownRateText, rates);
  const outcome = calculate(withoutEmptyExtras(form), own.rates);
  if (outcome.kind !== 'incomplete' || !needsOwnRate(form.currency, own.rates)) return { outcome, ownRateError: own.error, rates: own.rates };
  const used = ratesUsed([form.currency], own.rates);
  const kind = used.some((rate) => rate.status === 'EXPIRED') ? 'expired' : 'unavailable';
  return { outcome: { kind, codes: [form.currency], rates: used }, ownRateError: own.error, rates: own.rates };
}

/** An extra without an amount is one the reader has not filled in yet: it costs nothing and asks for no rate. */
export function withoutEmptyExtras(form: CalculatorForm): CalculatorForm {
  return { ...form, extras: form.extras.map((extra) => (extra.amount.trim() === '' ? { ...extra, amount: '0', currency: CUP } : extra)) };
}

/* ------------------------------------------------------------------------------------------------------------------ */
/* Display (ARC-NUM-10)                                                                                                */
/* ------------------------------------------------------------------------------------------------------------------ */

/** ARC-NUM-10: a final engine value for display only — 2 fractional digits unless they are zero, HALF_UP — via the engine's display helper. */
export function formatCup(value: Decimal): string {
  return formatAmount(toNumberForDisplay(value));
}

/* ------------------------------------------------------------------------------------------------------------------ */
/* State transitions (every input change produces a new form; the outcome is derived from it on each render)           */
/* ------------------------------------------------------------------------------------------------------------------ */

export type CalculatorField = 'amount' | 'currency' | 'marginMode' | 'marginPercent' | 'roundingMode' | 'roundingStep';

export type CalculatorAction =
  | { readonly type: 'set'; readonly field: CalculatorField; readonly value: string }
  | { readonly type: 'setExtra'; readonly index: number; readonly field: 'amount' | 'currency'; readonly value: string }
  | { readonly type: 'addExtra'; readonly label: string }
  | { readonly type: 'removeExtra'; readonly index: number };

export function calculatorReducer(form: CalculatorForm, action: CalculatorAction): CalculatorForm {
  switch (action.type) {
    case 'set':
      if (action.field === 'marginMode') return (MARGIN_MODES as readonly string[]).includes(action.value) ? { ...form, marginMode: action.value as MarginMode } : form;
      if (action.field === 'roundingMode') return (ROUNDING_MODES as readonly string[]).includes(action.value) ? { ...form, roundingMode: action.value as RoundingMode } : form;
      return { ...form, [action.field]: action.value };
    case 'setExtra':
      return { ...form, extras: form.extras.map((extra, index) => (index === action.index ? { ...extra, [action.field]: action.value } : extra)) };
    case 'addExtra':
      return form.extras.length >= MAX_EXTRAS ? form : { ...form, extras: [...form.extras, { label: action.label, amount: '', currency: CUP, basis: 'PER_UNIT' }] };
    case 'removeExtra':
      return { ...form, extras: form.extras.filter((_, index) => index !== action.index) };
  }
}
