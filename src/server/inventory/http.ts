/** Author: Roberto Martin — www.getconnection.us */
import { randomUUID } from 'node:crypto';
import type { AcquisitionVersion, AdditionalCost } from '../../domain/inventory/model';
import { AdditionalCostNotFoundError, BasisFieldImmutableError, CorrectionReasonInvalidError, PurchaseRefusedError, VersionConflictError } from '../../domain/inventory/mutations';
import { INVENTORY_LIST_LIMITS, type InventoryClock, type InventoryIdGenerator, type InventoryPage, type InventoryProduct, type InventoryRepository } from '../../domain/inventory/repository';
import { readRuntimeConfig, readTrustProxy } from '../config';
import { DatabaseError, isDatabaseReachable, openDatabase, type Database } from '../db';
import { createInventoryRepository } from '../db/inventory-repository';
import { checkCsrf, getOrCreateSession, newRequestId, type SessionIdentity } from '../identity/http';
import { logLegacyLine } from '../log';
import { offeredOrRecordedRate, offeredRate } from './rate-origin';
import {
  invalidCursorIssue,
  isValidMarginPair,
  marginPairIssue,
  parseCorrection,
  parseCreateProduct,
  parseListQuery,
  parseOverviewQuery,
  parseProductPatch,
  parsePurchase,
  purchaseIssue,
  type FieldIssue,
  type SchemaResult,
} from './schemas';

/**
 * The product API (ARC-API-2/3/4/5/6/7/8/9/10, ARC-ID-6/7, ARC-SEC-5/7/8). HTTP composition only:
 * the thin routes under `src/app/api/products` delegate here, and this module composes accepted parts without adding
 * rules of its own:
 *
 * - the user comes ONLY from the existing session integration (`getOrCreateSession`); `/api/products/**` is an
 *   identity-requiring route, so a first contact creates the anonymous user (ARC-ID-7). Ids in URLs are product ids,
 *   never owners; no body field names an owner.
 * - every request first passes the existing `checkCsrf` (it checks only POST/PUT/PATCH/DELETE: Origin/Sec-Fetch-Site
 *   → `403 FORBIDDEN_ORIGIN`, a body that is not JSON → `415 UNSUPPORTED_MEDIA_TYPE`, ARC-SEC-8).
 * - bodies are read with a hard 65 536-byte cap (`413`), parsed (`400 MALFORMED_JSON`) and validated by `./schemas`
 *   (`400 VALIDATION_FAILED` / `BASIS_FIELD_IMMUTABLE`) before any user or row is touched.
 * - persistence is the accepted `InventoryRepository` on the managed database; its `null` (missing, foreign or
 *   soft-deleted for mutations) and domain errors map to the ARC-API-8 catalog. A missing and a foreign product give
 *   byte-identical `404 NOT_FOUND` bodies apart from `requestId` (ARC-API-10).
 * - responses are the ARC-API-2 envelope with `X-Request-Id` and `Cache-Control: no-store`; products are serialized
 *   field by field, so the owner id never leaves the server (ARC-API-9). No valuation; the purchases of a product only
 *   by their own request.
 */

/** ARC-API-8 `PAYLOAD_TOO_LARGE`: JSON body over 65 536 bytes. */
export const MAX_BODY_BYTES = 65_536;

export type ProductAction = 'list' | 'overview' | 'create' | 'get' | 'patch' | 'delete' | 'correct' | 'purchases' | 'purchase' | 'purchasePreview';

type ProductErrorCode =
  | 'VALIDATION_FAILED'
  | 'MALFORMED_JSON'
  | 'BASIS_FIELD_IMMUTABLE'
  | 'FORBIDDEN_ORIGIN'
  | 'NOT_FOUND'
  | 'METHOD_NOT_ALLOWED'
  | 'VERSION_CONFLICT'
  | 'PAYLOAD_TOO_LARGE'
  | 'UNSUPPORTED_MEDIA_TYPE'
  | 'INTERNAL_ERROR'
  | 'SERVICE_UNAVAILABLE'
  | 'UNSUPPORTED_VERSION'
  | 'IMPORT_CHANGED'
  | 'UPLOAD_INTERRUPTED'
  | 'UPLOAD_USED';

