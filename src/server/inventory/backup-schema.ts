/** Author: Roberto Martin — www.getconnection.us */
import type { AcquisitionRateSnapshot } from '../../domain/inventory/model';
import type { CopyPart, PortableCost, PortableProduct, PortablePurchase, ProductRest } from '../../domain/inventory/portable';
import { PurchaseRefusedError, assertPurchaseOrder } from '../../domain/inventory/mutations';
import { backupProof, isBackupProof, isSiteRate } from '../rates/reference';
import { MAX_FIELD_ISSUES, parseCorrection, parseCreateProduct, parseProductPatch, parsePurchase, purchaseIssue, type FieldIssue, type FieldIssueCode, type RateVerifier, type SchemaResult } from './schemas';

/**
 * The file of a copy of the products in both directions. It writes version 2 and reads both: in version 1 a product had one purchase, and every other
 * entry was a correction with its reason; since version 2 an entry without a reason is another purchase. A file comes from outside even when this site wrote it: every value passes the same
 * rules as if it were typed (`./schemas`), every field has to be there and no other is accepted, and the origin of a rate is believed only with the
 * signature that this server put next to it.
 */

export const BACKUP_FORMAT = 'sacacuenta-products';
export const BACKUP_VERSION = 2;
const READABLE_VERSIONS: readonly unknown[] = [1, BACKUP_VERSION];

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);

/* ------------------------------------------------------------------------------------------------------------------ */
/* Writing                                                                                                             */
/* ------------------------------------------------------------------------------------------------------------------ */

function purchaseFile({ rateSnapshot: snapshot, ...purchase }: PortablePurchase): Json {
  if (snapshot === null) return { ...purchase, rateSnapshot: null };
  const proof = isSiteRate(snapshot) ? backupProof({ currency: purchase.purchaseCurrency, purchasedAt: purchase.purchasedAt, snapshot }) : null;
  return { ...purchase, rateSnapshot: { cupPerUnit: snapshot.cupPerUnit, source: snapshot.source, isMock: snapshot.isMock, observedAt: snapshot.observedAt ?? null, proof } };
}

/** The file: the products and nothing about the visitor, the session or the site. */
export const backupFile = (products: readonly PortableProduct[], now: Date): Json => ({
  format: BACKUP_FORMAT,
  version: BACKUP_VERSION,
  exportedAt: now.toISOString(),
  products: products.map(({ purchases, ...product }) => ({ ...product, purchases: purchases.map(purchaseFile) })),
});

/* ------------------------------------------------------------------------------------------------------------------ */
/* Reading                                                                                                             */
/* ------------------------------------------------------------------------------------------------------------------ */

const FILE_FIELDS = ['format', 'version', 'exportedAt', 'products'];
const REST_FIELDS = ['purchases', 'additionalCosts'];
const PRODUCT_FIELDS = ['id', 'name', 'notes', 'quantityOnHand', 'marginMode', 'marginPercent', 'roundingMode', 'roundingStep', 'createdAt', 'additionalCosts', 'purchases'];
const PURCHASE_FIELDS = ['purchaseAmount', 'purchaseCurrency', 'amountBasis', 'quantityPurchased', 'purchasedAt', 'correctionReason', 'recordedAt', 'rateSnapshot'];
const COST_FIELDS = ['label', 'amount', 'currency', 'basis', 'addedAt', 'removedAt'];
const SNAPSHOT_FIELDS = ['cupPerUnit', 'source', 'isMock', 'observedAt', 'proof'];

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const DAY_MS = 86_400_000;

/** `unconfirmedRates`: rates that say they are of the site and this server cannot confirm; they are kept with an unknown origin. */
export type ReadBackup = Pick<CopyPart, 'products' | 'unconfirmedRates'>;
export type BackupResult = SchemaResult<ReadBackup> | { readonly ok: false; readonly code: 'UNSUPPORTED_VERSION' };

const MESSAGES: Partial<Record<FieldIssueCode, string>> = {
  REQUIRED: 'This field is required.',
  UNKNOWN_FIELD: 'This field is not allowed.',
  INVALID_TYPE: 'This field has the wrong type.',
  INVALID_FORMAT: 'This field has an invalid format.',
  OUT_OF_RANGE: 'This field is out of range.',
};

type CostDates = { readonly addedAt: string; readonly removedAt: string | null };
type RawVersion = { readonly at: string; readonly acquisition: Json; readonly verify: RateVerifier; readonly correctionReason: unknown; readonly recordedAt: string };
const enteredCost = (cost: Json | null): Json => ({ label: cost?.['label'], amount: cost?.['amount'], currency: cost?.['currency'], basis: cost?.['basis'] });

