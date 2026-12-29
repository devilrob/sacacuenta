/** Author: Roberto Martin — www.getconnection.us */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { EditProductView } from '../../../../src/app/products/[id]/edit/EditProduct';
import { loadProduct } from '../../../../src/app/products/model';
import {
  FIELD,
  createInitialValues,
  createRequest,
  createSubmission,
  editableOf,
  editInitialValues,
  formReducer,
  initialState,
  mutate,
  patchBody,
  patchRequest,
  type EditableProduct,
  type FieldKey,
  type FormState,
} from '../../../../src/app/products/new/forms';
import { ACQUISITION_BASIS_FIELDS, PRODUCT_PATCH_FIELDS } from '../../../../src/domain/inventory/mutations';
import { CURRENCIES } from '../../../../src/domain/rates/currencies';
import { getDictionary } from '../../../../src/i18n';
import { installMigratedTemplate } from '../../../identity/support';
import { apiRig, flush, json } from './support';

/**
 * Normal edit (`/products/{id}/edit`, `PATCH /api/products/{id}`). Evidence: the product is loaded through the
 * existing GET; the normal edit form does NOT expose acquisition-basis fields and never sends one (ARC-COST-3);
 * `BASIS_FIELD_IMMUTABLE` is reported truthfully; the page returns to the product only after the 2xx.
 */

installMigratedTemplate();
const d = getDictionary();
const f = d.productForm;
const currencies = CURRENCIES.map((currency) => currency.code);

const VALID: readonly (readonly [FieldKey, string])[] = [
  [FIELD.name, 'Arroz'],
  [FIELD.quantityOnHand, '5'],
  [FIELD.marginPercent, '30'],
  [FIELD.purchaseAmount, '100'],
  [FIELD.purchaseCurrency, 'USD'],
  [FIELD.amountBasis, 'PER_LOT'],
  [FIELD.quantityPurchased, '2'],
  [FIELD.purchasedAt, '2030-01-10'],
  [FIELD.snapshot, '700.00'],
];

async function seeded(seed: string, extras = false) {
  const rig = apiRig(seed);
  let state = VALID.reduce((s, [key, value]) => formReducer(s, { type: 'set', key, value }), initialState(createInitialValues()));
  if (extras) {
    state = formReducer(state, { type: 'addExtra' });
    for (const [name, value] of [['label', 'Transporte'], ['amount', '5'], ['currency', 'CUP'], ['basis', 'PER_LOT']] as const) state = formReducer(state, { type: 'setExtra', index: 0, name, value });
  }
  const created = await mutate(rig.fetch, createRequest(state.values));
  const id = (created as { id: string }).id;
  const loaded = await loadProduct(rig.fetch, id);
  expect(loaded.kind).toBe('ok');
  const product = editableOf((loaded as { product: unknown }).product) as EditableProduct;
  expect(product).not.toBeNull();
  return { rig, id, product };
}

const render = (product: EditableProduct, state: FormState) =>
  renderToStaticMarkup(createElement(EditProductView, { product, state, dispatch: () => {}, prefix: 'e', currencies, dictionary: d, onSubmit: () => {} }));