/** ARC-API-6/8: status and generic message per code; messages never distinguish "missing" from "not yours". */
const ERRORS: Record<ProductErrorCode, { readonly status: number; readonly message: string }> = {
  VALIDATION_FAILED: { status: 400, message: 'The request is invalid.' },
  MALFORMED_JSON: { status: 400, message: 'The request body is not valid JSON.' },
  BASIS_FIELD_IMMUTABLE: { status: 400, message: 'Acquisition fields cannot be patched; submit a correction instead.' },
  FORBIDDEN_ORIGIN: { status: 403, message: 'The request origin is not allowed.' },
  NOT_FOUND: { status: 404, message: 'The requested resource was not found.' },
  METHOD_NOT_ALLOWED: { status: 405, message: 'The method is not allowed for this endpoint.' },
  UNSUPPORTED_VERSION: { status: 400, message: 'This version of the file is not supported.' },
  UPLOAD_INTERRUPTED: { status: 409, message: 'The upload is incomplete or has expired. Nothing changed.' },
  UPLOAD_USED: { status: 409, message: 'This upload was already imported.' },
  IMPORT_CHANGED: { status: 409, message: 'The products changed after the preview.' },
  VERSION_CONFLICT: { status: 409, message: 'Another change of this product was saved first.' },
  PAYLOAD_TOO_LARGE: { status: 413, message: 'The request body is too large.' },
  UNSUPPORTED_MEDIA_TYPE: { status: 415, message: 'The request content type is not supported.' },
  INTERNAL_ERROR: { status: 500, message: 'An unexpected error occurred.' },
  SERVICE_UNAVAILABLE: { status: 503, message: 'The service is temporarily unavailable.' },
};

export interface ProductHttpOptions {
  /** Session identity for `getOrCreateSession`; defaults to the real service on the managed database. */
  readonly identity?: SessionIdentity;
  /** Time for the repository and the `purchasedAt` ceiling (ARC-ENT-9); defaults to the system clock. */
  readonly clock?: InventoryClock;
  /** Id source for new rows; defaults to `crypto.randomUUID` (lowercase UUIDv4, ARC-ENT-1(a)). */
  readonly ids?: InventoryIdGenerator;
  /** Directory of the managed database; defaults to the runtime `DATA_DIR`. */
  readonly dataDir?: string;
  /** Defaults to the `TRUST_PROXY` setting. */
  readonly trustProxy?: boolean;
  /** Does the database answer? Decides 503 versus 500 for an unexpected failure; defaults to the barrel's `isDatabaseReachable`. */
  readonly databaseHealthy?: () => boolean;
  /** One redacted JSON line per failed request (never a body, cookie, message or cause). Defaults to stderr. */
  readonly log?: (line: string) => void;
  readonly requestId?: () => string;
}

const systemClock: InventoryClock = { now: () => new Date() };
const uuidIds: InventoryIdGenerator = { newId: () => randomUUID() };

/* ------------------------------------------------------------------------------------------------------------------ */
/* Envelope (ARC-API-2/4/5)                                                                                            */
/* ------------------------------------------------------------------------------------------------------------------ */

export function jsonResponse(body: unknown, status: number, requestId: string, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Request-Id': requestId, ...extra },
  });
}

export function apiError(code: ProductErrorCode, requestId: string, fields?: readonly FieldIssue[], extra: Record<string, string> = {}): Response {
  const { status, message } = ERRORS[code];
  const error = fields === undefined ? { code, message, requestId } : { code, message, requestId, details: { fields } };
  return jsonResponse({ error }, status, requestId, extra);
}

/** Methods a product route does not serve: `405 METHOD_NOT_ALLOWED` with `Allow` (ARC-API-6). */
export function productsMethodNotAllowed(allow: string, options: Pick<ProductHttpOptions, 'requestId'> = {}): Response {
  return apiError('METHOD_NOT_ALLOWED', (options.requestId ?? newRequestId)(), undefined, { Allow: allow });
}

