/** Author: Roberto Martin — www.getconnection.us */
import { handleRatesRequest } from '../server/rates/http';
import { havanaDay } from '../i18n/havana-date';
import { isUsable, type RateView } from '../ui/rates/model';

/** `day`: the one in Cuba on which the rates were read. */
export type PublicRates = { readonly day: string; readonly rates: readonly RateView[]; readonly anyMock: boolean; readonly serviceUnavailable: boolean };

/**
 * The rates for a page rendered on the server: the same answer as `GET /api/rates` (ARC-RATE-10), without a second path to the data. It touches no
 * cookie or identity, so a visit never creates a user (ARC-ID-7). A failure, already logged by the rates layer, is a state of the page and not an error page.
 */
export async function loadPublicRates(): Promise<PublicRates> {
  const day = havanaDay(new Date());
  try {
    const response = await handleRatesRequest();
    if (response.ok) {
      const { data, meta } = (await response.json()) as { data: { rates: RateView[] }; meta: { anyMock: boolean } };
      return { day, rates: data.rates, anyMock: meta.anyMock, serviceUnavailable: false };
    }
  } catch {
    // Told below as unavailable.
  }
  return { day, rates: [], anyMock: false, serviceUnavailable: true };
}

/** The usable rates of the site by currency and their day, for the form of a purchase. An expired or missing one is not here. */
export async function loadUsableRates(): Promise<{ readonly day: string; readonly cupPerUnit: Readonly<Record<string, string>> }> {
  const { day, rates } = await loadPublicRates();
  return { day, cupPerUnit: Object.fromEntries(rates.flatMap((rate) => (isUsable(rate) && rate.cupPerUnit !== null ? [[rate.code, rate.cupPerUnit]] : []))) };
}