/** There are already as many issues as an answer has: the rest of the file does not need to be read. */
class EnoughIssues extends Error {}

class Reader {
  readonly issues: FieldIssue[] = [];
  unconfirmedRates = 0;
  constructor(private readonly now: Date, private readonly version: unknown) {}

  private report(issue: FieldIssue): void {
    this.issues.push(issue);
    if (this.issues.length >= MAX_FIELD_ISSUES) throw new EnoughIssues();
  }

  fail(path: string, code: FieldIssueCode): void {
    this.report({ path, code, message: MESSAGES[code] ?? '' });
  }

  /** An object with exactly these fields. */
  object(value: unknown, path: string, fields: readonly string[]): Json | null {
    if (!isObject(value)) return this.fail(path, 'INVALID_TYPE'), null;
    for (const key of Object.keys(value)) if (!fields.includes(key)) this.fail(`${path}.${key}`, 'UNKNOWN_FIELD');
    const absent = fields.filter((key) => !Object.hasOwn(value, key));
    for (const key of absent) this.fail(`${path}.${key}`, 'REQUIRED');
    return absent.length === 0 ? value : null;
  }

  array(value: unknown, path: string): readonly unknown[] {
    if (Array.isArray(value)) return value;
    this.fail(path, 'INVALID_TYPE');
    return [];
  }

  /** A moment as this site writes it; the same day of grace as a purchase date, for clocks that differ. */
  timestamp(value: unknown, path: string): string {
    if (typeof value !== 'string') this.fail(path, 'INVALID_TYPE');
    else if (!TIMESTAMP.test(value) || Number.isNaN(Date.parse(value)) || new Date(value).toISOString() !== value) this.fail(path, 'INVALID_FORMAT');
    else if (Date.parse(value) > this.now.getTime() + DAY_MS) this.fail(path, 'OUT_OF_RANGE');
    return String(value);
  }

  /** The value of a check of `./schemas`, whose paths start at the object that it was given. */
  checked<T>(result: SchemaResult<T>, pathOf: (path: string) => string): T | null {
    if (result.ok) return result.value;
    for (const issue of result.code === 'VALIDATION_FAILED' ? result.issues : []) this.report({ ...issue, path: pathOf(issue.path) });
    return null;
  }

  /** The snapshot as a request would bring it, and who confirms its origin. */
  private snapshot(value: unknown, path: string): { readonly body: Json | null; readonly verify: RateVerifier } {
    const none: RateVerifier = () => null;
    if (value === null) return { body: null, verify: none };
    const snapshot = this.object(value, path, SNAPSHOT_FIELDS);
    if (snapshot === null) return { body: null, verify: none };
    const { cupPerUnit, source, isMock, observedAt, proof } = snapshot;
    if (typeof source !== 'string') this.fail(`${path}.source`, 'INVALID_TYPE');
    if (typeof isMock !== 'boolean') this.fail(`${path}.isMock`, 'INVALID_TYPE');
    if (observedAt !== null) this.timestamp(observedAt, `${path}.observedAt`);
    if (proof !== null && typeof proof !== 'string') this.fail(`${path}.proof`, 'INVALID_TYPE');
    if (source === 'personal') return { body: { cupPerUnit, personal: true }, verify: none };
    if (source === 'user' || typeof source !== 'string') return { body: { cupPerUnit }, verify: none };
    return {
      body: { cupPerUnit, reference: '' },
      verify: (_claim, purchase) => {
        const claimed: AcquisitionRateSnapshot = { cupPerUnit: purchase.cupPerUnit, source, isMock: isMock === true, ...(typeof observedAt === 'string' ? { observedAt } : {}) };
        if (typeof proof === 'string' && isBackupProof(proof, { currency: purchase.currency, purchasedAt: purchase.purchasedAt, snapshot: claimed })) return claimed;
        this.unconfirmedRates += 1;
        return null;
      },
    };
  }

  /** The purchases go by date, as when they are entered. A correction is compared with the purchase before the one it corrects. */
  order(history: readonly PortablePurchase[], path: string): void {
    let before: string | null = null;
    history.forEach(({ correctionReason, purchasedAt }, index) => {
      if (index > 0 && correctionReason === null) before = history[index - 1]?.purchasedAt ?? null;
      try {
        assertPurchaseOrder(purchasedAt, before);
      } catch (error) {
        if (!(error instanceof PurchaseRefusedError)) throw error;
        this.report(purchaseIssue(error.field, `${path}[${index}]`));
      }
    });
  }

  /** A product comes once. */
  unique(products: readonly (Pick<PortableProduct, 'id'> | null)[], path: string): void {
    const seen = new Set<string>();
    products.forEach((product, index) => {
      if (product === null) return;
      if (seen.has(product.id)) this.fail(`${path}.products[${index}].id`, 'INVALID_FORMAT');
      seen.add(product.id);
    });
  }