/* ------------------------------------------------------------------------------------------------------------------ */
/* Public representation (ARC-API-9): explicit fields only, never the owner                                            */
/* ------------------------------------------------------------------------------------------------------------------ */

function acquisitionView(version: AcquisitionVersion): Record<string, unknown> {
  return {
    id: version.id,
    version: version.version,
    purchase: version.purchase,
    revision: version.revision,
    supersedesId: version.supersedesId,
    purchaseAmount: version.purchaseAmount,
    purchaseCurrency: version.purchaseCurrency,
    amountBasis: version.amountBasis,
    quantityPurchased: version.quantityPurchased,
    purchasedAt: version.purchasedAt,
    rateSnapshot:
      version.rateSnapshot === null
        ? null
        : {
            cupPerUnit: version.rateSnapshot.cupPerUnit,
            source: version.rateSnapshot.source,
            isMock: version.rateSnapshot.isMock,
            ...(version.rateSnapshot.observedAt === undefined ? {} : { observedAt: version.rateSnapshot.observedAt }),
          },
    correctionReason: version.correctionReason,
    createdAt: version.createdAt,
  };
}

function additionalCostView(cost: AdditionalCost): Record<string, unknown> {
  return {
    id: cost.id,
    label: cost.label,
    amount: cost.amount,
    currency: cost.currency,
    basis: cost.basis,
    createdAt: cost.createdAt,
    removedAt: cost.removedAt,
  };
}

/** A product with its CURRENT acquisition basis and its cost rows; decimals stay verbatim strings (ARC-NUM-8). */
export function productView(item: InventoryProduct): Record<string, unknown> {
  const { product } = item;
  return {
    id: product.id,
    name: product.name,
    notes: product.notes,
    quantityOnHand: product.quantityOnHand,
    marginMode: product.marginMode,
    marginPercent: product.marginPercent,
    roundingMode: product.roundingMode,
    roundingStep: product.roundingStep,
    createdAt: product.createdAt,
    updatedAt: product.updatedAt,
    deletedAt: product.deletedAt,
    acquisition: acquisitionView(item.acquisition),
    additionalCosts: item.additionalCosts.map(additionalCostView),
  };
}

/* ------------------------------------------------------------------------------------------------------------------ */
/* Body (ARC-API-3, ARC-API-8 MALFORMED_JSON / PAYLOAD_TOO_LARGE)                                                      */
/* ------------------------------------------------------------------------------------------------------------------ */

type BodyFailure = { readonly ok: false; readonly code: 'PAYLOAD_TOO_LARGE' | 'MALFORMED_JSON' };
type BytesResult = { readonly ok: true; readonly bytes: Uint8Array } | BodyFailure;
type BodyResult = { readonly ok: true; readonly text: string } | BodyFailure;

/**
 * Reads at most `maxBytes` bytes of the body and stops as soon as more arrive; a declared `Content-Length` over
 * the cap is refused without reading.
 */
export async function readBytes(request: Request, maxBytes: number): Promise<BytesResult> {
  const declared = request.headers.get('content-length');
  if (declared !== null && /^\d+$/.test(declared.trim()) && Number(declared.trim()) > maxBytes) {
    return { ok: false, code: 'PAYLOAD_TOO_LARGE' };
  }
  if (request.body === null) return { ok: true, bytes: new Uint8Array() };
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel().catch(() => undefined);
      return { ok: false, code: 'PAYLOAD_TOO_LARGE' };
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { ok: true, bytes };
}

/** The bytes must be UTF-8. */
function textOf(bytes: Uint8Array): BodyResult {
  try {
    return { ok: true, text: new TextDecoder('utf-8', { fatal: true }).decode(bytes) };
  } catch {
    return { ok: false, code: 'MALFORMED_JSON' };
  }
}

async function readBody(request: Request): Promise<BodyResult> {
  const body = await readBytes(request, MAX_BODY_BYTES);
  return body.ok ? textOf(body.bytes) : body;
}

