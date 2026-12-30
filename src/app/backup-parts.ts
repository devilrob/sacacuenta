/** Author: Roberto Martin — www.getconnection.us */

/**
 * A copy of the products on its way back. The server takes a little under a megabyte at once, so a larger copy goes in parts, each one a copy with whole
 * products. Bringing a part is all or nothing; if one fails, the ones before it are in, and opening the same copy again finds them equal.
 */

const MAX_PART_BYTES = 900_000;

export type Choices = { readonly addSameName: boolean; readonly replace: boolean };
export type Totals = { readonly new: readonly string[]; readonly same: readonly string[]; readonly different: readonly string[]; readonly sameName: readonly string[]; readonly unconfirmedRates: number };
export type Preview = Totals & { readonly plan: string };

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const bytesOf = (value: unknown): number => new TextEncoder().encode(JSON.stringify(value)).length;

/** The parts of a file. What is not a copy goes whole, for the server to say what is wrong with it. */
export function partsOf(file: unknown, maxBytes: number = MAX_PART_BYTES): readonly unknown[] {
  if (!isRecord(file) || !Array.isArray(file['products']) || bytesOf(file) <= maxBytes) return [file];
  const frame = bytesOf({ ...file, products: [] });
  const groups: unknown[][] = [[]];
  let size = frame;
  for (const product of file['products'] as unknown[]) {
    const bytes = bytesOf(product) + 1; // and its comma
    if (size + bytes > maxBytes && (groups.at(-1) as unknown[]).length > 0) {
      groups.push([]);
      size = frame;
    }
    (groups.at(-1) as unknown[]).push(product);
    size += bytes;
  }
  return groups.map((products) => ({ ...file, products }));
}

export const totalsOf = (previews: readonly Preview[]): Totals => ({
  new: previews.flatMap((preview) => preview.new),
  same: previews.flatMap((preview) => preview.same),
  different: previews.flatMap((preview) => preview.different),
  sameName: previews.flatMap((preview) => preview.sameName),
  unconfirmedRates: previews.reduce((sum, { unconfirmedRates }) => sum + unconfirmedRates, 0),
});

/** How many products the choices add and replace. */
export const effectOf = (totals: Totals, { addSameName, replace }: Choices): { readonly add: number; readonly replace: number } => ({
  add: totals.new.length + (addSameName ? totals.sameName.length : 0),
  replace: replace ? totals.different.length : 0,
});
