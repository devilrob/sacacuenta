/** Author: Roberto Martin — www.getconnection.us */
import { createHash } from 'node:crypto';
import { promisify } from 'node:util';
import { gunzip } from 'node:zlib';
import { classify, contentOf, type Incoming, type IncomingState, type OwnedProduct } from '../../domain/inventory/portable';
import { createImportTransferRepository, type ReceivedPart, type TransferManifest } from '../db/import-transfer-repository';
import { createTransferRepository } from '../db/transfer-repository';
import { backupFile, joinParts, parseBackup, parsePart, type ReadBackup } from './backup-schema';
import { apiError, jsonOf, jsonResponse, readBytes, serveProducts, type Outcome, type ProductHttpOptions, type ProductStores } from './http';
import type { FieldIssue } from './schemas';

/**
 * The copies of the products (JSON): `GET /api/products/backup`, `POST /api/products/import/preview` and `POST /api/products/import`. The visitor is the
 * one of the session, always; the file never says whose it is. An import is what its preview showed or nothing: the preview gives a `plan`, a digest of
 * the file and of what the visitor has, and the import repeats the reading and the writing in one transaction and stops if the digest is another.
 * No product is written before the whole copy is known to be valid. One that does not fit in a request comes in parts to `POST /api/products/import/parts`,
 * which only keeps them; then the same preview and the same import work on all of it, named by its `upload` instead of its `backup`. The first part
 * announces the complete copy, and what is not exactly that is refused, whatever happened to the rest.
 * Without other instructions it only adds what the visitor does not have. Replacing takes the choice and the exact number of products to lose.
 */

/** What a request can weigh, before and after decompressing it: below the 1 MiB that the documented proxy accepts. */
export const MAX_REQUEST_BYTES = 1_000_000;

const decompress = promisify(gunzip);

/** The JSON of a request, plain or with `Content-Encoding: gzip`. It stops decompressing at the limit, whatever the file says that it weighs. */
async function readCopy(request: Request): Promise<ReturnType<typeof jsonOf>> {
  const body = await readBytes(request, MAX_REQUEST_BYTES);
  if (!body.ok) return body;
  if (request.headers.get('content-encoding')?.trim().toLowerCase() !== 'gzip') return jsonOf(body.bytes);
  try {
    return jsonOf(await decompress(body.bytes, { maxOutputLength: MAX_REQUEST_BYTES }));
  } catch (error) {
    return { ok: false, code: (error as { code?: unknown }).code === 'ERR_BUFFER_TOO_LARGE' ? 'PAYLOAD_TOO_LARGE' : 'MALFORMED_JSON' };
  }
}

class ImportChangedError extends Error {}
/** The copy of the request cannot be used; the transaction ends without writing. */
class CopyRefusedError extends Error {
  constructor(readonly response: Response) {
    super('copy refused');
  }
}

const issue = (path: string, code: FieldIssue['code'], message: string): FieldIssue => ({ path, code, message });
const refused = (requestId: string, ...issues: readonly FieldIssue[]): Outcome => ({ kind: 'error', response: apiError('VALIDATION_FAILED', requestId, issues) });

type ImportKind = 'part' | 'preview' | 'import';
const REQUEST_FIELDS = { part: ['backup', 'rest', 'upload', 'position', 'transfer'], preview: ['backup', 'upload'], import: ['backup', 'upload', 'plan', 'sameName', 'different', 'confirmReplace'] } as const;
const UPLOAD = /^[0-9a-f-]{36}$/;

interface ImportChoices {
  readonly plan: string;
  readonly addSameName: boolean;
  readonly replace: boolean;
  readonly confirmReplace: number;
}

/** The choices of an import; what is not said is the harmless one. */
function choicesOf(body: Record<string, unknown>): ImportChoices | FieldIssue {
  const { plan, sameName = 'SKIP', different = 'KEEP', confirmReplace = 0 } = body;
  if (typeof plan !== 'string' || !/^[0-9a-f]{64}$/.test(plan)) return issue('plan', 'INVALID_FORMAT', 'This field has an invalid format.');
  if (sameName !== 'SKIP' && sameName !== 'ADD') return issue('sameName', 'INVALID_ENUM', 'This field must be one of the allowed values.');
  if (different !== 'KEEP' && different !== 'REPLACE') return issue('different', 'INVALID_ENUM', 'This field must be one of the allowed values.');
  if (typeof confirmReplace !== 'number') return issue('confirmReplace', 'INVALID_TYPE', 'This field has the wrong type.');
  return { plan, addSameName: sameName === 'ADD', replace: different === 'REPLACE', confirmReplace };
}

