/** Author: Roberto Martin — www.getconnection.us */
import { CUP, ROUNDING_MODES, type AmountBasis, type MarginMode } from '../../../domain/calc';
import type { Dictionary } from '../../../i18n';
import { detailUrl, parseDetailBody, type ApiProduct } from '../model';
import { chooseRate, NO_SITE_RATES, type PurchaseQuote, type SiteRates } from './purchase-rate';

/**
 * Product forms: the shared, framework-free model of the create, edit, correction and delete flows. It lives
 * in the create route directory and is imported by the `[id]/edit` routes so that
 * the form logic stays in those two directories.
 *
 * project data-path ruling: every mutation is a client-side `fetch` to one of the
 * EXISTING endpoints — `POST /api/products`, `PATCH /api/products/{id}`, `DELETE /api/products/{id}`,
 * `POST /api/products/{id}/corrections` — which keep the anonymous identity (ARC-ID-7) and the CSRF check (ARC-SEC-8,
 * satisfied by the browser's same-origin `Origin` / `Sec-Fetch-Site` headers). No optimistic update: a flow moves on
 * only after a 2xx answer, and a recoverable error leaves the form as the user filled it.
 *
 * The API is the validator (ARC-API-3/7). The form only shapes what the user typed into the accepted request schema:
 * texts are trimmed and an empty field is omitted (the API then answers `REQUIRED`), a decimal comma becomes a point,
 * decimals stay strings (ARC-NUM-8), and a whole number typed in plain digits becomes a JSON integer. Nothing here
 * converts currencies, computes costs, margins, rounding or valuations (ARC-CALC-6); the amount basis has no default
 * (ARC-COST-7); the normal edit never carries an acquisition-basis field (ARC-COST-3); a correction goes only
 * to `/corrections` with its reason (ARC-COST-8).
 */

export const MARGIN_MODES: readonly MarginMode[] = Object.freeze(['MARKUP_ON_COST', 'MARGIN_ON_PRICE'] as const);
export const AMOUNT_BASES: readonly AmountBasis[] = Object.freeze(['PER_UNIT', 'PER_LOT'] as const);
export { ROUNDING_MODES };

/* ------------------------------------------------------------------------------------------------------------------ */
/* Form values (what the user typed; always strings)                                                                  */
/* ------------------------------------------------------------------------------------------------------------------ */

/** Field keys are the API field paths, so an API issue lands on the control that produced it. */
export const FIELD = {
  name: 'name',
  notes: 'notes',
  quantityOnHand: 'quantityOnHand',
  marginMode: 'marginMode',
  marginPercent: 'marginPercent',
  roundingMode: 'roundingMode',
  roundingStep: 'roundingStep',
  purchaseAmount: 'acquisition.purchaseAmount',
  purchaseCurrency: 'acquisition.purchaseCurrency',
  amountBasis: 'acquisition.amountBasis',
  quantityPurchased: 'acquisition.quantityPurchased',
  purchasedAt: 'acquisition.purchasedAt',
  snapshot: 'acquisition.rateSnapshot.cupPerUnit',
  reason: 'reason',
} as const;

export type FieldKey = (typeof FIELD)[keyof typeof FIELD];

export type ExtraValues = { readonly label: string; readonly amount: string; readonly currency: string; readonly basis: string };
export const EXTRA_FIELDS = ['label', 'amount', 'currency', 'basis'] as const;
export type ExtraField = (typeof EXTRA_FIELDS)[number];

/** An additional cost already saved on the product (edit form: it can be removed, never rewritten). */
export type SavedExtra = { readonly id: string; readonly label: string; readonly amount: string; readonly currency: string; readonly basis: AmountBasis };

export type FormValues = {
  readonly fields: Readonly<Partial<Record<FieldKey, string>>>;
  /** New additional costs typed in this form. */
  readonly extras: readonly ExtraValues[];
  /** Ids of saved additional costs the user marked for removal (edit form only). */
  readonly removeIds: readonly string[];
};

export const EMPTY_EXTRA: ExtraValues = { label: '', amount: '', currency: '', basis: '' };

/**
 * A new product: margin mode, rounding mode and step start at the service defaults that the API
 * applies anyway; the amount basis, currencies and every amount start EMPTY — nothing about the purchase is preselected.
 */
export function createInitialValues(): FormValues {
  return {
    fields: {
      [FIELD.name]: '',
      [FIELD.notes]: '',
      [FIELD.quantityOnHand]: '',
      [FIELD.marginMode]: 'MARKUP_ON_COST',
      [FIELD.marginPercent]: '',
      [FIELD.roundingMode]: 'HALF_UP',
      [FIELD.roundingStep]: '1',
      [FIELD.purchaseAmount]: '',
      [FIELD.purchaseCurrency]: '',
      [FIELD.amountBasis]: '',
      [FIELD.quantityPurchased]: '',
      [FIELD.purchasedAt]: '',
      [FIELD.snapshot]: '',
    },
    extras: [],
    removeIds: [],
  };
}

