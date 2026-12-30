/** Author: Roberto Martin — www.getconnection.us */

/**
 * A copy of the products on its way back. A request takes about a megabyte, so a larger copy is sent in parts, which the server only keeps until all of
 * them are there: it then checks and brings the whole copy, or nothing. Any copy that the site gives can come back, whatever it weighs.
 */

/** What a part weighs at most, with room in the request for the rest of it. */
const MAX_PART_BYTES = 900_000;
/** Above this, compressing saves the visitor's data. */
const WORTH_COMPRESSING = 100_000;

export type Choices = { readonly addSameName: boolean; readonly replace: boolean };
export type Preview = {
  readonly plan: string;
  readonly new: readonly string[];
  readonly same: readonly string[];
  readonly different: readonly string[];
  readonly sameName: readonly string[];
  readonly unconfirmedRates: number;
};

type Rest = { purchases: unknown[]; additionalCosts: unknown[] };
/** `rest`: the end of the last product of the part before, when that one does not fit in a part. */
export type Part = { readonly backup: Record<string, unknown> & { readonly products: readonly unknown[] }; readonly rest: Rest | null };

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const bytesOf = (value: unknown): number => new TextEncoder().encode(JSON.stringify(value) ?? '').length + 1; // and its comma

/** The parts of a file, or `null` when it goes in one request: it fits, or it is not a copy and the server has to say what is wrong with it. */
export function partsOf(file: unknown, maxBytes: number = MAX_PART_BYTES): readonly Part[] | null {
  if (!isRecord(file) || !Array.isArray(file['products']) || bytesOf(file) <= maxBytes) return null;
  const frame = bytesOf({ ...file, products: [] });
  const parts: { products: unknown[]; rest: Rest | null }[] = [{ products: [], rest: null }];
  let size = frame;
  const current = () => parts.at(-1) as (typeof parts)[number];
  /** Makes room for something of these bytes. Something larger than a part goes alone, for the server to refuse. */
  const room = (bytes: number, rest: Rest | null): boolean => {
    if (size + bytes <= maxBytes || size === frame) return (size += bytes), false;
    parts.push({ products: [], rest });
    size = frame + bytes;
    return true;
  };
  for (const product of file['products'] as unknown[]) {
    const bytes = bytesOf(product);
    if (frame + bytes <= maxBytes || !isRecord(product) || !Array.isArray(product['purchases']) || !Array.isArray(product['additionalCosts'])) {
      room(bytes, null);
      current().products.push(product);
      continue;
    }
    // A history longer than a part: the product with its beginning, and the rest in the parts that follow.
    const [first, ...purchases] = product['purchases'] as unknown[];
    let open: Rest = { purchases: [first], additionalCosts: [] }; // a product is not one without its first purchase
    room(bytesOf({ ...product, ...open }), null);
    current().products.push({ ...product, ...open }); // the same two lists, which now fill up
    for (const [key, entries] of [['purchases', purchases], ['additionalCosts', product['additionalCosts'] as unknown[]]] as const) {
      for (const entry of entries) {
        const next: Rest = { purchases: [], additionalCosts: [] };
        if (room(bytesOf(entry), next)) open = next;
        open[key].push(entry);
      }
    }
  }
  return parts.map(({ products, rest }) => ({ backup: { ...file, products }, rest }));
}

const hexOf = (bytes: ArrayBuffer): string => [...new Uint8Array(bytes)].map((byte) => byte.toString(16).padStart(2, '0')).join('');

/** What the server has to have before it takes the parts for the complete copy. The digest is the one of the digests of the parts. */
export async function manifestOf(parts: readonly Part[]): Promise<{ readonly parts: number; readonly products: number; readonly bytes: number; readonly sha256: string }> {
  const encoder = new TextEncoder();
  const digest = async (bytes: Uint8Array<ArrayBuffer>) => hexOf(await crypto.subtle.digest('SHA-256', bytes));
  const digests: string[] = [];
  let bytes = 0;
  for (const { backup, rest } of parts) {
    const text = encoder.encode(JSON.stringify([backup, rest]));
    bytes += text.length;
    digests.push(await digest(text));
  }
  return { parts: parts.length, products: parts.reduce((sum, { backup }) => sum + backup.products.length, 0), bytes, sha256: await digest(encoder.encode(digests.join(''))) };
}

/** What a request sends for this JSON. Every part fits also without compressing it, for the browsers that cannot. */
export async function packed(json: string): Promise<{ readonly body: BodyInit; readonly headers: Record<string, string> }> {
  const plain = new Blob([json]);
  if (plain.size <= WORTH_COMPRESSING || typeof CompressionStream === 'undefined') return { body: json, headers: {} };
  return { body: await new Response(plain.stream().pipeThrough(new CompressionStream('gzip'))).blob(), headers: { 'content-encoding': 'gzip' } };
}

/** How many products the choices add and replace. */
export const effectOf = ({ new: added, sameName, different }: Preview, { addSameName, replace }: Choices): { readonly add: number; readonly replace: number } => ({
  add: added.length + (addSameName ? sameName.length : 0),
  replace: replace ? different.length : 0,
});