/** What a request brings: the products, and the transfer that they came in. */
type Copy = ReadBackup & { readonly transfer: string | null };

/** Digest of the products of the file, of what each one is for this visitor and of the ones that would be lost, and of the transfer that brought them. */
function planOf(items: readonly Incoming[], owned: readonly OwnedProduct[], transfer: string | null): string {
  const mine = new Map(owned.map(({ productId, portable }) => [productId, contentOf(portable)]));
  const lines = items.map(({ product, state, productId }) => [product.id, state, contentOf(product), productId, productId === null ? null : mine.get(productId)]);
  return createHash('sha256').update(JSON.stringify([transfer, lines])).digest('hex');
}

const withState = (items: readonly Incoming[], state: IncomingState): readonly Incoming[] => items.filter((item) => item.state === state);

function previewOf({ products, unconfirmedRates, transfer }: Copy, owned: readonly OwnedProduct[]): Record<string, unknown> {
  const items = classify(products, owned);
  const names = (state: IncomingState) => withState(items, state).map(({ product }) => product.name);
  return { plan: planOf(items, owned, transfer), new: names('NEW'), same: names('SAME'), different: names('DIFFERENT'), sameName: names('SAME_NAME'), unconfirmedRates };
}

/** What an import writes, decided inside its transaction. */
const decide = ({ products, transfer }: Copy, choices: ImportChoices) => (owned: readonly OwnedProduct[]) => {
  const items = classify(products, owned);
  if (planOf(items, owned, transfer) !== choices.plan) throw new ImportChangedError();
  const replaced = choices.replace ? withState(items, 'DIFFERENT') : [];
  const added = [...withState(items, 'NEW'), ...(choices.addSameName ? withState(items, 'SAME_NAME') : [])];
  // Not the number that the visitor confirmed: they were told something else.
  if (replaced.length !== choices.confirmReplace) throw new ImportChangedError();
  return { add: [...added, ...replaced].map(({ product }) => product), remove: replaced.map(({ productId }) => productId as string) };
};

const isCount = (value: unknown, least: number): value is number => Number.isSafeInteger(value) && (value as number) >= least;
const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');

/** What the first part announces, with exactly these fields. */
function manifestOf(value: unknown): TransferManifest | null {
  if (typeof value !== 'object' || value === null || Object.keys(value).toSorted().join() !== 'bytes,parts,products,sha256') return null;
  const { parts, products, bytes, sha256: digest } = value as Record<string, unknown>;
  return isCount(parts, 1) && isCount(products, 0) && isCount(bytes, 1) && typeof digest === 'string' && /^[0-9a-f]{64}$/.test(digest) ? { parts, products, bytes, sha256: digest } : null;
}

/** Keeps a part of a large copy, already checked: the first one, with what the whole copy will be, or the next one of a transfer that has not expired. */
function preparePart(fields: Record<string, unknown>, now: Date, requestId: string): Outcome {
  const { backup, rest = null, upload = null, position, transfer } = fields;
  if (upload !== null && (typeof upload !== 'string' || !UPLOAD.test(upload))) return refused(requestId, issue('upload', 'INVALID_FORMAT', 'This field has an invalid format.'));
  if (!isCount(position, 0) || (upload === null) !== (position === 0)) return refused(requestId, issue('position', 'INVALID_FORMAT', 'This field has an invalid format.'));
  const manifest = manifestOf(transfer);
  if ((upload === null) !== (manifest !== null) || (upload !== null && transfer !== undefined)) return refused(requestId, issue('transfer', 'INVALID_FORMAT', 'This field has an invalid format.'));
  const read = parsePart(backup, rest, now);
  if (!read.ok) return unreadable(read, requestId);
  const text = JSON.stringify([backup, rest]); // the same text that the browser measured
  const part: ReceivedPart = { bytes: Buffer.byteLength(text), sha256: sha256(text), content: read.value };
  return {
    kind: 'run',
    run: (_repository, userId, stores) => {
      const transfers = createImportTransferRepository(stores.db, stores);
      transfers.expire();
      if (manifest !== null) return jsonResponse({ data: { upload: transfers.start(userId, manifest, part) } }, 200, requestId);
      return transfers.add(userId, upload as string, position, part) ? jsonResponse({ data: { upload } }, 200, requestId) : apiError('UPLOAD_INTERRUPTED', requestId);
    },
  };
}

