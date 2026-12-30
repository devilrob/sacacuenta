/** Author: Roberto Martin — www.getconnection.us */
'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useId, useReducer, useState, type FormEvent } from 'react';
import type { Dictionary } from '../../../../i18n';
import { havanaDay } from '../../../../i18n/havana-date';
import { formatDecimalText } from '../../../../i18n/number';
import { ProductSummary, RateChip } from '../../../../ui/products';
import { FocusedPanel } from '../../../FocusedPanel';
import { toDetailView, unitsText, type ApiProduct } from '../../model';
import { InputField, LoadState, RateOrigin, SelectField, SubmitArea, currencyOptions, valueOf, type FieldsContext } from '../../new/FormFields';
import {
  FIELD,
  askPurchasePreview,
  createSubmission,
  currentAcquisitionOf,
  fill,
  formReducer,
  productPage,
  purchasePreviewRequest,
  purchaseRequest,
  rateOriginClaim,
  restockInitialState,
  type CurrentAcquisition,
  type FormAction,
  type FormState,
  type PurchaseKey,
  type PurchasePreview,
} from '../../new/forms';
import type { SiteRates } from '../../new/purchase-rate';
import { useProduct } from '../../new/useProduct';

export type RestockFormViewProps = {
  name: string;
  state: FormState;
  dispatch: (action: FormAction) => void;
  prefix: string;
  currencies: readonly string[];
  siteRates: SiteRates;
  /** The day it is in Cuba. */
  today: string;
  /** The date or the rate, which are already there, opened to be changed. */
  open: { readonly date: boolean; readonly rate: boolean };
  onOpen: (what: 'date' | 'rate') => void;
  dictionary: Dictionary;
  onNext: () => void;
};

/** How many, how much and in which currency. The date and the rate are told, and become fields only when there is something to write in them. */
export function RestockFormView({ name, state, dispatch, prefix, currencies, siteRates, today, open, onOpen, dictionary: d, onNext }: RestockFormViewProps) {
  const s = d.productStock;
  const ctx: FieldsContext = { prefix, state, dispatch, dictionary: d, decimalHintId: `${prefix}-decimal-hint` };
  const setPurchase = (key: PurchaseKey) => (value: string) => dispatch({ type: 'set', key, value, rates: { site: siteRates, now: new Date() } });
  const perUnit = valueOf(ctx, FIELD.amountBasis) === 'PER_UNIT';
  const currency = valueOf(ctx, FIELD.purchaseCurrency);
  const date = valueOf(ctx, FIELD.purchasedAt);
  const rate = valueOf(ctx, FIELD.snapshot);
  const needsRate = currency !== '' && currency !== d.rates.unit;
  const writesRate = open.rate || !state.rateFrom || state.errors[FIELD.snapshot] !== undefined;
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    onNext();
  };
  return (
    <form className="product-form" aria-label={s.addLink} noValidate onSubmit={submit}>
      <p className="page-lead">{fill(s.addIntro, name)}</p>
      <div className="panel form-section">
        <InputField ctx={ctx} name={FIELD.quantityPurchased} label={s.boughtLabel} required kind="integer" />
        <div className="form-pair">
          <InputField ctx={ctx} name={FIELD.purchaseAmount} label={perUnit ? s.unitPriceLabel : s.lotPriceLabel} required kind="decimal" />
          <SelectField ctx={ctx} name={FIELD.purchaseCurrency} label={d.productForm.purchaseCurrencyLabel} placeholder={currency === ''} options={currencyOptions(currencies)} onChange={setPurchase(FIELD.purchaseCurrency)} />
        </div>
        <p id={ctx.decimalHintId} className="field__hint">
          {d.productForm.decimalHint}
        </p>
        <button type="button" className="button button--text restock-toggle" onClick={() => dispatch({ type: 'set', key: FIELD.amountBasis, value: perUnit ? 'PER_LOT' : 'PER_UNIT' })}>
          {perUnit ? s.useLotPrice : s.useUnitPrice}
        </button>
        {open.date || state.errors[FIELD.purchasedAt] !== undefined ? (
          <InputField ctx={ctx} name={FIELD.purchasedAt} label={d.productForm.purchasedAtLabel} required kind="date" onChange={setPurchase(FIELD.purchasedAt)} />
        ) : (
          <p className="restock-line">
            {date === today ? s.dateToday : fill(s.dateOther, date.split('-').reverse().join('/'))}{' '}
            <button type="button" className="button button--text" onClick={() => onOpen('date')}>
              {s.changeDate}
            </button>
          </p>
        )}
        {!needsRate ? null : writesRate ? (
          <InputField ctx={ctx} name={FIELD.snapshot} label={fill(s.rateLabel, currency)} required={false} kind="decimal" hint={s.rateHelp} />
        ) : (
          <p className="restock-line">
            {fill(s.rate, formatDecimalText(rate))}{' '}
            <button type="button" className="button button--text" onClick={() => onOpen('rate')}>
              {s.changeRate}
            </button>
          </p>
        )}
        {needsRate ? <RateOrigin ctx={ctx} /> : null}
      </div>
      <SubmitArea state={state} dictionary={d} label={s.next} pendingLabel={s.calculating} errorMessage={s.calculateError} />
    </form>
  );
}

export type RestockReviewProps = {
  preview: PurchasePreview;
  /** The price of now, to compare. */
  priceNow: string | null;
  state: FormState;
  dictionary: Dictionary;
  onSave: () => void;
  onChange: () => void;
};

