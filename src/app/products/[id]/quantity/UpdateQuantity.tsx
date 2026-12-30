/** Author: Roberto Martin — www.getconnection.us */
'use client';

import { useRouter } from 'next/navigation';
import { useId, useReducer, useState, type FormEvent } from 'react';
import type { Dictionary } from '../../../../i18n';
import { InputField, LoadState, SubmitArea, type FieldsContext } from '../../new/FormFields';
import { FIELD, createSubmission, fill, formReducer, productPage, quantityInitialState, quantityRequest, type FormAction, type FormState } from '../../new/forms';
import { useProduct } from '../../new/useProduct';

export type UpdateQuantityViewProps = { name: string; state: FormState; dispatch: (action: FormAction) => void; prefix: string; dictionary: Dictionary; onSubmit: () => void };

/** One question: how many there are now. */
export function UpdateQuantityView({ name, state, dispatch, prefix, dictionary: d, onSubmit }: UpdateQuantityViewProps) {
  const s = d.productStock;
  const ctx: FieldsContext = { prefix, state, dispatch, dictionary: d, decimalHintId: '' };
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    onSubmit();
  };
  return (
    <form className="product-form" aria-label={s.quantityLink} noValidate onSubmit={submit}>
      <p className="page-lead">{fill(s.quantityIntro, name)}</p>
      <div className="panel form-section">
        <InputField ctx={ctx} name={FIELD.quantityOnHand} label={s.quantityLabel} required kind="integer" />
      </div>
      <SubmitArea state={state} dictionary={d} label={s.quantitySave} pendingLabel={d.productForm.saving} />
    </form>
  );
}

function QuantityForm({ product, dictionary }: { product: { id: string; name: string; quantityOnHand: number }; dictionary: Dictionary }) {
  const router = useRouter();
  const [state, dispatch] = useReducer(formReducer, product.quantityOnHand, quantityInitialState);
  const [submission] = useState(() => createSubmission(fetch, dispatch, () => router.push(productPage(product.id))));
  return <UpdateQuantityView name={product.name} state={state} dispatch={dispatch} prefix={useId()} dictionary={dictionary} onSubmit={() => submission.submit(quantityRequest(product.id, state.values))} />;
}

/** "Actualizar cantidad": after selling or counting. It changes nothing else of the product. */
export function UpdateQuantity({ id, dictionary }: { id: string; dictionary: Dictionary }) {
  const { result, retry } = useProduct(id);
  if (result === null || result.kind !== 'ok') return <LoadState result={result} dictionary={dictionary} onRetry={retry} />;
  return <QuantityForm product={result.product} dictionary={dictionary} />;
}