type JsonResult = { readonly ok: true; readonly value: unknown } | BodyFailure;

export function jsonOf(bytes: Uint8Array): JsonResult {
  const body = textOf(bytes);
  if (!body.ok) return body;
  try {
    return { ok: true, value: JSON.parse(body.text) as unknown };
  } catch {
    return { ok: false, code: 'MALFORMED_JSON' };
  }
}

async function readJson(request: Request): Promise<JsonResult> {
  const body = await readBytes(request, MAX_BODY_BYTES);
  return body.ok ? jsonOf(body.bytes) : body;
}

/** `DELETE` takes no body; one that is sent must be empty or `{}` (unknown fields are rejected on writes, ARC-API-3). */
function emptyBodyIssues(text: string): readonly FieldIssue[] | 'MALFORMED_JSON' | null {
  if (text.trim() === '') return null;
  let value: unknown;
  try {
    value = JSON.parse(text) as unknown;
  } catch {
    return 'MALFORMED_JSON';
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return [{ path: '', code: 'INVALID_TYPE', message: 'This field has the wrong type.' }];
  }
  const keys = Object.keys(value);
  return keys.length === 0 ? null : keys.slice(0, 20).map((key) => ({ path: key, code: 'UNKNOWN_FIELD', message: 'This field is not allowed.' }));
}

/* ------------------------------------------------------------------------------------------------------------------ */
/* Handler                                                                                                             */
/* ------------------------------------------------------------------------------------------------------------------ */

/**
 * ARC-API-6 503 versus 500, from the composition surface only (the `src/server/db` barrel): a `DatabaseError` or a
 * database that does not answer is `503`; any other unexpected failure is `500`. Migration state is not inspected here.
 */
function defaultDatabaseHealthy(dataDir: string): boolean {
  return isDatabaseReachable(dataDir);
}

function defaultLog(line: string): void {
  logLegacyLine(line);
}

/** Maps a failed schema check to its response. */
function schemaFailure(result: Exclude<SchemaResult<unknown>, { ok: true }>, requestId: string): Response {
  return result.code === 'BASIS_FIELD_IMMUTABLE' ? apiError('BASIS_FIELD_IMMUTABLE', requestId) : apiError('VALIDATION_FAILED', requestId, result.issues);
}

/** Every product of the visitor, newest first, by the pages of the list. */
function allProducts(repository: InventoryRepository, userId: string): InventoryProduct[] {
  const products: InventoryProduct[] = [];
  for (let cursor: string | null = null; ; ) {
    const page: InventoryPage = repository.list(userId, { limit: INVENTORY_LIST_LIMITS.maxLimit, cursor });
    products.push(...page.items);
    if (page.nextCursor === null) return products;
    cursor = page.nextCursor;
  }
}

/** What a prepared request runs on, once the visitor is known. */
export interface ProductStores {
  readonly db: Database;
  readonly ids: InventoryIdGenerator;
  readonly clock: InventoryClock;
}

export type Outcome =
  | { readonly kind: 'error'; readonly response: Response }
  | { readonly kind: 'run'; readonly run: (repository: InventoryRepository, userId: string, stores: ProductStores) => Response };

