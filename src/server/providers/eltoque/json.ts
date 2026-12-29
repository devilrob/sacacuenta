/** Author: Roberto Martin — www.getconnection.us */
import { ProviderInvalidResponse } from '../../../domain/rates/errors';

/**
 * Reading of the raw answer text, before any of it is used. Two facts exist only here:
 * - the digits of a number as they were sent. `JSON.parse` alone turns `500.00000000000001` into 500, so numbers are kept as their text;
 * - whether the answer repeats the credential of the request. Such an answer is refused whole: a name, for example, would be stored and shown.
 */

/** A JSON number exactly as it was written. */
export class JsonNumber {
  constructor(readonly source: string) {}
}

/** `context.source` is standard and in the pinned Node; the TypeScript library does not declare it yet. */
type SourceReviver = (this: unknown, key: string, value: unknown, context: { readonly source?: string }) => unknown;

/** A shared run this long is a piece of the credential, not a coincidence. */
const PIECE = 16;

/**
 * Does a text carry the credential, a long piece of it, or its base64 or percent-encoded form? Letter case is ignored, and so are the leading zeros of a
 * key that is a number, because reading a number drops them. There is no minimum length: with a very short key an innocent answer may be refused, which is
 * the safe error. Other encodings, and a key split into shorter pieces, are not recognized.
 */
export function credentialDetector(token: string): (text: string) => boolean {
  const number = /^0+([1-9][0-9]*)$/.exec(token)?.[1];
  const forms = [token, Buffer.from(token, 'utf8').toString('base64').replace(/=+$/, ''), encodeURIComponent(token), ...(number === undefined ? [] : [number])].map((form) => form.toLowerCase());
  const pieces = new Set<string>();
  for (const form of forms) for (let at = 0; at + PIECE <= form.length; at += 1) pieces.add(form.slice(at, at + PIECE));
  return (text) => {
    const lower = text.toLowerCase();
    if (forms.some((form) => lower.includes(form))) return true;
    for (let at = 0; at + PIECE <= lower.length; at += 1) if (pieces.has(lower.slice(at, at + PIECE))) return true;
    return false;
  };
}

/** The parsed answer, with every number as a `JsonNumber`. Throws the constant `ProviderInvalidResponse`: nothing of the text reaches an error. */
export function readAnswerText(text: string, carriesCredential: (text: string) => boolean): unknown {
  // The raw text covers numbers; the decoded strings and keys cover escapes such as `\u0041`.
  let reflected = carriesCredential(text);
  const reviver: SourceReviver = (key, value, context) => {
    if (typeof value === 'number') return new JsonNumber(context.source ?? '');
    if (carriesCredential(key) || (typeof value === 'string' && carriesCredential(value))) reflected = true;
    return value;
  };
  let body: unknown;
  try {
    body = reflected ? null : (JSON.parse(text, reviver as (key: string, value: unknown) => unknown) as unknown);
  } catch {
    throw new ProviderInvalidResponse();
  }
  if (reflected) throw new ProviderInvalidResponse();
  return body;
}