  product(value: unknown, path: string): PortableProduct | null {
    const raw = this.object(value, path, PRODUCT_FIELDS);
    if (raw === null) return null;
    const { id, createdAt, additionalCosts, purchases, ...settings } = raw;
    if (typeof id !== 'string' || !UUID_V4.test(id)) this.fail(`${path}.id`, 'INVALID_FORMAT');

    const { costs, dates: costDates } = this.costs(additionalCosts, path);
    const versions = this.versions(purchases, path);
    const created = this.timestamp(createdAt, `${path}.createdAt`);
    const [first, ...later] = versions;
    if (first === undefined) this.fail(`${path}.purchases`, 'REQUIRED');
    if (first === undefined || first === null || versions.includes(null) || costs.includes(null)) return null;
    if (first.correctionReason !== null) this.fail(`${first.at}.correctionReason`, 'INVALID_FORMAT');

    const body = {
      ...settings,
      acquisition: first.acquisition,
      additionalCosts: costs.map(enteredCost),
    };
    const product = this.checked(parseCreateProduct(body, this.now, first.verify), (at) => (at.startsWith('acquisition') ? at.replace('acquisition', first.at) : `${path}.${at}`));
    const others = later.map((version) => this.laterVersion(version as RawVersion));
    if (product === null || others.includes(null)) return null;
    const { acquisition, additionalCosts: checkedCosts, ...rest } = product;
    const history: PortablePurchase[] = [{ ...acquisition, correctionReason: null, recordedAt: first.recordedAt }, ...(others as PortablePurchase[])];
    this.order(history, `${path}.purchases`);
    return {
      ...rest,
      id: id as string,
      createdAt: created,
      purchases: history,
      additionalCosts: checkedCosts.map((cost, index): PortableCost => ({ ...cost, ...(costDates[index] as CostDates) })),
    };
  }

  /** More history of a product that began in another part. Its order by date is checked when the product is whole. */
  rest(value: unknown, path: string): ProductRest | null {
    const raw = this.object(value, path, REST_FIELDS);
    if (raw === null) return null;
    const { costs, dates } = this.costs(raw['additionalCosts'], path);
    const versions = this.versions(raw['purchases'], path);
    if (versions.includes(null) || costs.includes(null)) return null;
    const purchases = versions.map((version) => this.laterVersion(version as RawVersion));
    const added = this.checked(parseProductPatch({ addAdditionalCosts: costs.map(enteredCost) }), (at) => at.replace('addAdditionalCosts', `${path}.additionalCosts`));
    if (added === null || purchases.includes(null)) return null;
    return { purchases: purchases as PortablePurchase[], additionalCosts: (added.addAdditionalCosts ?? []).map((cost, index) => ({ ...cost, ...(dates[index] as CostDates) })) };
  }

  private costs(value: unknown, path: string): { readonly costs: readonly (Json | null)[]; readonly dates: readonly (CostDates | null)[] } {
    const costs = this.array(value, `${path}.additionalCosts`).map((cost, index) => this.object(cost, `${path}.additionalCosts[${index}]`, COST_FIELDS));
    const dates = costs.map((cost, index) => {
      const at = `${path}.additionalCosts[${index}]`;
      return cost === null ? null : { addedAt: this.timestamp(cost['addedAt'], `${at}.addedAt`), removedAt: cost['removedAt'] === null ? null : this.timestamp(cost['removedAt'], `${at}.removedAt`) };
    });
    return { costs, dates };
  }

  private versions(value: unknown, path: string): readonly (RawVersion | null)[] {
    return this.array(value, `${path}.purchases`).map((purchase, index) => {
      const at = `${path}.purchases[${index}]`;
      const object = this.object(purchase, at, PURCHASE_FIELDS);
      if (object === null) return null;
      const { correctionReason, recordedAt, rateSnapshot, ...acquisition } = object;
      const { body, verify } = this.snapshot(rateSnapshot, `${at}.rateSnapshot`);
      return { at, acquisition: { ...acquisition, rateSnapshot: body }, verify, correctionReason, recordedAt: this.timestamp(recordedAt, `${at}.recordedAt`) };
    });
  }