/** Validates the request of `action` (no user, no database yet) and returns the repository step to run. */
async function prepare(action: ProductAction, request: Request, id: string | null, clock: InventoryClock, requestId: string): Promise<Outcome> {
  const error = (response: Response): Outcome => ({ kind: 'error', response });
  const found = (item: InventoryProduct | null, status = 200): Response =>
    item === null ? apiError('NOT_FOUND', requestId) : jsonResponse({ data: productView(item) }, status, requestId);
  const productId = id ?? '';

  if (action === 'list') {
    const query = parseListQuery(new URL(request.url).searchParams);
    if (!query.ok) return error(schemaFailure(query, requestId));
    return {
      kind: 'run',
      run: (repository, userId) => {
        let page;
        try {
          page = repository.list(userId, query.value);
        } catch (failure) {
          // The only RangeError left after validation is a well-formed cursor that does not decode (ARC-API-9).
          if (failure instanceof RangeError && query.value.cursor !== undefined) return apiError('VALIDATION_FAILED', requestId, [invalidCursorIssue()]);
          throw failure;
        }
        return jsonResponse({ data: page.items.map(productView), meta: { limit: page.limit, nextCursor: page.nextCursor } }, 200, requestId);
      },
    };
  }
  if (action === 'overview') {
    // Every product: the route values them all, and then filters, adds up and cuts the page (`./overview`).
    const query = parseOverviewQuery(new URL(request.url).searchParams);
    if (!query.ok) return error(schemaFailure(query, requestId));
    return { kind: 'run', run: (repository, userId) => jsonResponse({ data: allProducts(repository, userId).map(productView) }, 200, requestId) };
  }
  if (action === 'get') return { kind: 'run', run: (repository, userId) => found(repository.getById(userId, productId)) };
  if (action === 'purchases') {
    return {
      kind: 'run',
      run: (repository, userId) => {
        const history = repository.history(userId, productId);
        return history === null ? apiError('NOT_FOUND', requestId) : jsonResponse({ data: history.map(acquisitionView) }, 200, requestId);
      },
    };
  }
  if (action === 'delete') {
    const body = await readBody(request);
    if (!body.ok) return error(apiError(body.code, requestId));
    const issues = emptyBodyIssues(body.text);
    if (issues === 'MALFORMED_JSON') return error(apiError('MALFORMED_JSON', requestId));
    if (issues !== null) return error(apiError('VALIDATION_FAILED', requestId, issues));
    return { kind: 'run', run: (repository, userId) => found(repository.softDelete(userId, productId)) };
  }

  const json = await readJson(request);
  if (!json.ok) return error(apiError(json.code, requestId));
  if (action === 'create') {
    const input = parseCreateProduct(json.value, clock.now(), offeredRate(clock));
    if (!input.ok) return error(schemaFailure(input, requestId));
    return { kind: 'run', run: (repository, userId) => found(repository.create(userId, input.value), 201) };
  }
  if (action === 'patch') {
    const patch = parseProductPatch(json.value);
    if (!patch.ok) return error(schemaFailure(patch, requestId));
    const { marginMode, marginPercent } = patch.value;
    return {
      kind: 'run',
      run: (repository, userId) => {
        // ARC-ENT-8: a lone margin field must form a valid pair with the STORED counterpart. The owner-scoped read comes
        // first, so a missing, foreign or soft-deleted product is the same 404 as `update` gives; nothing is written
        // before the check, and the issue never reveals the stored value.
        if ((marginMode === undefined) !== (marginPercent === undefined)) {
          const current = repository.getById(userId, productId);
          if (current === null || current.product.deletedAt !== null) return apiError('NOT_FOUND', requestId);
          const mode = marginMode ?? current.product.marginMode;
          const percent = marginPercent ?? current.product.marginPercent;
          if (!isValidMarginPair(mode, percent)) {
            return apiError('VALIDATION_FAILED', requestId, [marginPairIssue(marginMode === undefined ? 'marginPercent' : 'marginMode')]);
          }
        }
        return found(repository.update(userId, productId, patch.value));
      },
    };
  }
  if (action === 'purchasePreview') {
    const purchase = parsePurchase(json.value, clock.now(), offeredRate(clock), true);
    if (!purchase.ok) return error(schemaFailure(purchase, requestId));
    return {
      kind: 'run',
      run: (repository, userId) => {
        const planned = repository.previewPurchase(userId, productId, purchase.value.acquisition);
        return planned === null ? apiError('NOT_FOUND', requestId) : jsonResponse({ data: productView(planned.after), meta: { before: planned.before } }, 200, requestId);
      },
    };
  }
  if (action === 'purchase') {
    const purchase = parsePurchase(json.value, clock.now(), offeredRate(clock), false);
    if (!purchase.ok) return error(schemaFailure(purchase, requestId));
    return { kind: 'run', run: (repository, userId) => found(repository.addPurchase(userId, productId, purchase.value.acquisition, purchase.value.seen), 201) };
  }
  const correction = parseCorrection(json.value, clock.now(), offeredRate(clock));
  if (!correction.ok) return error(schemaFailure(correction, requestId));
  return {
    kind: 'run',
    run: (repository, userId) => {
      // A correction that keeps the rate keeps its origin too. The version it names has to be one of this product's, which only its owner can read.
      const verified = parseCorrection(json.value, clock.now(), offeredOrRecordedRate(clock, repository, userId, productId));
      if (!verified.ok) return schemaFailure(verified, requestId);
      return found(repository.correctAcquisition(userId, productId, verified.value.acquisition, verified.value.reason));
    },
  };
}