/* ------------------------------------------------------------------------------------------------------------------ */
/* Reading the existing product (from the GET /api/products/{id} body the loader returns)                             */
/* ------------------------------------------------------------------------------------------------------------------ */

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const isString = (value: unknown): value is string => typeof value === 'string';
/** A non-negative whole JSON number (quantities, versions), checked on its canonical text. */
const isInteger = (value: unknown): value is number => typeof value === 'number' && /^(0|[1-9][0-9]*)$/.test(`${value}`);

/** The non-basis fields of a product as the API represents them (`productView`). */
export type EditableProduct = {
  readonly id: string;
  readonly name: string;
  readonly notes: string | null;
  readonly quantityOnHand: number;
  readonly marginMode: string;
  readonly marginPercent: string;
  readonly roundingMode: string;
  readonly roundingStep: string;
  readonly savedExtras: readonly SavedExtra[];
};

/** The current acquisition basis as the API represents it (ARC-ENT-9). */
export type CurrentAcquisition = {
  readonly purchaseAmount: string;
  readonly purchaseCurrency: string;
  readonly amountBasis: AmountBasis;
  readonly quantityPurchased: number;
  readonly purchasedAt: string;
  readonly cupPerUnit: string | null;
  /** Its place among the versions of its purchase, and which purchase of the product that is. */
  readonly revision: number;
  readonly purchase: number;
  /** The version that recorded it. */
  readonly id?: string;
};

const isBasis = (value: unknown): value is AmountBasis => (AMOUNT_BASES as readonly unknown[]).includes(value);

function savedExtraOf(value: unknown): SavedExtra | null {
  if (!isRecord(value) || value['removedAt'] !== null) return null;
  const { id, label, amount, currency, basis } = value;
  return isString(id) && isString(label) && isString(amount) && isString(currency) && isBasis(basis) ? { id, label, amount, currency, basis } : null;
}

/** The editable view of an API product, or null when the body is not the accepted representation. */
export function editableOf(product: unknown): EditableProduct | null {
  if (!isRecord(product)) return null;
  const { id, name, notes, quantityOnHand, marginMode, marginPercent, roundingMode, roundingStep, additionalCosts } = product;
  if (!isString(id) || !isString(name) || !(notes === null || isString(notes)) || !isInteger(quantityOnHand)) return null;
  if (!isString(marginMode) || !isString(marginPercent) || !isString(roundingMode) || !isString(roundingStep) || !Array.isArray(additionalCosts)) return null;
  const savedExtras = additionalCosts.map(savedExtraOf).filter((extra): extra is SavedExtra => extra !== null);
  return { id, name, notes, quantityOnHand, marginMode, marginPercent, roundingMode, roundingStep, savedExtras };
}

/** The current acquisition of an API product, or null when the body is not the accepted representation. */
export function currentAcquisitionOf(product: unknown): CurrentAcquisition | null {
  if (!isRecord(product) || !isRecord(product['acquisition'])) return null;
  const { id, purchaseAmount, purchaseCurrency, amountBasis, quantityPurchased, purchasedAt, rateSnapshot, revision, purchase } = product['acquisition'];
  if (!isString(purchaseAmount) || !isString(purchaseCurrency) || !isBasis(amountBasis) || !isInteger(quantityPurchased) || !isString(purchasedAt) || !isInteger(revision) || !isInteger(purchase)) return null;
  const cupPerUnit = isRecord(rateSnapshot) && isString(rateSnapshot['cupPerUnit']) ? rateSnapshot['cupPerUnit'] : null;
  if (rateSnapshot !== null && cupPerUnit === null) return null;
  return { purchaseAmount, purchaseCurrency, amountBasis, quantityPurchased, purchasedAt, cupPerUnit, revision, purchase, ...(isString(id) ? { id } : {}) };
}

/** Edit form: the product's current non-basis values, verbatim. No acquisition field is part of this form. */
export function editInitialValues(product: EditableProduct): FormValues {
  return {
    fields: {
      [FIELD.name]: product.name,
      [FIELD.notes]: product.notes ?? '',
      [FIELD.quantityOnHand]: `${product.quantityOnHand}`,
      [FIELD.marginMode]: product.marginMode,
      [FIELD.marginPercent]: product.marginPercent,
      [FIELD.roundingMode]: product.roundingMode,
      [FIELD.roundingStep]: product.roundingStep,
    },
    extras: [],
    removeIds: [],
  };
}

/**
 * Correction form: starts from the CURRENT recorded basis (the user changes what was recorded wrongly), verbatim;
 * its amount basis is the one the user chose when recording it, not a default. The reason starts empty.
 */
export function correctionInitialValues(current: CurrentAcquisition): FormValues {
  return {
    fields: {
      [FIELD.purchaseAmount]: current.purchaseAmount,
      [FIELD.purchaseCurrency]: current.purchaseCurrency,
      [FIELD.amountBasis]: current.amountBasis,
      [FIELD.quantityPurchased]: `${current.quantityPurchased}`,
      [FIELD.purchasedAt]: current.purchasedAt,
      [FIELD.snapshot]: current.cupPerUnit ?? '',
      [FIELD.reason]: '',
    },
    extras: [],
    removeIds: [],
  };
}

