/** Author: Roberto Martin — www.getconnection.us */
'use client';

import { useRouter } from 'next/navigation';
import { useId, useReducer, useState, type FormEvent } from 'react';
import type { Dictionary } from '../../../i18n';
import { AcquisitionFields, NewExtrasFields, PricingFields, ProductFields, SubmitArea, type FieldsContext } from './FormFields';
import { LIST_PAGE, createInitialValues, createRequest, createSubmission, formReducer, initialState, productPage, type FormAction, type FormState } from './forms';

export type CreateProductViewProps = {
  state: FormState;
  dispatch: (action: FormAction) => void;
  prefix: string;
  currencies: readonly string[];
  dictionary: Dictionary;
  onSubmit: () => void;
};

/** The create form for one state (rendered by the client component; testable without a browser). */
export function CreateProductView({ state, dispatch, prefix, currencies, dictionary: d, onSubmit }: CreateProductViewProps) {
  const f = d.productForm;
  const decimalHintId = `${prefix}-decimal-hint`;
  const ctx: FieldsContext = { prefix, state, dispatch, dictionary: d, decimalHintId };
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    onSubmit();
  };
  return (
    <form className="product-form" aria-label={f.createTitle} noValidate onSubmit={submit}>
      <p id={decimalHintId} className="form-field__hint">
        {f.decimalHint}
      </p>
      <ProductFields ctx={ctx} />
      <AcquisitionFields ctx={ctx} currencies={currencies} />
      <PricingFields ctx={ctx} />
      <NewExtrasFields ctx={ctx} currencies={currencies} showHelp />
      <SubmitArea state={state} dictionary={d} label={f.submitCreate} pendingLabel={f.saving} />
    </form>
  );
}

/**
 * Create form (client). Submits `POST /api/products` through the existing API (project data-path ruling); the
 * API owns identity, CSRF and validation. Nothing is shown as saved until the API answers 2xx; then the page moves to
 * the new product (or the list when the answer carries no id). A validation answer marks the fields it names.
 */
export function CreateProduct({ currencies, dictionary }: { currencies: readonly string[]; dictionary: Dictionary }) {
  const router = useRouter();
  const [state, dispatch] = useReducer(formReducer, undefined, () => initialState(createInitialValues()));
  const [submission] = useState(() => createSubmission(fetch, dispatch, (result) => router.push(result.id === null ? LIST_PAGE : productPage(result.id))));
  const prefix = useId();
  return (
    <CreateProductView
      state={state}
      dispatch={dispatch}
      prefix={prefix}
      currencies={currencies}
      dictionary={dictionary}
      onSubmit={() => submission.submit(createRequest(state.values))}
    />
  );
}
