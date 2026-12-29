/** Author: Roberto Martin — www.getconnection.us */
import { handleRatesRequest } from '../server/rates/http';
import type { RateView } from '../ui/rates/model';

export type PublicRates = { readonly rates: readonly RateView[]; readonly anyMock: boolean; readonly serviceUnavailable: boolean };

/**
 * The rates for a page rendered on the server: the same answer as `GET /api/rates` (ARC-RATE-10), without a second path to the data. It touches no
 * cookie or identity, so a visit never creates a user (ARC-ID-7). A failure, already logged by the rates layer, is a state of the page and not an error page.
 */
export async function loadPublicRates(): Promise<PublicRates> {
  try {
    const response = await handleRatesRequest();
    if (response.ok) {
      const { data, meta } = (await response.json()) as { data: { rates: RateView[] }; meta: { anyMock: boolean } };
      return { rates: data.rates, anyMock: meta.anyMock, serviceUnavailable: false };
    }
  } catch {
    // Told below as unavailable.
  }
  return { rates: [], anyMock: false, serviceUnavailable: true };
}
