/** Author: Roberto Martin — www.getconnection.us */
import { effectOf, packed, type Choices, type Preview } from '../../backup-copy';

/**
 * The requests of the copy screen, and the only module besides the forms that changes products: it asks what a file would bring, and brings it exactly as
 * that answer said. The server validates everything; here only what cannot be read as JSON is refused without asking.
 */

export const BACKUP_URL = '/api/products/backup';
const PREVIEW_URL = '/api/products/import/preview';
const IMPORT_URL = '/api/products/import';

type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

/** `notBackup`: another file, or a damaged one. `version`: a copy of a newer SacaCuenta. `invalid`: a copy with a value that is not accepted. `lost`: no answer to an
 * import, which may have been made. After any other, nothing changed. */
export type Refusal = 'notBackup' | 'version' | 'invalid' | 'tooLarge' | 'changed' | 'lost' | 'error';
export type Opened = { readonly backup: unknown; readonly preview: Preview };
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
  if (status === 409) return 'changed';
  if (error['code'] !== 'VALIDATION_FAILED') return 'error';
  const fields = isRecord(error['details']) && Array.isArray(error['details']['fields']) ? error['details']['fields'] : [];
  return fields.some((field) => isRecord(field) && (field['path'] === 'backup.format' || field['path'] === 'backup.version')) ? 'notBackup' : 'invalid';
}

async function send(fetchImpl: Fetch, url: string, body: unknown): Promise<{ readonly ok: true; readonly data: unknown } | { readonly ok: false; readonly refusal: Refusal }> {
  try {
    const request = await packed(JSON.stringify(body));
    if (request === null) return { ok: false, refusal: 'tooLarge' };
    const response = await fetchImpl(url, { method: 'POST', credentials: 'same-origin', cache: 'no-store', headers: { accept: 'application/json', 'content-type': 'application/json', ...request.headers }, body: request.body });
    if (response.status === 413) return { ok: false, refusal: 'tooLarge' }; // from this site or from a proxy, whose answer is not JSON
    const answer: unknown = await response.json();
    return response.ok ? { ok: true, data: isRecord(answer) ? answer['data'] : null } : { ok: false, refusal: refusalOf(response.status, answer) };
  } catch {
    return { ok: false, refusal: 'lost' };
  }
}

/** Reads a file and asks what it would bring. It changes nothing. */
export async function openBackup(fetchImpl: Fetch, text: string): Promise<OpenResult> {
  let backup: unknown;
  try {
    backup = JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch {
    return { kind: 'notBackup' };
  }
  const answer = await send(fetchImpl, PREVIEW_URL, { backup });
  if (!answer.ok) return { kind: answer.refusal === 'lost' ? 'error' : answer.refusal };
  return isPreview(answer.data) ? { kind: 'ok', opened: { backup, preview: answer.data } } : { kind: 'error' };
}

/** Brings the copy as it was previewed, confirming the exact number of products that it replaces. */
export async function bringBackup(fetchImpl: Fetch, { backup, preview }: Opened, choices: Choices): Promise<BringResult> {
  const answer = await send(fetchImpl, IMPORT_URL, { backup, plan: preview.plan, sameName: choices.addSameName ? 'ADD' : 'SKIP', different: choices.replace ? 'REPLACE' : 'KEEP', confirmReplace: effectOf(preview, choices).replace });
  return { kind: answer.ok ? 'ok' : answer.refusal };
}
