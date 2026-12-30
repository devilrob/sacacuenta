/** Author: Roberto Martin — www.getconnection.us */
'use client';

import { useRouter } from 'next/navigation';
import { useEffect, useId, useReducer, useState, type FormEvent } from 'react';
import type { Dictionary } from '../../../i18n';
import { FormNote } from '../../../ui/products/forms';
import { carriedInitialState } from './carried';
import { NO_SITE_RATES, type SiteRates } from './purchase-rate';
import { forgetCarried, readCarried } from './handoff';
import { AcquisitionFields, NewExtrasFields, PricingFields, ProductFields, SubmitArea, type FieldsContext } from './FormFields';
import { LIST_PAGE, createInitialValues, createRequest, createSubmission, formReducer, initialState, lacksRate, productPage, rateOriginClaim, type FormAction, type FormState } from './forms';

export type CreateProductViewProps = {
  state: FormState;
  dispatch: (action: FormAction) => void;
  prefix: string;
  currencies: readonly string[];
  siteRates?: SiteRates;
  dictionary: Dictionary;
  /** The form starts with a calculation. */
  carried?: boolean;
  onSubmit: () => void;
};

/** The create form for one state (rendered by the client component; testable without a browser). */
export function CreateProductView({ state, dispatch, prefix, currencies, siteRates = NO_SITE_RATES, dictionary: d, carried = false, onSubmit }: CreateProductViewProps) {
  const f = d.productForm;
  const decimalHintId = `${prefix}-decimal-hint`;
  const ctx: FieldsContext = { prefix, state, dispatch, dictionary: d, decimalHintId };
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    onSubmit();
  };
  return (
    <form className="product-form" aria-label={f.createTitle} noValidate onSubmit={submit}>
      {carried ? <FormNote lines={[f.carriedNote]} /> : null}
      <p id={decimalHintId} className="field__hint">
        {f.decimalHint}
      </p>
      <ProductFields ctx={ctx} />
      <AcquisitionFields ctx={ctx} currencies={currencies} siteRates={siteRates} />
      <PricingFields ctx={ctx} />
      <NewExtrasFields ctx={ctx} currencies={currencies} showHelp />
      <SubmitArea state={state} dictionary={d} label={f.submitCreate} pendingLabel={f.saving} />
    </form>
  );
}

/**
 * Create form (client). Submits `POST /api/products` through the existing API (project data-path ruling); the
 * API owns identity, CSRF and validation. Nothing is shown as saved until the API answers 2xx; then the page moves to
 * the new product (or the list when the answer carries no id). It may start with a calculation from the calculator. A validation answer marks the fields it names.
 */
export function CreateProduct({ currencies, siteRates = NO_SITE_RATES, dictionary }: { currencies: readonly string[]; siteRates?: SiteRates; dictionary: Dictionary }) {
  const router = useRouter();
  const [carried] = useState(readCarried);
  const [state, dispatch] = useReducer(formReducer, undefined, () => (carried === null ? initialState(createInitialValues()) : carriedInitialState(carried, new Date(), siteRates)));
  // It is used once: "Añadir producto" later starts an empty form.
  useEffect(forgetCarried, []);
  const [submission] = useState(() => createSubmission(fetch, dispatch, (result) => router.push(result.id === null ? LIST_PAGE : productPage(result.id))));
  const prefix = useId();
  const submit = () => {
    if (lacksRate(state)) dispatch({ type: 'rateMissing' });
    else submission.submit(createRequest(state.values, rateOriginClaim(state)));
  };
  return (
    <CreateProductView
      state={state}
      dispatch={dispatch}
      prefix={prefix}
      currencies={currencies}
      siteRates={siteRates}
      dictionary={dictionary}
      carried={carried !== null}
      onSubmit={submit}
    />
  );
}
