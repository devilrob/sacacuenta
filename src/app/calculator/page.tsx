/** Author: Roberto Martin — www.getconnection.us */
import type { Metadata } from 'next';
import { CUP } from '../../domain/calc';
import { CURRENCIES } from '../../domain/rates/currencies';
import { getDictionary } from '../../i18n';
import { handleRatesRequest } from '../../server/rates/http';
import { Calculator } from './Calculator';
import { initialForm, type CalculatorRate } from './logic';
import './calculator.css';

// Current rates are read per request (never prerendered at build time).
export const dynamic = 'force-dynamic';

const dictionary = getDictionary();

export const metadata: Metadata = { title: `${dictionary.calculator.title} · ${dictionary.app.name}` };

type RatesBody = { data: { rates: CalculatorRate[] } };

/**
 * The public rates representation (ARC-RATE-10) through the accepted rates layer, the one `GET /api/rates` serves. It
 * touches no cookie or identity, so visiting `/calculator` never creates a user (ARC-ID-7). A failed read gives no
 * rates at all: every foreign currency is then UNAVAILABLE in the calculator and CUP-only calculations still work.
 */
async function loadRates(): Promise<{ rates: readonly CalculatorRate[]; serviceUnavailable: boolean }> {
  try {
    const response = await handleRatesRequest();
    if (!response.ok) return { rates: [], serviceUnavailable: true };
    const body = (await response.json()) as RatesBody;
    return { rates: body.data.rates, serviceUnavailable: false };
  } catch {
    return { rates: [], serviceUnavailable: true };
  }
}

/** `/calculator`: no-login quick calculator, server-rendered with the current rates (ARC-UX-2/3). */
export default async function CalculatorPage() {
  const { rates, serviceUnavailable } = await loadRates();
  const currencies = CURRENCIES.map((currency) => currency.code);
  const defaultCurrency = currencies.find((code) => code !== CUP) ?? CUP;
  return (
    <>
      {serviceUnavailable ? (
        <p className="calc-alert" role="status">
          {dictionary.rates.serviceUnavailable}
        </p>
      ) : null}
      <Calculator currencies={currencies} rates={rates} initialForm={initialForm(defaultCurrency)} dictionary={dictionary} />
    </>
  );
}