/* ------------------------------------------------------------------------------------------------------------------ */
/* Request bodies (the accepted schemas; `undefined` members are omitted by JSON.stringify)                           */
/* ------------------------------------------------------------------------------------------------------------------ */

/** Trimmed text, or `undefined` (omitted → the API's `REQUIRED`) when nothing was typed. */
export function textValue(text: string | undefined): string | undefined {
  const trimmed = (text ?? '').trim();
  return trimmed === '' ? undefined : trimmed;
}

/** A decimal as the API expects it: a string, with a decimal comma written as a point. Validity is the API's call. */
export function decimalValue(text: string | undefined): string | undefined {
  const trimmed = textValue(text);
  return trimmed === undefined ? undefined : trimmed.replace(',', '.');
}

const PLAIN_INTEGER = /^(0|[1-9][0-9]{0,14})$/;

/**
 * A whole number typed in plain digits becomes the JSON integer the API expects (parsed as JSON, no arithmetic); any
 * other text is sent as typed so the API reports it (`INVALID_TYPE`) instead of the form guessing.
 */
export function integerValue(text: string | undefined): number | string | undefined {
  const trimmed = textValue(text);
  if (trimmed === undefined) return undefined;
  return PLAIN_INTEGER.test(trimmed) ? (JSON.parse(trimmed) as number) : trimmed;
}

const field = (values: FormValues, key: FieldKey): string | undefined => values.fields[key];

/**
 * What the form tells the API about the origin of its rate: the reference that the site gave with it, the version that already recorded it, or that it is
 * the reader's own. The API verifies the first two; nothing here, `{}`, is a rate of unknown origin.
 */
export type RateOriginClaim = { readonly reference: string } | { readonly recordedIn: string } | { readonly personal: true } | Record<string, never>;

/** The acquisition object shared by create and correction. The snapshot is sent only when typed for a non-CUP purchase. */
export function acquisitionBody(values: FormValues, origin: RateOriginClaim = {}): Record<string, unknown> {
  const currency = textValue(field(values, FIELD.purchaseCurrency));
  const cupPerUnit = decimalValue(field(values, FIELD.snapshot));
  return {
    purchaseAmount: decimalValue(field(values, FIELD.purchaseAmount)),
    purchaseCurrency: currency,
    amountBasis: textValue(field(values, FIELD.amountBasis)),
    quantityPurchased: integerValue(field(values, FIELD.quantityPurchased)),
    purchasedAt: textValue(field(values, FIELD.purchasedAt)),
    rateSnapshot: cupPerUnit === undefined || currency === CUP ? undefined : { cupPerUnit, ...origin },
  };
}

function extrasBody(extras: readonly ExtraValues[]): Record<string, unknown>[] {
  return extras.map((extra) => ({
    label: textValue(extra.label),
    amount: decimalValue(extra.amount),
    currency: textValue(extra.currency),
    basis: textValue(extra.basis),
  }));
}

/** `POST /api/products` body: product, pricing, acquisition and the new additional costs. */
export function createBody(values: FormValues, origin?: RateOriginClaim): Record<string, unknown> {
  const notes = textValue(field(values, FIELD.notes));
  return {
    name: textValue(field(values, FIELD.name)),
    notes,
    quantityOnHand: integerValue(field(values, FIELD.quantityOnHand)),
    marginMode: textValue(field(values, FIELD.marginMode)),
    marginPercent: decimalValue(field(values, FIELD.marginPercent)),
    roundingMode: textValue(field(values, FIELD.roundingMode)),
    roundingStep: decimalValue(field(values, FIELD.roundingStep)),
    acquisition: acquisitionBody(values, origin),
    additionalCosts: values.extras.length === 0 ? undefined : extrasBody(values.extras),
  };
}

/**
 * `PATCH /api/products/{id}` body: ONLY non-basis fields (the patch fields). Empty notes clear the notes
 * (`null`, ARC-ENT-1(f)); new costs are added and marked ones removed by id; no acquisition field is ever included.
 */
export function patchBody(values: FormValues): Record<string, unknown> {
  return {
    name: textValue(field(values, FIELD.name)) ?? '',
    notes: textValue(field(values, FIELD.notes)) ?? null,
    quantityOnHand: integerValue(field(values, FIELD.quantityOnHand)) ?? '',
    marginMode: textValue(field(values, FIELD.marginMode)),
    marginPercent: decimalValue(field(values, FIELD.marginPercent)) ?? '',
    roundingMode: textValue(field(values, FIELD.roundingMode)),
    roundingStep: decimalValue(field(values, FIELD.roundingStep)) ?? '',
    addAdditionalCosts: values.extras.length === 0 ? undefined : extrasBody(values.extras),
    removeAdditionalCostIds: values.removeIds.length === 0 ? undefined : [...values.removeIds],
  };
}

