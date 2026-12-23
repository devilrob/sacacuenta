/** Author: Roberto Martin — www.getconnection.us */
import { CURRENCIES } from '../domain/rates/currencies';
import { getDictionary } from '../i18n';
import { loadAdSlot } from '../server/ads/service';
import { handleRatesRequest } from '../server/rates/http';
import { AdSlot } from '../ui/ads';
import { AdImpression } from './AdImpression';
import { RatesLanding, type RateView } from '../ui/rates';

// Current rates are read per request (never prerendered at build time).
export const dynamic = 'force-dynamic';

/** The home page's only ad slot (project decision), directly below the rate summary; never in a result block. */
const HOME_AD_SLOT = 'home_rate_summary_bottom';

type RatesBody = { data: { rates: RateView[] }; meta: { anyMock: boolean } };

type LoadedRates = { rates: readonly RateView[]; anyMock: boolean; serviceUnavailable: boolean };

/** Every quotable registry code as UNAVAILABLE (ARC-RATE-9 null fields), used when the rates cannot be read at all. */
function allUnavailable(): LoadedRates {
  const rates = CURRENCIES.filter((currency) => currency.quotable).map(
    (currency): RateView => ({ code: currency.code, cupPerUnit: null, status: 'UNAVAILABLE', ageSeconds: null, source: null, isMock: false, isFallback: false }),
  );
  return { rates, anyMock: false, serviceUnavailable: true };
}

/**
 * Reads the public rates representation (ARC-RATE-10) through the accepted rates layer, the same one `GET /api/rates`
 * serves. It touches no cookie or identity, so visiting `/` never creates a user (ARC-ID-7). A store failure (503/500,
 * already sanitized and logged by the rates layer) becomes an explicit unavailable state, never an error page.
 */
async function loadRates(): Promise<LoadedRates> {
  try {
    const response = await handleRatesRequest();
    if (!response.ok) return allUnavailable();
    const body = (await response.json()) as RatesBody;
    return { rates: body.data.rates, anyMock: body.meta.anyMock, serviceUnavailable: false };
  } catch {
    return allUnavailable();
  }
}

/**
 * Landing screen: current rates and their trust state, server-rendered, no account needed (ARC-UX-2/3).
 * one ad slot follows the rate summary. While ads are off the slot renders nothing and no ad query runs (ARC-ADS-2);
 * the rates are read before and independently of the slot, which never influences them (ARC-ADS-6). The selected
 * creative's post-render impression trigger is the slot's only child, so it exists only when the slot renders.
 */
export default async function Home() {
  const { rates, anyMock, serviceUnavailable } = await loadRates();
  const dictionary = getDictionary();
  const ad = loadAdSlot(HOME_AD_SLOT);
  return (
    <>
      <RatesLanding rates={rates} anyMock={anyMock} serviceUnavailable={serviceUnavailable} dictionary={dictionary} />
      <AdSlot slot={HOME_AD_SLOT} enabled={ad.enabled} label={dictionary.ads.label} creative={ad.creative}>
        {ad.creative === null ? null : <AdImpression token={ad.creative.impressionToken} />}
      </AdSlot>
    </>
  );
}
