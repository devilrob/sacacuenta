/** Author: Roberto Martin — www.getconnection.us */
'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useId, useReducer, useState, type FormEvent } from 'react';
import type { Dictionary } from '../../../../i18n';
import { FormNote } from '../../../../ui/products/forms';
import { LoadState, NewExtrasFields, PricingFields, ProductFields, SavedExtrasFields, SubmitArea, type FieldsContext } from '../../new/FormFields';
import {
  correctPage,
  createSubmission,
  editableOf,
  editInitialValues,
  formReducer,
  initialState,
  patchRequest,
  productPage,
  type EditableProduct,
  type FormAction,
  type FormState,
} from '../../new/forms';
import { useProduct } from '../../new/useProduct';

export type EditProductViewProps = {
  product: EditableProduct;
  state: FormState;
  dispatch: (action: FormAction) => void;
  prefix: string;
  currencies: readonly string[];
  dictionary: Dictionary;
  onSubmit: () => void;
};

/**
 * The normal edit form for one state. It shows ONLY non-basis fields (name, notes, quantity, margin, rounding and the
 * additional costs); the acquisition basis is not part of it — a note sends the user to the separate correction flow
 * (ARC-COST-3).
 */
export function EditProductView({ product, state, dispatch, prefix, currencies, dictionary: d, onSubmit }: EditProductViewProps) {
  const f = d.productForm;
  const decimalHintId = `${prefix}-decimal-hint`;
  const ctx: FieldsContext = { prefix, state, dispatch, dictionary: d, decimalHintId };
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    onSubmit();
  };
  const correctLink = (
    <Link className="products__back" href={correctPage(product.id)} prefetch={false}>
      {f.correctLink}
    </Link>
  );
  return (
    <form className="product-form" aria-label={f.editTitle} noValidate onSubmit={submit}>
      <FormNote lines={[f.editBasisNote]}>{correctLink}</FormNote>
      <p id={decimalHintId} className="field__hint">
        {f.decimalHint}
      </p>
      <ProductFields ctx={ctx} />
      <PricingFields ctx={ctx} />
      <SavedExtrasFields ctx={ctx} saved={product.savedExtras} />
      <NewExtrasFields ctx={ctx} currencies={currencies} showHelp={product.savedExtras.length === 0} />
      <SubmitArea state={state} dictionary={d} label={f.submitEdit} pendingLabel={f.saving} problemLink={correctLink} />
      <Link className="products__back" href={productPage(product.id)} prefetch={false}>
        {f.cancel}
      </Link>
    </form>
  );
}

function EditForm({ product, currencies, dictionary }: { product: EditableProduct; currencies: readonly string[]; dictionary: Dictionary }) {
  const router = useRouter();
  const [state, dispatch] = useReducer(formReducer, product, (loaded) => initialState(editInitialValues(loaded)));
  const [submission] = useState(() => createSubmission(fetch, dispatch, () => router.push(productPage(product.id))));
  const prefix = useId();
  return (
    <EditProductView
      product={product}
      state={state}
      dispatch={dispatch}
      prefix={prefix}
      currencies={currencies}
      dictionary={dictionary}
      onSubmit={() => submission.submit(patchRequest(product.id, state.values))}
    />
  );
}

/**
 * Edit form (client). Loads the product through the existing `GET /api/products/{id}`, then submits
 * `PATCH /api/products/{id}` with non-basis fields only; the page returns to the product only after the API's 2xx.
 */
export function EditProduct({ id, currencies, dictionary }: { id: string; currencies: readonly string[]; dictionary: Dictionary }) {
  const { result, retry } = useProduct(id);
  if (result === null || result.kind !== 'ok') return <LoadState result={result} dictionary={dictionary} onRetry={retry} />;
  const product = editableOf(result.product);
  if (product === null) return <LoadState result={{ kind: 'error' }} dictionary={dictionary} onRetry={retry} />;
  return <EditForm product={product} currencies={currencies} dictionary={dictionary} />;
}