/** `POST /api/products/{id}/corrections` body: the complete new basis plus the reason, which the API trims and checks. */
export function correctionBody(values: FormValues, origin?: RateOriginClaim): Record<string, unknown> {
  return { acquisition: acquisitionBody(values, origin), reason: field(values, FIELD.reason) ?? '' };
}

/* ------------------------------------------------------------------------------------------------------------------ */
/* Mutations through the existing APIs (client side)                                                                  */
/* ------------------------------------------------------------------------------------------------------------------ */

export type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

export type MutationRequest = { readonly method: 'POST' | 'PATCH' | 'DELETE'; readonly url: string; readonly body?: Record<string, unknown> };

export const CREATE_URL = '/api/products';
export const productUrl = (id: string): string => detailUrl(id);
export const correctionsUrl = (id: string): string => `${detailUrl(id)}/corrections`;

export const createRequest = (values: FormValues, origin?: RateOriginClaim): MutationRequest => ({ method: 'POST', url: CREATE_URL, body: createBody(values, origin) });
export const patchRequest = (id: string, values: FormValues): MutationRequest => ({ method: 'PATCH', url: productUrl(id), body: patchBody(values) });
export const correctionRequest = (id: string, values: FormValues, origin?: RateOriginClaim): MutationRequest => ({ method: 'POST', url: correctionsUrl(id), body: correctionBody(values, origin) });
export const purchasesUrl = (id: string): string => `${detailUrl(id)}/purchases`;
export const quantityRequest = (id: string, values: FormValues): MutationRequest => ({ method: 'PATCH', url: productUrl(id), body: { quantityOnHand: integerValue(field(values, FIELD.quantityOnHand)) ?? '' } });
/** It writes nothing: the answer is the product as the purchase would leave it. */
export const purchasePreviewRequest = (id: string, values: FormValues, origin: RateOriginClaim): MutationRequest => ({ method: 'POST', url: `${purchasesUrl(id)}/preview`, body: { acquisition: acquisitionBody(values, origin) } });
/** `seen` is the product of the preview: if it is another one by now, nothing is saved, so the same purchase never enters twice. */
export const purchaseRequest = (id: string, values: FormValues, origin: RateOriginClaim, seen: SeenProduct): MutationRequest => ({ method: 'POST', url: purchasesUrl(id), body: { acquisition: acquisitionBody(values, origin), seen: { ...seen } } });
export type SeenProduct = { readonly version: number; readonly quantityOnHand: number };
export type PurchasePreview = { readonly product: ApiProduct; readonly before: SeenProduct };

/**
 * `DELETE` carries the accepted empty JSON body `{}` (a DELETE body must be empty or `{}`). A browser sends a
 * bodiless DELETE without `Content-Length`, which the server then treats as a body of unknown type (415); `{}` with
 * `Content-Type: application/json` is the accepted form and is deterministic.
 */
export const deleteRequest = (id: string): MutationRequest => ({ method: 'DELETE', url: productUrl(id), body: {} });

/** One field issue of an API `VALIDATION_FAILED` (ARC-API-7). The API's English `message` is never shown. */
export type FieldIssue = { readonly path: string; readonly code: string };

export type MutationResult =
  | { readonly kind: 'ok'; readonly id: string | null }
  | { readonly kind: 'invalid'; readonly issues: readonly FieldIssue[] }
  | { readonly kind: 'basisImmutable' }
  | { readonly kind: 'conflict' }
  | { readonly kind: 'notFound' }
  | { readonly kind: 'error' };

function errorOf(body: unknown): { code: string; issues: FieldIssue[] } | null {
  if (!isRecord(body) || !isRecord(body['error']) || !isString(body['error']['code'])) return null;
  const details = body['error']['details'];
  const fields = isRecord(details) && Array.isArray(details['fields']) ? details['fields'] : [];
  const issues = fields.filter((item): item is Record<string, unknown> => isRecord(item) && isString(item['path']) && isString(item['code']));
  return { code: body['error']['code'], issues: issues.map((item) => ({ path: item['path'] as string, code: item['code'] as string })) };
}

async function jsonOf(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    return null;
  }
}

/**
 * Sends one mutation and classifies the authoritative answer. 2xx is the only success; `VALIDATION_FAILED` with field
 * issues, `BASIS_FIELD_IMMUTABLE`, `VERSION_CONFLICT` and `404` are reported as such; every other status, a malformed
 * error body or a network failure is a generic error. Never throws.
 */
export const mutate = async (fetchImpl: Fetch, request: MutationRequest): Promise<MutationResult> => (await send(fetchImpl, request)).result;

/** Asks what a purchase would leave; the same answers as a mutation when it cannot say. */
export async function askPurchasePreview(fetchImpl: Fetch, request: MutationRequest): Promise<{ readonly kind: 'preview'; readonly preview: PurchasePreview } | Exclude<MutationResult, { kind: 'ok' }>> {
  const { result, body } = await send(fetchImpl, request);
  if (result.kind !== 'ok') return result;
  const product = parseDetailBody(body);
  const before = isRecord(body) && isRecord(body['meta']) ? body['meta']['before'] : null;
  if (product === null || !isRecord(before) || !isInteger(before['version']) || !isInteger(before['quantityOnHand'])) return { kind: 'error' };
  return { kind: 'preview', preview: { product, before: { version: before['version'], quantityOnHand: before['quantityOnHand'] } } };
}

