/** Author: Roberto Martin — www.getconnection.us */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { CorrectProductView, type CorrectionTarget } from '../../../../src/app/products/[id]/edit/correct/CorrectProduct';
import { loadProduct } from '../../../../src/app/products/model';
import {
  FIELD,
  correctionBody,
  correctionInitialValues,
  correctionRequest,
  createInitialValues,
  createRequest,
  currentAcquisitionOf,
  formReducer,
  initialState,
  mutate,
  type FieldKey,
  type FormState,
} from '../../../../src/app/products/new/forms';
import { CURRENCIES } from '../../../../src/domain/rates/currencies';
import { getDictionary } from '../../../../src/i18n';
import { installMigratedTemplate } from '../../../identity/support';
import { apiRig, json } from './support';

/**
 * "Corregir costo original" (`/products/{id}/edit/correct`, `POST /api/products/{id}/corrections`). Evidence:
 * a visibly separate flow; the reason is required and follows the API's trimmed 1–500 rule; the request goes to
 * `/corrections` (never the normal PATCH); the history-retention explanation is shown and the API keeps the previous
 * version (ARC-COST-3/8); `VERSION_CONFLICT` is reported truthfully.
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

async function seeded(seed: string) {
  const rig = apiRig(seed);
  const state = VALID.reduce((s, [key, value]) => formReducer(s, { type: 'set', key, value }), initialState(createInitialValues()));
  const id = ((await mutate(rig.fetch, createRequest(state.values))) as { id: string }).id;
  const loaded = (await loadProduct(rig.fetch, id)) as { kind: 'ok'; product: { id: string; name: string } };
  const current = currentAcquisitionOf(loaded.product);
  expect(current).not.toBeNull();
  const target: CorrectionTarget = { id, name: loaded.product.name, current: current! };
  return { rig, id, target };
}

const render = (target: CorrectionTarget, state: FormState) =>
  renderToStaticMarkup(createElement(CorrectProductView, { target, state, dispatch: () => {}, prefix: 'c', currencies, dictionary: d, onSubmit: () => {} }));
const withReason = (state: FormState, reason: string) => formReducer(state, { type: 'set', key: FIELD.reason, value: reason });

describe('Correction flow: a separate, explicit form', () => {
  it('its own form: history explanation, current version, the basis fields, a required reason and its own button — no normal-edit fields', async () => {
    const { id, target } = await seeded('p06t05-correct-render');
    const html = render(target, initialState(correctionInitialValues(target.current)));
    expect(html).toMatch(new RegExp(`^<form class="product-form product-form--correction" aria-label="${f.correctTitle}" noValidate="">`));
    expect(html).toContain(`<p class="page-lead">${f.correctIntro.replace('{0}', 'Arroz')}</p>`);
    expect(html).toContain(`<div class="notice form-note" role="note"><p class="form-note__line">${f.historyNotice}</p><p class="form-note__line">${f.currentVersion.replace('{0}', '1')}</p><p class="form-note__line">${d.productStock.correctionNote}</p></div>`);
    expect(html).toMatch(/<textarea id="c-reason"[^>]*aria-required="true"[^>]*aria-describedby="c-reason-hint"/);
    expect(html).toContain(`<label class="field__label" for="c-reason">${f.reasonLabel}</label>`);
    expect(html).toContain(`>${f.submitCorrect}</button>`);
    for (const label of [f.nameLabel, f.marginPercentLabel, f.roundingStepLabel, f.submitEdit]) expect(html, label).not.toContain(label);
    expect(html).toContain(`<a class="products__back" href="/products/${id}">${f.cancel}</a>`);
  });

  it('starts from the current recorded basis, verbatim (its basis is the recorded choice, not a default); the reason starts empty', async () => {
    const { target } = await seeded('p06t05-correct-initial');
    expect(correctionInitialValues(target.current).fields).toEqual({
      'acquisition.purchaseAmount': '100',
      'acquisition.purchaseCurrency': 'USD',
      'acquisition.amountBasis': 'PER_LOT',
      'acquisition.quantityPurchased': '2',
      'acquisition.purchasedAt': '2030-01-10',
      'acquisition.rateSnapshot.cupPerUnit': '700.00',
      reason: '',
    });
    const html = render(target, initialState(correctionInitialValues(target.current)));
    expect(html).toMatch(/<input id="c-acquisition-amountBasis-PER_LOT"[^>]*checked=""/);
  });

  it('the request is POST /api/products/{id}/corrections with only {acquisition, reason} — never the normal PATCH', async () => {
    const { target } = await seeded('p06t05-correct-request');
    const request = correctionRequest(target.id, withReason(initialState(correctionInitialValues(target.current)), 'x').values);
    expect(request.method).toBe('POST');
    expect(request.url).toBe(`/api/products/${target.id}/corrections`);
    expect(Object.keys(correctionBody(initialState(correctionInitialValues(target.current)).values)).sort()).toEqual(['acquisition', 'reason']);
  });
});

describe('Correction submission (existing POST /api/products/{id}/corrections)', () => {
  it('the reason is required: empty or blank → the API refuses (TOO_SHORT), shown on the reason field; nothing changes', async () => {
    const { rig, target } = await seeded('p06t05-correct-empty');
    for (const reason of ['', '   ']) {
      const state = withReason(initialState(correctionInitialValues(target.current)), reason);
      const result = await mutate(rig.fetch, correctionRequest(target.id, state.values));
      expect(result).toEqual({ kind: 'invalid', issues: [{ path: 'reason', code: 'TOO_SHORT' }] });
      const html = render(target, formReducer(state, { type: 'result', result }));
      expect(html).toMatch(/<textarea id="c-reason"[^>]*aria-invalid="true" aria-describedby="c-reason-hint c-reason-error"/);
      expect(html).toContain(`<p id="c-reason-error" class="field__error">${d.productFieldErrorSpecific.reasonEmpty}</p>`);
    }
    expect(((await rig.get(target.id)).acquisition as { version: number }).version).toBe(1);
  });

  it('more than 500 characters → TOO_LONG in Spanish; exactly 500 after trimming is accepted', async () => {
    const { rig, target } = await seeded('p06t05-correct-long');
    const long = withReason(initialState(correctionInitialValues(target.current)), 'a'.repeat(501));
    const result = await mutate(rig.fetch, correctionRequest(target.id, long.values));
    expect(result).toEqual({ kind: 'invalid', issues: [{ path: 'reason', code: 'TOO_LONG' }] });
    expect(render(target, formReducer(long, { type: 'result', result }))).toContain(d.productFieldErrorSpecific.reasonTooLong);
    const fits = withReason(initialState(correctionInitialValues(target.current)), `  ${'b'.repeat(500)}  `);
    expect((await mutate(rig.fetch, correctionRequest(target.id, fits.values))).kind).toBe('ok');
  });

  it('a valid correction appends version 2 with the trimmed reason; the previous basis is kept in the history', async () => {
    const { rig, target } = await seeded('p06t05-correct-ok');
    let state = initialState(correctionInitialValues(target.current));
    for (const [key, value] of [[FIELD.purchaseAmount, '120,00'], [FIELD.reason, '  Precio mal copiado  ']] as const) state = formReducer(state, { type: 'set', key, value });
    const before = await rig.get(target.id);
    const result = await mutate(rig.fetch, correctionRequest(target.id, state.values));
    expect(result).toEqual({ kind: 'ok', id: target.id });
    expect(rig.calls.at(-1)).toMatchObject({ method: 'POST', url: `/api/products/${target.id}/corrections`, contentType: 'application/json' });
    expect(rig.calls.filter((call) => call.method === 'PATCH')).toEqual([]);
    const after = await rig.get(target.id);
    const acquisition = after.acquisition as Record<string, unknown>;
    expect(acquisition).toMatchObject({ version: 2, purchaseAmount: '120.00', correctionReason: 'Precio mal copiado', supersedesId: (before.acquisition as { id: string }).id });
    expect((after.valuation as { historical: { version: number; corrected: boolean } }).historical).toMatchObject({ version: 2, corrected: true });
  });

  it('VERSION_CONFLICT (another correction saved first) is reported truthfully; nothing is shown as saved; the form stays usable', async () => {
    const { target } = await seeded('p06t05-correct-conflict');
    const conflict = json({ error: { code: 'VERSION_CONFLICT', message: 'Another correction of this product was saved first.', requestId: 'req_0123456789abcdef0123456789abcdef' } }, 409);
    const result = await mutate(async () => conflict, correctionRequest(target.id, withReason(initialState(correctionInitialValues(target.current)), 'x').values));
    expect(result).toEqual({ kind: 'conflict' });
    const state = formReducer(withReason(initialState(correctionInitialValues(target.current)), 'x'), { type: 'result', result });
    expect(state).toMatchObject({ status: 'idle', problem: 'conflict' });
    const html = render(target, state);
    expect(html).toContain(`<div class="notice notice--bad form-alert" role="alert"><p class="form-alert__message">${f.conflict}</p><a class="products__back" href="/products/${target.id}">${f.backToProduct}</a></div>`);
    expect(html).not.toContain('Another correction');
    expect(html).toContain('>x</textarea>');
  });

  it('a snapshot sent with a CUP purchase (API INVALID_TYPE at acquisition.rateSnapshot) lands on the rate field', () => {
    const state = initialState(correctionInitialValues({ purchaseAmount: '1', purchaseCurrency: 'USD', amountBasis: 'PER_UNIT', quantityPurchased: 1, purchasedAt: '2030-01-01', cupPerUnit: '1', purchase: 1, revision: 1 }));
    const after = formReducer(state, { type: 'result', result: { kind: 'invalid', issues: [{ path: 'acquisition.rateSnapshot', code: 'INVALID_TYPE' }] } });
    expect(Object.keys(after.errors)).toEqual(['acquisition.rateSnapshot.cupPerUnit']);
    const html = render({ id: 'x', name: 'n', current: { purchaseAmount: '1', purchaseCurrency: 'USD', amountBasis: 'PER_UNIT', quantityPurchased: 1, purchasedAt: '2030-01-01', cupPerUnit: '1', purchase: 1, revision: 1 } }, after);
    expect(html).toContain(d.productFieldErrorSpecific.cupSnapshot);
  });
});
