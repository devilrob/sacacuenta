/** Author: Roberto Martin — www.getconnection.us */
import type { Metadata } from 'next';
import { CUP } from '../../domain/calc';
import { getDictionary, type Dictionary } from '../../i18n';
import { loadAdSlot } from '../../server/ads/service';
import { currencyLabels, offeredCurrencies } from '../../server/rates/currencies';
import { AdSlot } from '../../ui/ads';
import { RatesLanding, type NamedRate, type RateView } from '../../ui/rates';
import { AdImpression } from '../AdImpression';
import { loadPublicRates } from '../public-rates';

const dictionary = getDictionary();

export const metadata: Metadata = { title: `${dictionary.rates.title} · ${dictionary.app.name}` };

// Current rates are read per request (never prerendered at build time).
export const dynamic = 'force-dynamic';

/** The only ad slot (project decision), directly below the rate summary; never in a result block. The key is older than this page. */
const HOME_AD_SLOT = 'home_rate_summary_bottom';

const unavailable = (code: string): RateView => ({ code, cupPerUnit: null, status: 'UNAVAILABLE', ageSeconds: null, source: null, isMock: false, isFallback: false });

function withNames(rates: readonly RateView[], { currencyName, currencyKind }: Dictionary): NamedRate[] {
  const labels = currencyLabels();
  const names: Readonly<Record<string, string>> = currencyName;
  return rates.map((rate) => {
    const label = labels.get(rate.code);
    return { ...rate, name: names[rate.code] ?? label?.name ?? null, kind: label?.kind ? currencyKind[label.kind] : null };
  });
}

/**
 * `/rates`: current rates and their trust state, server-rendered, no account needed (ARC-UX-2/3).
 * While ads are off the slot renders nothing and no ad query runs (ARC-ADS-2);
 * the rates are read before and independently of the slot, which never influences them (ARC-ADS-6). The selected
 * creative's post-render impression trigger is the slot's only child, so it exists only when the slot renders.
 */
export default async function RatesPage() {
  const { rates, anyMock, serviceUnavailable } = await loadPublicRates();
  const shown = serviceUnavailable ? offeredCurrencies().filter((code) => code !== CUP).map(unavailable) : rates;
  const ad = loadAdSlot(HOME_AD_SLOT);
  return (
    <>
      <RatesLanding rates={withNames(shown, dictionary)} anyMock={anyMock} serviceUnavailable={serviceUnavailable} dictionary={dictionary} />
      <AdSlot slot={HOME_AD_SLOT} enabled={ad.enabled} label={dictionary.ads.label} creative={ad.creative}>
        {ad.creative === null ? null : <AdImpression token={ad.creative.impressionToken} />}
      </AdSlot>
    </>
  );
}