async function send(fetchImpl: Fetch, request: MutationRequest): Promise<{ readonly result: MutationResult; readonly body: unknown }> {
  const headers: Record<string, string> = { accept: 'application/json' };
  if (request.body !== undefined) headers['content-type'] = 'application/json';
  try {
    const response = await fetchImpl(request.url, {
      method: request.method,
      credentials: 'same-origin',
      cache: 'no-store',
      headers,
      body: request.body === undefined ? undefined : JSON.stringify(request.body),
    });
    const body = await jsonOf(response);
    if (response.ok) {
      const data = isRecord(body) && isRecord(body['data']) ? body['data'] : null;
      return { result: { kind: 'ok', id: data !== null && isString(data['id']) ? data['id'] : null }, body };
    }
    if (response.status === 404) return { result: { kind: 'notFound' }, body };
    const error = errorOf(body);
    if (response.status === 400 && error?.code === 'VALIDATION_FAILED' && error.issues.length > 0) return { result: { kind: 'invalid', issues: error.issues }, body };
    if (response.status === 400 && error?.code === 'BASIS_FIELD_IMMUTABLE') return { result: { kind: 'basisImmutable' }, body };
    if (response.status === 409 && error?.code === 'VERSION_CONFLICT') return { result: { kind: 'conflict' }, body };
    return { result: { kind: 'error' }, body };
  } catch {
    return { result: { kind: 'error' }, body: null };
  }
}

/* ------------------------------------------------------------------------------------------------------------------ */
/* Field errors: API issue → the field it belongs to → dictionary copy                                                */
/* ------------------------------------------------------------------------------------------------------------------ */

const EXTRA_PATH = /^(?:additionalCosts|addAdditionalCosts)\[(0|[1-9][0-9]*)\]\.(label|amount|currency|basis)$/;

/**
 * The form field an API issue path belongs to, or null when no visible field produced it (the issue is then reported
 * for the whole form). `acquisition.rateSnapshot` (a snapshot sent for a CUP purchase) belongs to the snapshot field;
 * `addAdditionalCosts[i]` (edit) and `additionalCosts[i]` (create) belong to new cost row `i`.
 */
export function fieldOfPath(path: string, values: FormValues): string | null {
  if (path === 'acquisition.rateSnapshot') return FIELD.snapshot;
  const extra = EXTRA_PATH.exec(path);
  if (extra !== null) {
    const index = JSON.parse(extra[1] as string) as number;
    return index < values.extras.length ? extraKey(index, extra[2] as ExtraField) : null;
  }
  return Object.prototype.hasOwnProperty.call(values.fields, path) ? path : null;
}

export const extraKey = (index: number, name: ExtraField): string => `additionalCosts[${index}].${name}`;

/** Spanish copy for an issue (ARC-API-7 field codes); specific wording where the field makes the problem clearer. */
export function issueMessage(issue: FieldIssue, field: string, d: Dictionary): string {
  const e = d.productFieldError;
  const s = d.productFieldErrorSpecific;
  const { code } = issue;
  if (field === FIELD.reason && code === 'TOO_SHORT') return s.reasonEmpty;
  if (field === FIELD.reason && code === 'TOO_LONG') return s.reasonTooLong;
  if ((field === FIELD.quantityOnHand || field === FIELD.quantityPurchased) && code === 'INVALID_TYPE') return s.integer;
  if (field === FIELD.purchasedAt && (code === 'INVALID_FORMAT' || code === 'INVALID_TYPE')) return s.date;
  if (field === FIELD.purchasedAt && code === 'OUT_OF_RANGE') return s.dateFuture;
  if (code === 'BEFORE_LAST_PURCHASE') return s.dateBefore;
  if (field === FIELD.snapshot && issue.path === 'acquisition.rateSnapshot' && code === 'INVALID_TYPE') return s.cupSnapshot;
  if ((field === FIELD.marginPercent || field === FIELD.marginMode) && code === 'OUT_OF_RANGE') return s.marginRange;
  return Object.prototype.hasOwnProperty.call(e, code) ? e[code as keyof typeof e] : e.UNKNOWN;
}

/* ------------------------------------------------------------------------------------------------------------------ */
/* Form state (a pure reducer; the components only dispatch)                                                          */
/* ------------------------------------------------------------------------------------------------------------------ */

type RateLeft = { readonly rate: string; readonly from: PurchaseQuote | null; readonly recorded: RecordedRate | null };
/** The rate is the one that this product already recorded, in the version `in` (`null` if the answer did not name it). */
type RecordedRate = { readonly in: string | null };

/** A problem for the whole form (not tied to one field). */
export type FormProblem = 'invalid' | 'invalidOther' | 'error' | 'notFound' | 'conflict' | 'basisImmutable';