/**
 * Serves one endpoint. Order: CSRF (`checkCsrf`) → body and schema → session (`getOrCreateSession`) →
 * repository → envelope. A rejected request therefore never creates a user or touches a row. `id` is the `:id` path
 * segment for the single-product endpoints and `null` for the collection.
 */
export async function handleProductRequest(action: ProductAction, request: Request, id: string | null, options: ProductHttpOptions = {}): Promise<Response> {
  return serveProducts(request, options, (clock, requestId) => prepare(action, request, id, clock, requestId));
}

/** The same order for the requests that another module prepares (`./backup`). */
export async function serveProducts(request: Request, options: ProductHttpOptions, prepareRequest: (clock: InventoryClock, requestId: string) => Promise<Outcome>): Promise<Response> {
  const requestId = (options.requestId ?? newRequestId)();
  let setCookie: string | null = null;
  const withCookie = (response: Response): Response => {
    if (setCookie !== null) response.headers.append('Set-Cookie', setCookie);
    return response;
  };
  try {
    const trustProxy = options.trustProxy ?? readTrustProxy();
    const csrf = checkCsrf(request, { trustProxy });
    if (!csrf.ok) return apiError(csrf.code, requestId);

    const clock = options.clock ?? systemClock;
    const prepared = await prepareRequest(clock, requestId);
    if (prepared.kind === 'error') return prepared.response;

    const session = await getOrCreateSession(request, { identity: options.identity, trustProxy });
    setCookie = session.setCookie;
    const dataDir = options.dataDir ?? readRuntimeConfig().dataDir;
    const stores: ProductStores = { db: openDatabase({ dataDir }), ids: options.ids ?? uuidIds, clock };
    return withCookie(prepared.run(createInventoryRepository(stores.db, stores), session.userId, stores));
  } catch (error) {
    if (error instanceof BasisFieldImmutableError) return withCookie(apiError('BASIS_FIELD_IMMUTABLE', requestId));
    if (error instanceof CorrectionReasonInvalidError) {
      return withCookie(apiError('VALIDATION_FAILED', requestId, [{ path: 'reason', code: 'INVALID_FORMAT', message: 'This field has an invalid format.' }]));
    }
    // ARC-API-6/8: a cost that is not an active cost of this product reads exactly like a missing resource.
    if (error instanceof AdditionalCostNotFoundError) return withCookie(apiError('NOT_FOUND', requestId));
    if (error instanceof PurchaseRefusedError) return withCookie(apiError('VALIDATION_FAILED', requestId, [purchaseIssue(error.field)]));
    if (error instanceof VersionConflictError) return withCookie(apiError('VERSION_CONFLICT', requestId));

    let unavailable = error instanceof DatabaseError;
    if (!unavailable) {
      try {
        const healthy = options.databaseHealthy ?? (() => defaultDatabaseHealthy(options.dataDir ?? readRuntimeConfig().dataDir));
        unavailable = !healthy();
      } catch {
        unavailable = true;
      }
    }
    const code: ProductErrorCode = unavailable ? 'SERVICE_UNAVAILABLE' : 'INTERNAL_ERROR';
    (options.log ?? defaultLog)(JSON.stringify({ level: 'error', msg: 'products request failed', code, requestId }));
    return withCookie(apiError(code, requestId));
  }
}
