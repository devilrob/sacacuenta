/** Author: Roberto Martin — www.getconnection.us */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { DeleteProductView } from '../../../../src/app/products/[id]/edit/delete/DeleteProduct';
import { loadProductPage, NO_FILTERS } from '../../../../src/app/products/model';
import {
  FIELD,
  createInitialValues,
  createRequest,
  createSubmission,
  deleteRequest,
  formReducer,
  initialState,
  mutate,
  type FieldKey,
  type FormState,
} from '../../../../src/app/products/new/forms';
import { getDictionary } from '../../../../src/i18n';
import { installMigratedTemplate } from '../../../identity/support';
import { apiRig, deferredFetch, flush, json } from './support';

/**
 * Delete (`/products/{id}/edit/delete`, `DELETE /api/products/{id}`). Evidence: arriving on the confirmation
 * sends nothing; only the explicit confirmation sends the DELETE; double-submit protection; the list is shown again
 * only after the API's 2xx; the API's soft delete stays authoritative.
 */

installMigratedTemplate();
const d = getDictionary();
const f = d.productForm;
const NO_VALUES = { fields: {}, extras: [], removeIds: [] };
const idle = (): FormState => initialState(NO_VALUES);

const VALID: readonly (readonly [FieldKey, string])[] = [
  [FIELD.name, 'Arroz'],
  [FIELD.quantityOnHand, '5'],
  [FIELD.marginPercent, '30'],
  [FIELD.purchaseAmount, '100'],
  [FIELD.purchaseCurrency, 'CUP'],
  [FIELD.amountBasis, 'PER_UNIT'],
  [FIELD.quantityPurchased, '2'],
  [FIELD.purchasedAt, '2030-01-10'],
];

const render = (state: FormState, onConfirm: () => void = () => {}) =>
  renderToStaticMarkup(createElement(DeleteProductView, { target: { id: 'p-1', name: 'Arroz' }, state, dictionary: d, onConfirm }));

describe('Delete confirmation', () => {
  it('asks explicitly, explains the effect, offers a confirm button and a cancel link — rendering it sends no request', () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const onConfirm = vi.fn();
    const html = render(idle(), onConfirm);
    expect(html).toMatch(new RegExp(`^<form class="product-form product-form--delete" aria-label="${f.deleteTitle}" noValidate="">`));
    expect(html).toContain(`<p class="form-question">${f.deleteQuestion.replace('{0}', 'Arroz')}</p>`);
    expect(html).toContain(f.deleteExplanation);
    expect(html).toContain(`<button type="submit" class="button button--solid-danger" aria-disabled="false">${f.deleteConfirm}</button>`);
    expect(html).toContain(`<a class="products__back" href="/products/p-1">${f.cancel}</a>`);
    expect(onConfirm).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });

  it('only submitting the confirmation calls onConfirm (and prevents the browser navigation)', () => {
    const onConfirm = vi.fn();
    const form = DeleteProductView({ target: { id: 'p-1', name: 'Arroz' }, state: idle(), dictionary: d, onConfirm });
    const preventDefault = vi.fn();
    (form.props as { onSubmit: (event: unknown) => void }).onSubmit({ preventDefault });
    expect(preventDefault).toHaveBeenCalledTimes(1);
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });

  it('pending: the confirm button is disabled and "Eliminando…" is announced', () => {
    const html = render(formReducer(idle(), { type: 'pending' }));
    expect(html).toContain(`<p class="form-status" role="status">${f.deleting}</p>`);
    expect(html).toMatch(/<button type="submit" class="button button--solid-danger" disabled="" aria-disabled="true">/);
  });
});

describe('Delete submission (existing DELETE /api/products/{id})', () => {
  it('confirmed → DELETE /api/products/{id} → 2xx; the API soft delete: gone from the list, marked deleted, further mutations 404', async () => {
    const rig = apiRig('p06t05-delete');
    const state = VALID.reduce((s, [key, value]) => formReducer(s, { type: 'set', key, value }), initialState(createInitialValues()));
    const id = ((await mutate(rig.fetch, createRequest(state.values))) as { id: string }).id;
    const result = await mutate(rig.fetch, deleteRequest(id));
    expect(result).toEqual({ kind: 'ok', id });
    expect(rig.calls.at(-1)).toMatchObject({ method: 'DELETE', url: `/api/products/${id}`, body: {}, contentType: 'application/json', credentials: 'same-origin' });
    // The accepted repository keeps the soft-deleted row readable by id (ARC-COST-6); the UI does not hard-delete anything.
    expect((await rig.get(id)).deletedAt).toEqual(expect.any(String));
    expect(await loadProductPage(rig.fetch, NO_FILTERS, null)).toMatchObject({ kind: 'ok', page: { products: [], nextCursor: null, total: 0 } });
    expect(await mutate(rig.fetch, deleteRequest(id))).toEqual({ kind: 'notFound' });
  });

  it('regression control: a bodiless DELETE (what a browser sends without a body) is refused by the API with 415; the form never sends one', async () => {
    const rig = apiRig('p06t05-delete-bodiless');
    const state = VALID.reduce((s, [key, value]) => formReducer(s, { type: 'set', key, value }), initialState(createInitialValues()));
    const id = ((await mutate(rig.fetch, createRequest(state.values))) as { id: string }).id;
    const bodiless = await rig.fetch(`/api/products/${id}`, { method: 'DELETE', credentials: 'same-origin' });
    expect(bodiless.status).toBe(415);
    expect(deleteRequest(id)).toEqual({ method: 'DELETE', url: `/api/products/${id}`, body: {} });
    expect(await mutate(rig.fetch, deleteRequest(id))).toEqual({ kind: 'ok', id });
  });

  it('double submit sends one DELETE; the list is shown again only after the 2xx', async () => {
    const { fetch, pending } = deferredFetch();
    const navigate = vi.fn();
    let state = idle();
    const submission = createSubmission(fetch, (action) => (state = formReducer(state, action)), navigate);
    expect(submission.submit(deleteRequest('p-1'))).toBe(true);
    expect(submission.submit(deleteRequest('p-1'))).toBe(false);
    expect(pending).toHaveLength(1);
    expect(pending[0]!.init.method).toBe('DELETE');
    await flush();
    expect(navigate).not.toHaveBeenCalled();
    pending[0]!.resolve(json({ data: { id: 'p-1' } }, 200));
    await flush();
    expect(navigate).toHaveBeenCalledTimes(1);
    expect(state.status).toBe('succeeded');
  });

  it('a failure keeps the product: the delete-specific error (or not found) is shown and the confirmation can be retried', async () => {
    let state = formReducer(idle(), { type: 'pending' });
    state = formReducer(state, { type: 'result', result: await mutate(async () => json({ error: { code: 'INTERNAL_ERROR', message: 'An unexpected error occurred.', requestId: 'r' } }, 500), deleteRequest('p-1')) });
    let html = render(state);
    expect(html).toContain(`<p class="form-alert__message">${f.deleteError}</p>`);
    expect(html).toMatch(/<button type="submit" class="button button--solid-danger" aria-disabled="false">/);
    state = formReducer(state, { type: 'result', result: { kind: 'notFound' } });
    html = render(state);
    expect(html).toContain(f.notFound);
  });
});