export type FormState = {
  readonly values: FormValues;
  /** `pending`: a request is in flight; `succeeded`: the API confirmed it and the page is moving on. */
  readonly status: 'idle' | 'pending' | 'succeeded';
  /** Field key → the API issue on it (first issue per field). */
  readonly errors: Readonly<Record<string, FieldIssue>>;
  readonly problem: FormProblem | null;
  /**
   * The currency or the date of the purchase was changed when its cost in CUP was known (it was in CUP, or had a rate), so it needs a rate again:
   * without it the change would silently lose that cost.
   */
  readonly rateNeeded?: boolean;
  /** What made it necessary, to tell the reader next to it. */
  readonly rateChangedBy?: PurchaseKey | 'calculation';
  /** Where the rate in the form comes from, or `null` when the reader wrote it or it was already recorded. */
  readonly rateFrom?: PurchaseQuote | null;
  /** The rate in the form is still the one that the product recorded, as a correction starts. */
  readonly rateRecorded?: RecordedRate | null;
  /** A rate that is not of the date of the purchase: the reader may take it, and nothing else does. */
  readonly rateOffer?: PurchaseQuote | null;
  /** The rate of the calculation that started this form. */
  readonly calculationRate?: PurchaseQuote | null;
  /** What each currency and date had when the reader left them (`purchaseSet`): it comes back only with exactly the same ones. */
  readonly ratesLeft?: Readonly<Record<string, RateLeft>>;
};

export type FormAction =
  /** `rates`: only with the currency or the date of the purchase, what the site has and the time of the change. */
  | { readonly type: 'set'; readonly key: FieldKey; readonly value: string; readonly rates?: { readonly site: SiteRates; readonly now: Date } }
  /** The reader takes the offered rate for this purchase. */
  | { readonly type: 'confirmRate' }
  | { readonly type: 'addExtra' }
  | { readonly type: 'removeExtra'; readonly index: number }
  | { readonly type: 'setExtra'; readonly index: number; readonly name: ExtraField; readonly value: string }
  | { readonly type: 'toggleRemove'; readonly id: string }
  /** The form was sent without the rate it needs: nothing went to the API. */
  | { readonly type: 'rateMissing' }
  | { readonly type: 'pending' }
  /** The request ended without saving anything: the form is as it was. */
  | { readonly type: 'ready' }
  | { readonly type: 'result'; readonly result: MutationResult };

export const initialState = (values: FormValues): FormState => ({ values, status: 'idle', errors: {}, problem: null });

/** A correction starts with the recorded purchase, and its rate with the origin it was recorded with. */
export const correctionInitialState = (current: CurrentAcquisition): FormState => ({
  ...initialState(correctionInitialValues(current)),
  rateRecorded: current.cupPerUnit === null ? null : { in: current.id ?? null },
});

/** Where the rate in the form comes from, to tell the API. Whatever the reader wrote is theirs, also when it is the figure of the site. */
export function rateOriginClaim({ rateFrom, rateRecorded }: FormState): RateOriginClaim {
  if (rateRecorded) return rateRecorded.in === null ? {} : { recordedIn: rateRecorded.in };
  if (!rateFrom || rateFrom.retrievedAt === null) return { personal: true };
  return rateFrom.reference === undefined ? {} : { reference: rateFrom.reference };
}

/**
 * Another purchase of a product that is already here. Only the quantity and the price are left to write: the currency and the way of writing the price
 * are the ones of the last purchase, the date is today, and the rate is the one of the site if it is of today.
 */
export function restockInitialState(current: Pick<CurrentAcquisition, 'purchaseCurrency' | 'amountBasis'>, currencies: readonly string[], today: string, site: SiteRates, now: Date): FormState {
  const fields = {
    [FIELD.purchaseAmount]: '',
    [FIELD.purchaseCurrency]: currencies.includes(current.purchaseCurrency) ? current.purchaseCurrency : '',
    [FIELD.amountBasis]: current.amountBasis,
    [FIELD.quantityPurchased]: '',
    [FIELD.purchasedAt]: today,
    [FIELD.snapshot]: '',
  };
  return startWithRate({ fields, extras: [], removeIds: [] }, null, site, now);
}

/** Only how many there are now. */
export const quantityInitialState = (quantityOnHand: number): FormState => initialState({ fields: { [FIELD.quantityOnHand]: `${quantityOnHand}` }, extras: [], removeIds: [] });

/** The two fields that say which rate a purchase has. */
export type PurchaseKey = typeof FIELD.purchaseCurrency | typeof FIELD.purchasedAt;
const isPurchaseKey = (key: FieldKey): key is PurchaseKey => key === FIELD.purchaseCurrency || key === FIELD.purchasedAt;

/** A currency, or a whole date. While a year is typed the browser reports `0002`, `0020` and `0202`, which are no date yet. */
const chosen = (fields: FormValues['fields'], key: PurchaseKey): string => {
  const value = fields[key] ?? '';
  return key === FIELD.purchasedAt && !/^[1-9][0-9]{3}-/.test(value) ? '' : value;
};

