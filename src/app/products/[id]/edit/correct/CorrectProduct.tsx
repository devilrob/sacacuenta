/** Author: Roberto Martin — www.getconnection.us */
'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useId, useReducer, useState, type FormEvent } from 'react';
import type { Dictionary } from '../../../../../i18n';
import { FormNote } from '../../../../../ui/products/forms';
import { AcquisitionFields, LoadState, ReasonField, SubmitArea, type FieldsContext } from '../../../new/FormFields';
import {
  correctionInitialState,
  correctionRequest,
  createSubmission,
  currentAcquisitionOf,
  fill,
  formReducer,
  lacksRate,
  productPage,
  rateOriginClaim,
  type CurrentAcquisition,
  type FormAction,
  type FormState,
} from '../../../new/forms';
import { NO_SITE_RATES, type SiteRates } from '../../../new/purchase-rate';
import { useProduct } from '../../../new/useProduct';

export type CorrectionTarget = { readonly id: string; readonly name: string; readonly current: CurrentAcquisition };

export type CorrectProductViewProps = {
  target: CorrectionTarget;
  state: FormState;
  dispatch: (action: FormAction) => void;
  prefix: string;
  currencies: readonly string[];
  siteRates?: SiteRates;
  dictionary: Dictionary;
  onSubmit: () => void;
};

/**
 * The "Corregir costo original" form for one state: visibly its own flow (own route, heading, explanation and
 * button), starting from the current recorded basis, with a required reason. It explains that the previous basis is
 * kept in the history (ARC-COST-3/8); nothing here rewrites history — the API appends a new version.
 */
export function CorrectProductView({ target, state, dispatch, prefix, currencies, siteRates = NO_SITE_RATES, dictionary: d, onSubmit }: CorrectProductViewProps) {
  const f = d.productForm;
  const decimalHintId = `${prefix}-decimal-hint`;
  const ctx: FieldsContext = { prefix, state, dispatch, dictionary: d, decimalHintId };
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    onSubmit();
  };
  const backLink = (
    <Link className="products__back" href={productPage(target.id)} prefetch={false}>
      {f.backToProduct}
    </Link>
  );
  return (
    <form className="product-form product-form--correction" aria-label={f.correctTitle} noValidate onSubmit={submit}>
      <p className="page-lead">{fill(target.current.purchase === 1 ? f.correctIntro : f.correctIntroLast, target.name)}</p>
      <FormNote lines={[f.historyNotice, fill(f.currentVersion, `${target.current.revision}`), d.productStock.correctionNote]} />
      <p id={decimalHintId} className="field__hint">
        {f.decimalHint}
      </p>
      <AcquisitionFields ctx={ctx} currencies={currencies} siteRates={siteRates} />
      <ReasonField ctx={ctx} />
      <SubmitArea state={state} dictionary={d} label={f.submitCorrect} pendingLabel={f.saving} problemLink={backLink} />
      <Link className="products__back" href={productPage(target.id)} prefetch={false}>
        {f.cancel}
      </Link>
    </form>
  );
}

function CorrectForm({ target, currencies, siteRates, dictionary }: { target: CorrectionTarget; currencies: readonly string[]; siteRates: SiteRates; dictionary: Dictionary }) {
  const router = useRouter();
  const [state, dispatch] = useReducer(formReducer, target.current, correctionInitialState);
  const [submission] = useState(() => createSubmission(fetch, dispatch, () => router.push(productPage(target.id))));
  const prefix = useId();
  const submit = () => {
    if (lacksRate(state)) dispatch({ type: 'rateMissing' });
    else submission.submit(correctionRequest(target.id, state.values, rateOriginClaim(state)));
  };
  return (
    <CorrectProductView
      target={target}
      state={state}
      dispatch={dispatch}
      prefix={prefix}
      currencies={currencies}
      siteRates={siteRates}
      dictionary={dictionary}
      onSubmit={submit}
    />
  );
}

/**
 * Correction flow (client). Loads the product through the existing `GET /api/products/{id}`, then submits
 * `POST /api/products/{id}/corrections` ({acquisition, reason}); it never uses the normal edit's PATCH. A
 * `VERSION_CONFLICT` (another correction saved first) is reported as such and nothing is shown as saved.
 */
export function CorrectProduct({ id, currencies, siteRates = NO_SITE_RATES, dictionary }: { id: string; currencies: readonly string[]; siteRates?: SiteRates; dictionary: Dictionary }) {
  const { result, retry } = useProduct(id);
  if (result === null || result.kind !== 'ok') return <LoadState result={result} dictionary={dictionary} onRetry={retry} />;
  const current = currentAcquisitionOf(result.product);
  if (current === null) return <LoadState result={{ kind: 'error' }} dictionary={dictionary} onRetry={retry} />;
  return <CorrectForm target={{ id: result.product.id, name: result.product.name, current }} currencies={currencies} siteRates={siteRates} dictionary={dictionary} />;
}
