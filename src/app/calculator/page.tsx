/** Author: Roberto Martin — www.getconnection.us */
import type { Metadata } from 'next';
import { CUP } from '../../domain/calc';
import { getDictionary } from '../../i18n';
import { offeredCurrencies } from '../../server/rates/currencies';
import { loadPublicRates } from '../public-rates';
import { CalculatorScreen } from './CalculatorScreen';
import { DEFAULT_MARGIN_PERCENT, initialForm } from './logic';
import './calculator.css';

// Current rates are read per request (never prerendered at build time).
export const dynamic = 'force-dynamic';

const dictionary = getDictionary();

export const metadata: Metadata = { title: `${dictionary.calculator.title} · ${dictionary.app.name}` };

/**
 * The calculator and the converter: no account, server-rendered with the current rates (ARC-UX-2/3). When the rates cannot be read every foreign
 * currency is UNAVAILABLE, and the reader can still calculate in CUP or with a rate of their own.
 */
export default async function CalculatorPage() {
  const { retrievedAt, rates, serviceUnavailable } = await loadPublicRates();
  const currencies = offeredCurrencies();
  const currency = currencies.find((code) => code !== CUP) ?? CUP;
  return (
    <CalculatorScreen
      currencies={currencies}
      rates={rates}
      retrievedAt={retrievedAt}
      serviceUnavailable={serviceUnavailable}
      initialForm={{ ...initialForm(currency), marginPercent: DEFAULT_MARGIN_PERCENT }}
      dictionary={dictionary}
    />
  );
}