/** The currency and the date that a rate belongs to, or `null` while one of them is missing. */
const purchaseSet = (fields: FormValues['fields']): string | null => {
  const currency = chosen(fields, FIELD.purchaseCurrency);
  const date = chosen(fields, FIELD.purchasedAt);
  return currency === '' || date === '' ? null : `${currency} ${date}`;
};

/**
 * Currency, date and rate of a purchase are one set. Another currency or another date always drops the rate, whoever gave it; it is never kept,
 * converted or guessed. In its place comes the one that this same currency and date had before in this form, or the one of the site if its source dates
 * it on the day of the purchase, or none, and then the reader has to write it or to take the one offered. CUP has none. A rate written while the
 * currency or the date was still empty belongs to no other, so choosing it for the first time keeps the rate.
 */
function withPurchase(state: FormState, key: PurchaseKey, value: string, { site, now }: { readonly site: SiteRates; readonly now: Date }): FormState {
  const { fields } = state.values;
  if (value === fields[key]) return state;
  const next = { ...fields, [key]: value };
  const before = chosen(fields, key);
  const errors = withoutError(state.errors, key);
  if (chosen(next, key) === before) return { ...state, values: { ...state.values, fields: next }, errors };
  const rate = fields[FIELD.snapshot] ?? '';
  const hasRate = textValue(rate) !== undefined;
  const left = purchaseSet(fields);
  const ratesLeft = left === null ? (state.ratesLeft ?? {}) : { ...state.ratesLeft, [left]: { rate, from: state.rateFrom ?? null, recorded: state.rateRecorded ?? null } };
  const costWasKnown = state.rateNeeded === true || before === CUP || (hasRate && before !== '');
  const rateNeeded = costWasKnown && next[FIELD.purchaseCurrency] !== CUP;
  const own = ratesLeft[purchaseSet(next) ?? ''];
  const choice = rateNeeded ? chooseRate(chosen(next, FIELD.purchaseCurrency), chosen(next, FIELD.purchasedAt), { calculation: state.calculationRate ?? null, site }, now) : null;
  const found = (): RateLeft => {
    if (next[FIELD.purchaseCurrency] === CUP) return NO_RATE;
    if (hasRate && before === '') return { ...NO_RATE, rate };
    if (!costWasKnown) return NO_RATE;
    if (own !== undefined && textValue(own.rate) !== undefined) return own;
    return choice?.belongs ? { rate: choice.quote.cupPerUnit, from: choice.quote, recorded: null } : NO_RATE;
  };
  const { rate: snapshot, from, recorded } = found();
  return {
    ...state,
    values: { ...state.values, fields: { ...next, [FIELD.snapshot]: snapshot } },
    errors: withoutError(errors, FIELD.snapshot),
    rateNeeded,
    rateChangedBy: key,
    rateFrom: from,
    rateRecorded: recorded,
    rateOffer: choice === null || choice.belongs ? null : choice.quote,
    ratesLeft,
  };
}

const NO_RATE: RateLeft = { rate: '', from: null, recorded: null };

/** The rate of a quote in the form, with where it comes from. */
const withQuote = (state: FormState, quote: PurchaseQuote): FormState => ({
  ...state,
  values: { ...state.values, fields: { ...state.values.fields, [FIELD.snapshot]: quote.cupPerUnit } },
  errors: withoutError(state.errors, FIELD.snapshot),
  rateFrom: quote,
  rateRecorded: null,
});

/** A form that starts with a calculation. Its rate is there only if it is of the date of the purchase, by the same rule as after any change. */
export function startWithRate(values: FormValues, calculation: PurchaseQuote | null, site: SiteRates, now: Date): FormState {
  const state: FormState = { ...initialState(values), calculationRate: calculation };
  const currency = chosen(values.fields, FIELD.purchaseCurrency);
  if (currency === CUP) return state;
  const choice = chooseRate(currency, chosen(values.fields, FIELD.purchasedAt), { calculation, site }, now);
  if (choice?.belongs && choice.quote === calculation) return withQuote(state, choice.quote);
  const asking: FormState = { ...state, rateNeeded: true, rateChangedBy: 'calculation' };
  return choice?.belongs ? withQuote(asking, choice.quote) : { ...asking, rateOffer: choice?.quote ?? null };
}

/** Does the purchase need a rate, because its currency or date changed, and is still without the rate it needs? Then it is not sent. */
export const lacksRate = ({ values, rateNeeded }: FormState): boolean => rateNeeded === true && textValue(values.fields[FIELD.snapshot]) === undefined;

function withoutError(errors: Readonly<Record<string, FieldIssue>>, key: string): Readonly<Record<string, FieldIssue>> {
  if (!Object.prototype.hasOwnProperty.call(errors, key)) return errors;
  return Object.fromEntries(Object.entries(errors).filter(([name]) => name !== key));
}