/** The product as the purchase leaves it, before saving anything. Every figure is of the server. */
export function RestockReview({ preview: { product, before }, priceNow, state, dictionary: d, onSave, onChange }: RestockReviewProps) {
  const s = d.productStock;
  const view = toDetailView(product, d);
  const { current, historical } = view;
  const bought = product.valuation?.historical;
  const price = current?.price ?? null;
  const comparison = price === null || priceNow === null ? null : price === priceNow ? s.priceSame : fill(s.priceNow, priceNow);
  const margin = current?.margin ?? null;
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    onSave();
  };
  return (
    <FocusedPanel title={s.reviewTitle} className="restock-review">
      <ProductSummary
        facts={[
          { label: s.willHave, text: unitsText(product.quantityOnHand, d), notes: [fill(s.haveNow, `${before.quantityOnHand}`)] },
          { label: d.products.sellAt, text: price, value: current?.priceValue, notes: [comparison, margin === null ? null : fill(s.profitKept, margin)].filter((note) => note !== null) },
        ]}
        noValue={d.products.noValue}
      />
      <RateChip {...view.chip} />
      {current?.message ? <p className="products-note">{current.message}</p> : null}
      {bought === undefined || historical === null ? null : (
        <p>
          {(bought.amountBasis === 'PER_LOT' ? s.purchaseLot : s.purchase)
            .replace('{0}', unitsText(bought.quantityPurchased, d))
            .replace('{1}', `${formatDecimalText(bought.purchaseAmount)} ${bought.purchaseCurrency}`)
            .replace('{2}', historical.purchasedAt)}
        </p>
      )}
      {bought !== undefined && bought.purchaseCurrency !== d.rates.unit && bought.rateSnapshot === null ? <p className="products-note">{s.noRate}</p> : null}
      {view.additionalCosts.length === 0 ? null : <p>{fill(s.extras, view.additionalCosts.map(({ label, amount }) => `${label}, ${amount}`).join('; '))}</p>}
      <form aria-label={s.reviewTitle} onSubmit={submit}>
        <SubmitArea
          state={state}
          dictionary={d}
          label={s.save}
          pendingLabel={d.productForm.saving}
          conflictMessage={s.conflict}
          problemLink={
            <Link className="products__back" href={productPage(product.id)} prefetch={false}>
              {d.productForm.backToProduct}
            </Link>
          }
        />
      </form>
      <button type="button" className="button restock-change" disabled={state.status !== 'idle'} onClick={onChange}>
        {s.change}
      </button>
    </FocusedPanel>
  );
}

type Target = { readonly product: ApiProduct; readonly current: CurrentAcquisition };

function RestockFlow({ target: { product, current }, currencies, siteRates, dictionary: d }: { target: Target; currencies: readonly string[]; siteRates: SiteRates; dictionary: Dictionary }) {
  const router = useRouter();
  const prefix = useId();
  const [today, setToday] = useState(() => havanaDay(new Date()));
  const [state, dispatch] = useReducer(formReducer, null, () => restockInitialState(current, currencies, today, siteRates, new Date()));
  const [open, setOpen] = useState({ date: false, rate: false });
  const [preview, setPreview] = useState<PurchasePreview | null>(null);
  const [submission] = useState(() => createSubmission(fetch, dispatch, () => router.push(productPage(product.id))));

  const next = async () => {
    if (state.status !== 'idle') return;
    const day = havanaDay(new Date());
    if (day !== today) {
      // Midnight passed with the form open: "hoy" is another day now, and the rate may be of another day too, so the reader sees it before going on.
      setToday(day);
      if (state.values.fields[FIELD.purchasedAt] === today) {
        dispatch({ type: 'set', key: FIELD.purchasedAt, value: day, rates: { site: siteRates, now: new Date() } });
        return;
      }
    }
    dispatch({ type: 'pending' });
    const answer = await askPurchasePreview(fetch, purchasePreviewRequest(product.id, state.values, rateOriginClaim(state)));
    if (answer.kind === 'preview') {
      dispatch({ type: 'ready' });
      setPreview(answer.preview);
    } else dispatch({ type: 'result', result: answer });
  };

  // A value that only the saving refuses is shown where it is written.
  if (preview !== null && state.problem !== 'invalid' && state.problem !== 'invalidOther') {
    return (
      <RestockReview
        preview={preview}
        priceNow={toDetailView(product, d).current?.price ?? null}
        state={state}
        dictionary={d}
        onSave={() => submission.submit(purchaseRequest(product.id, state.values, rateOriginClaim(state), preview.before))}
        onChange={() => {
          dispatch({ type: 'ready' });
          setPreview(null);
        }}
      />
    );
  }
  return (
    <RestockFormView
      name={product.name}
      state={state}
      dispatch={dispatch}
      prefix={prefix}
      currencies={currencies}
      siteRates={siteRates}
      today={today}
      open={open}
      onOpen={(what) => setOpen({ ...open, [what]: true })}
      dictionary={d}
      onNext={() => void next()}
    />
  );
}

/** "Añadir mercancía": another purchase of a product that is already here. It is saved only after its result has been seen. */
export function Restock({ id, currencies, siteRates, dictionary }: { id: string; currencies: readonly string[]; siteRates: SiteRates; dictionary: Dictionary }) {
  const { result, retry } = useProduct(id);
  if (result === null || result.kind !== 'ok') return <LoadState result={result} dictionary={dictionary} onRetry={retry} />;
  const current = currentAcquisitionOf(result.product);
  if (current === null) return <LoadState result={{ kind: 'error' }} dictionary={dictionary} onRetry={retry} />;
  return <RestockFlow target={{ product: result.product, current }} currencies={currencies} siteRates={siteRates} dictionary={dictionary} />;
}
