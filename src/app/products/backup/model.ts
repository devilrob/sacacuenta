/** Author: Roberto Martin — www.getconnection.us */
import { effectOf, manifestOf, packed, partsOf, type Choices, type Part, type Preview } from '../../backup-copy';

/**
 * The requests of the copy screen, and the only module besides the forms that changes products: it asks what a file would bring, and brings it exactly as
 * that answer said. The server validates everything; here only what cannot be read as JSON is refused without asking.
 */

export const BACKUP_URL = '/api/products/backup';
const PREVIEW_URL = '/api/products/import/preview';
const IMPORT_URL = '/api/products/import';
const PARTS_URL = '/api/products/import/parts';

type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

/** `notBackup`: another file, or a damaged one. `version`: a copy of a newer SacaCuenta. `invalid`: a copy with a value that is not accepted. `interrupted`: a large copy
 * that did not arrive complete, or that waited too long. `lost`: no answer to an import, which may have been made. After any other, nothing changed. */
export type Refusal = 'notBackup' | 'version' | 'invalid' | 'interrupted' | 'changed' | 'lost' | 'error';
/** The copy itself, or the name of the one whose parts the server keeps. */
type Source = { readonly backup: unknown } | { readonly upload: string };
export type Opened = { readonly source: Source; readonly preview: Preview };
export type OpenResult = { readonly kind: 'ok'; readonly opened: Opened } | { readonly kind: Refusal };
export type BringResult = { readonly kind: 'ok' | Refusal };

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const isNames = (value: unknown): value is string[] => Array.isArray(value) && value.every((name) => typeof name === 'string');
const isPreview = (value: unknown): value is Preview =>
  isRecord(value) && typeof value['plan'] === 'string' && typeof value['unconfirmedRates'] === 'number' && ['new', 'same', 'different', 'sameName'].every((key) => isNames(value[key]));

/** Which refusal an error of the API is. A wrong format or a body that is no copy at all is the same thing for the reader. */
function refusalOf(status: number, body: unknown): Refusal {
  const error = isRecord(body) && isRecord(body['error']) ? body['error'] : {};
  if (error['code'] === 'UNSUPPORTED_VERSION') return 'version';
  if (error['code'] === 'UPLOAD_INTERRUPTED') return 'interrupted';
  if (error['code'] === 'UPLOAD_USED') return 'lost'; // an answer was lost before this one
  if (status === 409) return 'changed';
  if (error['code'] !== 'VALIDATION_FAILED') return 'error';
  const fields = isRecord(error['details']) && Array.isArray(error['details']['fields']) ? error['details']['fields'] : [];
  return fields.some((field) => isRecord(field) && (field['path'] === 'backup.format' || field['path'] === 'backup.version')) ? 'notBackup' : 'invalid';
}

async function send(fetchImpl: Fetch, url: string, body: unknown): Promise<{ readonly ok: true; readonly data: unknown } | { readonly ok: false; readonly refusal: Refusal }> {
  try {
    const request = await packed(JSON.stringify(body));
    const response = await fetchImpl(url, { method: 'POST', credentials: 'same-origin', cache: 'no-store', headers: { accept: 'application/json', 'content-type': 'application/json', ...request.headers }, body: request.body });
    if (response.status === 413) return { ok: false, refusal: 'invalid' }; // no value that this site writes is so large
    const answer: unknown = await response.json();
    return response.ok ? { ok: true, data: isRecord(answer) ? answer['data'] : null } : { ok: false, refusal: refusalOf(response.status, answer) };
  } catch {
    return { ok: false, refusal: 'lost' };
  }
}

/** Sends the parts of a large copy, in order. The first one says what the complete copy is, and the server answers with its name. */
async function keepParts(fetchImpl: Fetch, parts: readonly Part[]): Promise<{ readonly ok: true; readonly source: Source } | { readonly ok: false; readonly refusal: Refusal }> {
  const transfer = await manifestOf(parts).catch(() => null); // a browser gives digests only to a secure page
  if (transfer === null) return { ok: false, refusal: 'error' };
  let upload: string | null = null;
  for (const [position, part] of parts.entries()) {
    const answer = await send(fetchImpl, PARTS_URL, { ...part, upload, position, ...(upload === null ? { transfer } : {}) });
    if (!answer.ok) return { ok: false, refusal: answer.refusal === 'lost' ? 'interrupted' : answer.refusal };
    if (!isRecord(answer.data) || typeof answer.data['upload'] !== 'string') return { ok: false, refusal: 'error' };
    upload = answer.data['upload'];
  }
  return upload === null ? { ok: false, refusal: 'error' } : { ok: true, source: { upload } };
}

/** Reads a file and asks what it would bring. It changes nothing. */
export async function openBackup(fetchImpl: Fetch, text: string): Promise<OpenResult> {
  let backup: unknown;
  try {
    backup = JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch {
    return { kind: 'notBackup' };
  }
  const refused = (refusal: Refusal): OpenResult => ({ kind: refusal === 'lost' ? 'error' : refusal });
  const parts = partsOf(backup);
  const kept = parts === null ? { ok: true as const, source: { backup } } : await keepParts(fetchImpl, parts);
  if (!kept.ok) return refused(kept.refusal);
  const answer = await send(fetchImpl, PREVIEW_URL, kept.source);
  if (!answer.ok) return refused(answer.refusal);
  return isPreview(answer.data) ? { kind: 'ok', opened: { source: kept.source, preview: answer.data } } : { kind: 'error' };
}

/** Brings the copy as it was previewed, confirming the exact number of products that it replaces. */
export async function bringBackup(fetchImpl: Fetch, { source, preview }: Opened, choices: Choices): Promise<BringResult> {
  const answer = await send(fetchImpl, IMPORT_URL, { ...source, plan: preview.plan, sameName: choices.addSameName ? 'ADD' : 'SKIP', different: choices.replace ? 'REPLACE' : 'KEEP', confirmReplace: effectOf(preview, choices).replace });
  return { kind: answer.ok ? 'ok' : answer.refusal };
}
