/** Author: Roberto Martin — www.getconnection.us */
'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useReducer, useState, type FormEvent } from 'react';
import type { Dictionary } from '../../../../../i18n';
import { LoadState, SubmitArea } from '../../../new/FormFields';
import { LIST_PAGE, createSubmission, deleteRequest, fill, formReducer, initialState, productPage, type FormState } from '../../../new/forms';
import { useProduct } from '../../../new/useProduct';

const NO_VALUES = { fields: {}, extras: [], removeIds: [] } as const;

export type DeleteProductViewProps = {
  target: { readonly id: string; readonly name: string };
  state: FormState;
  dictionary: Dictionary;
  onConfirm: () => void;
};

/**
 * The delete confirmation for one state. Arriving here deletes nothing: the product is deleted only when the user
 * presses the explicit confirmation button; "Cancelar" goes back to the product without any request.
 */
export function DeleteProductView({ target, state, dictionary: d, onConfirm }: DeleteProductViewProps) {
  const f = d.productForm;
  const confirm = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    onConfirm();
  };
  return (
    <form className="product-form product-form--delete" aria-label={f.deleteTitle} noValidate onSubmit={confirm}>
      <p className="form-question">{fill(f.deleteQuestion, target.name)}</p>
      <p className="page-lead">{f.deleteExplanation}</p>
      <SubmitArea state={state} dictionary={d} label={f.deleteConfirm} pendingLabel={f.deleting} danger errorMessage={f.deleteError} />
      <Link className="products__back" href={productPage(target.id)} prefetch={false}>
        {f.cancel}
      </Link>
    </form>
  );
}

function DeleteConfirm({ target, dictionary }: { target: { id: string; name: string }; dictionary: Dictionary }) {
  const router = useRouter();
  const [state, dispatch] = useReducer(formReducer, NO_VALUES, initialState);
  const [submission] = useState(() => createSubmission(fetch, dispatch, () => router.push(LIST_PAGE)));
  return <DeleteProductView target={target} state={state} dictionary={dictionary} onConfirm={() => submission.submit(deleteRequest(target.id))} />;
}

/**
 * Delete flow (client). Loads the product (existing `GET /api/products/{id}`) to name it, asks for explicit
 * confirmation, then sends `DELETE /api/products/{id}` (the API's soft delete) and returns to the list only after the
 * API's 2xx.
 */
export function DeleteProduct({ id, dictionary }: { id: string; dictionary: Dictionary }) {
  const { result, retry } = useProduct(id);
  if (result === null || result.kind !== 'ok') return <LoadState result={result} dictionary={dictionary} onRetry={retry} />;
  return <DeleteConfirm target={{ id: result.product.id, name: result.product.name }} dictionary={dictionary} />;
}
