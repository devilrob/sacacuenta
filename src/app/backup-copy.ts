/** Author: Roberto Martin — www.getconnection.us */

/**
 * A copy of the products on its way back. It always goes whole, in one request, so that the server checks all of it before changing anything and brings
 * all of it or nothing. A large one goes compressed: a proxy in front of the site takes about a megabyte.
 */

const MAX_REQUEST_BYTES = 1_000_000;
/** The server refuses more than this; a larger file is not even read. */
export const MAX_COPY_BYTES = 3_000_000;

export type Choices = { readonly addSameName: boolean; readonly replace: boolean };
export type Preview = {
  readonly plan: string;
  readonly new: readonly string[];
  readonly same: readonly string[];
  readonly different: readonly string[];
  readonly sameName: readonly string[];
  readonly unconfirmedRates: number;
};

/** What a request sends for this JSON; `null` when it is too large even compressed, or this browser cannot compress. */
export async function packed(json: string): Promise<{ readonly body: BodyInit; readonly headers: Record<string, string> } | null> {
  const plain = new Blob([json]);
  if (plain.size <= MAX_REQUEST_BYTES) return { body: json, headers: {} };
  if (typeof CompressionStream === 'undefined') return null;
  const body = await new Response(plain.stream().pipeThrough(new CompressionStream('gzip'))).blob();
  return body.size <= MAX_REQUEST_BYTES ? { body, headers: { 'content-encoding': 'gzip' } } : null;
}

/** How many products the choices add and replace. */
export const effectOf = ({ new: added, sameName, different }: Preview, { addSameName, replace }: Choices): { readonly add: number; readonly replace: number } => ({
  add: added.length + (addSameName ? sameName.length : 0),
  replace: replace ? different.length : 0,
});