/** Clears every new-cost row error: they are keyed by row position, which shifts when a row is removed. */
function withoutExtraErrors(errors: Readonly<Record<string, FieldIssue>>): Readonly<Record<string, FieldIssue>> {
  return Object.fromEntries(Object.entries(errors).filter(([name]) => !name.startsWith('additionalCosts[')));
}

function resultState(state: FormState, result: MutationResult): FormState {
  const idle = { ...state, status: 'idle' as const, errors: {}, problem: null };
  switch (result.kind) {
    case 'ok':
      return { ...state, status: 'succeeded', errors: {}, problem: null };
    case 'invalid': {
      const errors: Record<string, FieldIssue> = {};
      let unplaced = false;
      for (const issue of result.issues) {
        const key = fieldOfPath(issue.path, state.values);
        if (key === null) unplaced = true;
        else if (!Object.prototype.hasOwnProperty.call(errors, key)) errors[key] = issue;
      }
      return { ...idle, errors, problem: unplaced ? 'invalidOther' : 'invalid' };
    }
    default:
      return { ...idle, problem: result.kind };
  }
}

export function formReducer(state: FormState, action: FormAction): FormState {
  const { values } = state;
  switch (action.type) {
    case 'set':
      if (isPurchaseKey(action.key)) return withPurchase(state, action.key, action.value, action.rates ?? { site: NO_SITE_RATES, now: new Date() });
      if (action.key === FIELD.snapshot && action.value !== values.fields[FIELD.snapshot]) state = { ...state, rateFrom: null, rateRecorded: null };
      return { ...state, values: { ...values, fields: { ...values.fields, [action.key]: action.value } }, errors: withoutError(state.errors, action.key) };
    case 'addExtra':
      return { ...state, values: { ...values, extras: [...values.extras, EMPTY_EXTRA] } };
    case 'removeExtra':
      return { ...state, values: { ...values, extras: values.extras.filter((_, index) => index !== action.index) }, errors: withoutExtraErrors(state.errors) };
    case 'setExtra':
      return {
        ...state,
        values: { ...values, extras: values.extras.map((extra, index) => (index === action.index ? { ...extra, [action.name]: action.value } : extra)) },
        errors: withoutError(state.errors, extraKey(action.index, action.name)),
      };
    case 'toggleRemove':
      return {
        ...state,
        values: { ...values, removeIds: values.removeIds.includes(action.id) ? values.removeIds.filter((id) => id !== action.id) : [...values.removeIds, action.id] },
      };
    case 'confirmRate':
      return state.rateOffer ? withQuote(state, state.rateOffer) : state;
    case 'rateMissing':
      return resultState(state, { kind: 'invalid', issues: [{ path: FIELD.snapshot, code: 'REQUIRED' }] });
    case 'pending':
      return state.status === 'idle' ? { ...state, status: 'pending', problem: null } : state;
    case 'ready':
      return { ...state, status: 'idle', errors: {}, problem: null };
    case 'result':
      return resultState(state, action.result);
  }
}

/* ------------------------------------------------------------------------------------------------------------------ */
/* Submission: one request at a time, success only after the API's 2xx                                                */
/* ------------------------------------------------------------------------------------------------------------------ */

export type Submission = {
  /** Starts the mutation unless one is in flight or already succeeded; returns whether a request was sent. */
  readonly submit: (request: MutationRequest) => boolean;
};

/**
 * Double-submit protection that does not depend on a re-render: a second `submit` while a request is in flight (or
 * after the API confirmed success) sends nothing. `onSuccess` (the redirect) runs only after a 2xx answer; any other
 * answer re-enables the form with the classified result.
 */
export function createSubmission(fetchImpl: Fetch, dispatch: (action: FormAction) => void, onSuccess: (result: Extract<MutationResult, { kind: 'ok' }>) => void): Submission {
  let locked = false;
  return {
    submit(request) {
      if (locked) return false;
      locked = true;
      dispatch({ type: 'pending' });
      void mutate(fetchImpl, request).then((result) => {
        dispatch({ type: 'result', result });
        if (result.kind === 'ok') onSuccess(result);
        else locked = false;
      });
      return true;
    },
  };
}

/** Where each flow goes after the API confirmed it. */
export const productPage = (id: string): string => `/products/${encodeURIComponent(id)}`;
export const LIST_PAGE = '/products';
export const editPage = (id: string): string => `${productPage(id)}/edit`;
export const correctPage = (id: string): string => `${productPage(id)}/edit/correct`;
export const restockPage = (id: string): string => `${productPage(id)}/restock`;
export const quantityPage = (id: string): string => `${productPage(id)}/quantity`;
export const deletePage = (id: string): string => `${productPage(id)}/edit/delete`;

/** DOM id for a field key (`acquisition.purchaseAmount` → `<prefix>-acquisition-purchaseAmount`). */
export const fieldId = (prefix: string, key: string): string => `${prefix}-${key.replace(/[^A-Za-z0-9]+/g, '-')}`;

/** `{0}` replacement for dictionary templates. */
export const fill = (template: string, value: string): string => template.replace('{0}', value);