describe('Edit form: loads through the existing API and shows non-basis fields only', () => {
  it('loads the product with the existing GET and pre-fills the non-basis values verbatim', async () => {
    const { rig, product } = await seeded('p06t05-edit-load');
    expect(rig.calls.at(-1)).toMatchObject({ method: 'GET' });
    expect(editInitialValues(product).fields).toEqual({ name: 'Arroz', notes: '', quantityOnHand: '5', marginMode: 'MARKUP_ON_COST', marginPercent: '30', roundingMode: 'HALF_UP', roundingStep: '1' });
    expect(editableOf({ id: 'x' })).toBeNull();
  });

  it('ARC-COST-3: no acquisition-basis control, label or value in the normal edit form; a note points to the correction flow', async () => {
    const { id, product } = await seeded('p06t05-edit-nobasis');
    const html = render(product, initialState(editInitialValues(product)));
    expect(html).not.toMatch(/acquisition|type="date"/);
    for (const [radio] of html.matchAll(/<input[^>]*type="radio"[^>]*>/g)) expect(radio).toMatch(/id="e-marginMode-/);
    for (const label of [f.purchaseAmountLabel, f.purchaseCurrencyLabel, f.amountBasisLegend, f.quantityPurchasedLabel, f.purchasedAtLabel, f.snapshotLabel, f.reasonLabel]) expect(html, label).not.toContain(label);
    for (const label of [f.nameLabel, f.notesLabel, f.quantityOnHandLabel, f.marginModeLabel, f.marginPercentLabel, f.roundingModeLabel, f.roundingStepLabel]) expect(html, label).toContain(`>${label}<`);
    expect(html).toContain(`<div class="notice form-note" role="note"><p class="form-note__line">${f.editBasisNote}</p><a class="products__back" href="/products/${id}/edit/correct">${f.correctLink}</a></div>`);
    expect(html).toContain(`>${f.submitEdit}</button>`);
    expect(html).toContain(`<a class="products__back" href="/products/${id}">${f.cancel}</a>`);
  });

  it('the PATCH body holds only accepted patch fields and never an acquisition-basis field', async () => {
    const { product } = await seeded('p06t05-edit-body');
    let state = initialState(editInitialValues(product));
    state = formReducer(state, { type: 'addExtra' });
    const body = patchBody({ ...state.values, removeIds: ['x'] });
    for (const key of Object.keys(body)) {
      expect(PRODUCT_PATCH_FIELDS as readonly string[], key).toContain(key);
      expect(ACQUISITION_BASIS_FIELDS, key).not.toContain(key);
    }
  });
});

describe('Edit submission (existing PATCH /api/products/{id})', () => {
  it('valid edit → PATCH /api/products/{id} → 200; the basis is untouched (still version 1)', async () => {
    const { rig, id, product } = await seeded('p06t05-edit-ok');
    let state = initialState(editInitialValues(product));
    for (const [key, value] of [[FIELD.name, 'Arroz blanco'], [FIELD.marginMode, 'MARGIN_ON_PRICE'], [FIELD.marginPercent, '25,5'], [FIELD.notes, 'Nota']] as const) state = formReducer(state, { type: 'set', key, value });
    const result = await mutate(rig.fetch, patchRequest(id, state.values));
    expect(result).toEqual({ kind: 'ok', id });
    expect(rig.calls.at(-1)).toMatchObject({ method: 'PATCH', url: `/api/products/${id}`, contentType: 'application/json', credentials: 'same-origin' });
    const stored = await rig.get(id);
    expect(stored).toMatchObject({ name: 'Arroz blanco', marginMode: 'MARGIN_ON_PRICE', marginPercent: '25.5', notes: 'Nota' });
    expect(stored.acquisition).toMatchObject({ version: 1, purchaseAmount: '100', amountBasis: 'PER_LOT' });
  });

  it('saved costs can be removed by id and new ones added; emptied notes are cleared', async () => {
    const { rig, id, product } = await seeded('p06t05-edit-extras', true);
    expect(product.savedExtras).toHaveLength(1);
    const html = render(product, initialState(editInitialValues(product)));
    expect(html).toContain(`<legend class="section-title form-section__legend">${f.savedExtrasLegend}</legend>`);
    expect(html).toContain(`«Transporte»`);
    let state = initialState(editInitialValues(product));
    state = formReducer(state, { type: 'toggleRemove', id: product.savedExtras[0]!.id });
    state = formReducer(state, { type: 'addExtra' });
    for (const [name, value] of [['label', 'Envío'], ['amount', '3'], ['currency', 'USD'], ['basis', 'PER_UNIT']] as const) state = formReducer(state, { type: 'setExtra', index: 0, name, value });
    expect(await mutate(rig.fetch, patchRequest(id, state.values))).toEqual({ kind: 'ok', id });
    const stored = await rig.get(id);
    const costs = stored.additionalCosts as { label: string; removedAt: string | null }[];
    expect(costs.filter((cost) => cost.removedAt === null).map((cost) => cost.label)).toEqual(['Envío']);
    expect(stored.notes).toBeNull();
  });

  it('a cleared name is refused by the API (TOO_SHORT) and shown on the name field in Spanish', async () => {
    const { rig, id, product } = await seeded('p06t05-edit-invalid');
    const state = formReducer(initialState(editInitialValues(product)), { type: 'set', key: FIELD.name, value: '   ' });
    const result = await mutate(rig.fetch, patchRequest(id, state.values));
    expect(result).toEqual({ kind: 'invalid', issues: [{ path: 'name', code: 'TOO_SHORT' }] });
    const html = render(product, formReducer(state, { type: 'result', result }));
    expect(html).toContain(`<p id="e-name-error" class="field__error">${d.productFieldError.TOO_SHORT}</p>`);
    expect(html).not.toContain('This field');
  });

  it('BASIS_FIELD_IMMUTABLE (the API refuses a basis field in PATCH) is reported truthfully, with the way to the correction flow', async () => {
    const { rig, id, product } = await seeded('p06t05-edit-immutable');
    const result = await mutate(rig.fetch, { method: 'PATCH', url: `/api/products/${id}`, body: { purchaseAmount: '1' } });
    expect(result).toEqual({ kind: 'basisImmutable' });
    const html = render(product, formReducer(initialState(editInitialValues(product)), { type: 'result', result }));
    expect(html).toContain(
      `<div class="notice notice--bad form-alert" role="alert"><p class="form-alert__message">${f.basisImmutable}</p><a class="products__back" href="/products/${id}/edit/correct">${f.correctLink}</a></div>`,
    );
    expect(html).not.toContain('Acquisition fields cannot be patched');
    expect(((await rig.get(id)).acquisition as { purchaseAmount: string }).purchaseAmount).toBe('100');
  });

  it('a product that no longer exists (404) is reported as not found', async () => {
    const { rig, product } = await seeded('p06t05-edit-404');
    expect(await mutate(rig.fetch, patchRequest('00000000-0000-4000-8000-000000000000', initialState(editInitialValues(product)).values))).toEqual({ kind: 'notFound' });
  });

  it('the page returns to the product only after the 2xx', async () => {
    const onSuccess = vi.fn();
    let answer: (response: Response) => void = () => {};
    const submission = createSubmission(() => new Promise<Response>((resolve) => (answer = resolve)), () => {}, onSuccess);
    submission.submit(patchRequest('abc', initialState(createInitialValues()).values));
    await flush();
    expect(onSuccess).not.toHaveBeenCalled();
    answer(json({ data: { id: 'abc' } }, 200));
    await flush();
    expect(onSuccess).toHaveBeenCalledTimes(1);
  });
});