const unreadable = (read: Exclude<ReturnType<typeof parseBackup>, { ok: true }>, requestId: string): Outcome => ({
  kind: 'error',
  response: read.code === 'VALIDATION_FAILED' ? apiError(read.code, requestId, read.issues) : apiError(read.code === 'UNSUPPORTED_VERSION' ? read.code : 'INTERNAL_ERROR', requestId),
});

/** The copy of a request: in it, or in the parts that came before. */
function sourceOf(fields: Record<string, unknown>, now: Date, requestId: string): Outcome | ((userId: string, stores: ProductStores) => Copy | Response) {
  const { upload } = fields;
  if (upload === undefined) {
    const read = parseBackup(fields['backup'], 'backup', now);
    return read.ok ? () => ({ ...read.value, transfer: null }) : unreadable(read, requestId);
  }
  if (typeof upload !== 'string' || !UPLOAD.test(upload) || fields['backup'] !== undefined) return refused(requestId, issue('upload', 'INVALID_FORMAT', 'This field has an invalid format.'));
  return (userId, stores) => {
    const complete = createImportTransferRepository(stores.db, stores).complete(userId, upload);
    if (complete === null) return apiError('UPLOAD_INTERRUPTED', requestId);
    if (complete === 'USED') return apiError('UPLOAD_USED', requestId);
    const whole = joinParts(complete.parts);
    if (!whole.ok) return apiError('VALIDATION_FAILED', requestId, whole.code === 'VALIDATION_FAILED' ? whole.issues : []);
    return { ...whole.value, transfer: JSON.stringify([upload, complete.manifest]) };
  };
}

async function prepareImport(request: Request, kind: ImportKind, now: Date, requestId: string): Promise<Outcome> {
  const json = await readCopy(request);
  if (!json.ok) return { kind: 'error', response: apiError(json.code, requestId) };
  const body = json.value;
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return refused(requestId, issue('', 'INVALID_TYPE', 'This field has the wrong type.'));
  const unknown = Object.keys(body).filter((key) => !(REQUEST_FIELDS[kind] as readonly string[]).includes(key));
  if (unknown.length > 0) return refused(requestId, ...unknown.slice(0, 20).map((key) => issue(key, 'UNKNOWN_FIELD', 'This field is not allowed.')));
  const fields = body as Record<string, unknown>;
  if (kind === 'part') return preparePart(fields, now, requestId);
  const source = sourceOf(fields, now, requestId);
  if (typeof source !== 'function') return source;
  if (kind === 'preview') {
    return {
      kind: 'run',
      run: (_repository, userId, stores) => {
        createImportTransferRepository(stores.db, stores).expire();
        const copy = source(userId, stores);
        return copy instanceof Response ? copy : jsonResponse({ data: previewOf(copy, createTransferRepository(stores.db, stores).owned(userId)) }, 200, requestId);
      },
    };
  }

  const choices = choicesOf(fields);
  if ('path' in choices) return refused(requestId, choices);
  return {
    kind: 'run',
    run: (_repository, userId, stores) => {
      const transfers = createImportTransferRepository(stores.db, stores);
      transfers.expire();
      try {
        // The copy is read, compared with its preview, written and marked as used in one transaction.
        const { add, remove } = createTransferRepository(stores.db, stores).apply(userId, (owned) => {
          const copy = source(userId, stores);
          if (copy instanceof Response) throw new CopyRefusedError(copy);
          const decided = decide(copy, choices)(owned);
          if (typeof fields['upload'] === 'string') transfers.finish(userId, fields['upload']);
          return decided;
        });
        return jsonResponse({ data: { added: add.length - remove.length, replaced: remove.length } }, 200, requestId);
      } catch (error) {
        if (error instanceof CopyRefusedError) return error.response;
        if (error instanceof ImportChangedError) return apiError('IMPORT_CHANGED', requestId);
        throw error;
      }
    },
  };
}

export const handleImport = (kind: ImportKind, request: Request, options: ProductHttpOptions = {}): Promise<Response> =>
  serveProducts(request, options, (clock, requestId) => prepareImport(request, kind, clock.now(), requestId));

/** Every live product of the visitor as a file to keep. */
export const handleBackup = (request: Request, options: ProductHttpOptions = {}): Promise<Response> =>
  serveProducts(request, options, (clock, requestId) =>
    Promise.resolve({
      kind: 'run',
      run: (_repository, userId, stores) => {
        const products = createTransferRepository(stores.db, stores).owned(userId).map(({ portable }) => portable);
        return jsonResponse(backupFile(products, clock.now()), 200, requestId, { 'Content-Disposition': 'attachment; filename="sacacuenta-copia.json"' });
      },
    }),
  );