  /** Any version but the first of a product: another purchase, or a correction with its reason. */
  private laterVersion({ at, acquisition, verify, correctionReason, recordedAt }: RawVersion): PortablePurchase | null {
    if (correctionReason === null && this.version === BACKUP_VERSION) {
      const value = this.checked(parsePurchase({ acquisition }, this.now, verify, true), (issue) => issue.replace('acquisition', at));
      return value === null ? null : { ...value.acquisition, correctionReason, recordedAt };
    }
    const value = this.checked(parseCorrection({ acquisition, reason: correctionReason }, this.now, verify), (issue) => (issue === 'reason' ? `${at}.correctionReason` : issue.replace('acquisition', at)));
    return value === null ? null : { ...value.acquisition, correctionReason: value.reason, recordedAt };
  }
}

/** The products of a file, or why it is refused. A file with one wrong value is refused whole: half a copy would pass for a complete one. */
export const parseBackup = (value: unknown, path: string, now: Date): BackupResult => reading(value, now, (reader) => readFile(reader, value, path));

/** A part of a large copy: the file with some of its products and, in `rest`, the end of the product that did not fit in the part before. */
export const parsePart = (value: unknown, rest: unknown, now: Date): SchemaResult<CopyPart> | Extract<BackupResult, { code: 'UNSUPPORTED_VERSION' }> =>
  reading(value, now, (reader) => {
    const read = readFile(reader, value, 'backup');
    if (!read.ok) return read;
    const more = rest === null ? null : reader.rest(rest, 'rest');
    if (reader.issues.length > 0) return { ok: false, code: 'VALIDATION_FAILED', issues: reader.issues };
    return { ok: true, value: { rest: more, products: read.value.products, unconfirmedRates: reader.unconfirmedRates } };
  });

/** The whole copy, with what only shows when it is whole: a product twice, and the order of a history that came in several parts. */
export function joinParts(parts: readonly CopyPart[]): SchemaResult<ReadBackup> {
  const reader = new Reader(new Date(0), BACKUP_VERSION);
  type Growing = Omit<PortableProduct, 'purchases' | 'additionalCosts'> & { purchases: PortablePurchase[]; additionalCosts: PortableCost[] };
  const products: Growing[] = [];
  const continued = new Set<number>();
  try {
    for (const { rest, products: more } of parts) {
      if (rest !== null) {
        const last = products.at(-1);
        if (last === undefined) reader.fail('rest', 'INVALID_FORMAT');
        else {
          for (const purchase of rest.purchases) last.purchases.push(purchase);
          for (const cost of rest.additionalCosts) last.additionalCosts.push(cost);
          continued.add(products.length - 1);
        }
      }
      for (const product of more) products.push({ ...product, purchases: [...product.purchases], additionalCosts: [...product.additionalCosts] });
    }
    for (const index of continued) reader.order((products[index] as Growing).purchases, `backup.products[${index}].purchases`);
    reader.unique(products, 'backup');
  } catch (error) {
    if (!(error instanceof EnoughIssues)) throw error;
  }
  if (reader.issues.length > 0) return { ok: false, code: 'VALIDATION_FAILED', issues: reader.issues };
  return { ok: true, value: { products, unconfirmedRates: parts.reduce((sum, part) => sum + part.unconfirmedRates, 0) } };
}

function reading<T>(value: unknown, now: Date, read: (reader: Reader) => T): T | { readonly ok: false; readonly code: 'VALIDATION_FAILED'; readonly issues: readonly FieldIssue[] } {
  const reader = new Reader(now, isObject(value) ? value['version'] : undefined);
  try {
    return read(reader);
  } catch (error) {
    if (error instanceof EnoughIssues) return { ok: false, code: 'VALIDATION_FAILED', issues: reader.issues };
    throw error;
  }
}

function readFile(reader: Reader, value: unknown, path: string): BackupResult {
  if (!isObject(value) || value['format'] !== BACKUP_FORMAT) {
    reader.fail(`${path}.format`, 'INVALID_FORMAT');
    return { ok: false, code: 'VALIDATION_FAILED', issues: reader.issues };
  }
  // The version comes before everything else: what another one brings is not an error of this file.
  const readable = READABLE_VERSIONS.includes(value['version']);
  if (!readable && Number.isInteger(value['version']) && (value['version'] as number) > 0) return { ok: false, code: 'UNSUPPORTED_VERSION' };
  if (!readable) reader.fail(`${path}.version`, 'INVALID_FORMAT');
  const file = reader.object(value, path, FILE_FIELDS);
  if (file !== null) reader.timestamp(file['exportedAt'], `${path}.exportedAt`);
  const products = file === null ? [] : reader.array(file['products'], `${path}.products`).map((product, index) => reader.product(product, `${path}.products[${index}]`));
  reader.unique(products, path);
  if (reader.issues.length > 0) return { ok: false, code: 'VALIDATION_FAILED', issues: reader.issues };
  return { ok: true, value: { products: products as PortableProduct[], unconfirmedRates: reader.unconfirmedRates } };
}
