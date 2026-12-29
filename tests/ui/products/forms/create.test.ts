/** Author: Roberto Martin — www.getconnection.us */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { CreateProductView } from '../../../../src/app/products/new/CreateProduct';
import {
  FIELD,
  createBody,
  createInitialValues,
  createRequest,
  createSubmission,
  formReducer,
  initialState,
  mutate,
  type FieldKey,
  type FormAction,
  type FormState,
} from '../../../../src/app/products/new/forms';
import { CURRENCIES } from '../../../../src/domain/rates/currencies';
import { getDictionary } from '../../../../src/i18n';
import { installMigratedTemplate } from '../../../identity/support';
import { apiRig, deferredFetch, flush, json } from './support';

/**
 * Create flow (`/products/new`, `POST /api/products`). Evidence: required fields rendered; NO amount basis
 * preselected (ARC-COST-7); decimals sent as strings (ARC-NUM-8); the request goes to the existing API only;
 * redirect only after a 2xx; the API's validation errors land on the fields in dictionary Spanish (ARC-API-7);
 * double-submit protection; CSRF stays enforced by the API (ARC-SEC-8). Server answers come from the REAL product API.
 */

installMigratedTemplate();
const d = getDictionary();
const f = d.productForm;
const currencies = CURRENCIES.map((currency) => currency.code);

const render = (state: FormState, onSubmit: () => void = () => {}) =>
  renderToStaticMarkup(createElement(CreateProductView, { state, dispatch: () => {}, prefix: 'p', currencies, dictionary: d, onSubmit }));
const typed = (entries: readonly (readonly [FieldKey, string])[], start: FormState = initialState(createInitialValues())) =>
  entries.reduce((state, [key, value]) => formReducer(state, { type: 'set', key, value }), start);

const VALID: readonly (readonly [FieldKey, string])[] = [
  [FIELD.name, '  Arroz  '],
  [FIELD.quantityOnHand, '5'],
  [FIELD.marginPercent, '30'],
  [FIELD.purchaseAmount, '100,50'],
  [FIELD.purchaseCurrency, 'USD'],
  [FIELD.amountBasis, 'PER_LOT'],
  [FIELD.quantityPurchased, '2'],
  [FIELD.purchasedAt, '2030-01-10'],
  [FIELD.snapshot, '700.00'],
];

describe('Create form: rendering (labels, required marks, no preselected basis)', () => {
  const html = render(initialState(createInitialValues()));

  it('renders every creation input with an associated label, in a no-validate form with one submit button', () => {
    expect(html).toMatch(/^<form class="product-form" aria-label="[^"]+" noValidate="">/);
    for (const label of [f.nameLabel, f.notesLabel, f.quantityOnHandLabel, f.purchaseAmountLabel, f.purchaseCurrencyLabel, f.quantityPurchasedLabel, f.purchasedAtLabel, f.snapshotLabel, f.marginModeLabel, f.marginPercentLabel, f.roundingModeLabel, f.roundingStepLabel]) {
      expect(html, label).toContain(`>${label}<`);
    }
    expect(html).toContain(`<legend class="field__label">${f.amountBasisLegend}`);
    expect(html).toContain(f.basisPerUnit);
    expect(html).toContain(f.basisPerLot);
    expect(html).toContain(`<legend class="section-title form-section__legend">${f.extrasLegend}</legend>`);
    expect(html).toContain(`<button type="button" class="button">${f.addExtra}</button>`);
    expect((html.match(/<button type="submit"/g) ?? []).length).toBe(1);
    expect(html).toContain(`>${f.submitCreate}</button>`);
    // Every control id has a <label for>: keyboard and screen-reader users reach each control by its name.
    const ids = [...html.matchAll(/<(?:input|select|textarea)[^>]* id="([^"]+)"/g)].map((m) => m[1]);
    expect(ids.length).toBeGreaterThanOrEqual(14);
    for (const id of ids) expect(html, id).toContain(`for="${id}"`);
    expect(html).not.toMatch(/tabindex="-1"|<main/);
  });

  it('ARC-COST-7 / no amount basis is selected — no radio is checked and the request carries no basis', () => {
    expect(createInitialValues().fields[FIELD.amountBasis]).toBe('');
    const radios = [...html.matchAll(/<input id="p-acquisition-amountBasis-[^>]*type="radio"[^>]*>/g)].map((m) => m[0]);
    expect(radios).toHaveLength(2);
    for (const radio of radios) expect(radio).not.toContain('checked');
    expect(html).toContain(f.amountBasisHelp);
    expect((createBody(createInitialValues()).acquisition as Record<string, unknown>).amountBasis).toBeUndefined();
  });

  it('the purchase currency starts on an empty "choose" option (nothing about the purchase is preselected)', () => {
    const select = /<select id="p-acquisition-purchaseCurrency"[^>]*>(.*?)<\/select>/.exec(html)?.[1] ?? '';
    expect(select).toMatch(new RegExp(`^<option value="" selected="">${f.chooseOption}</option>`));
    expect(select).toContain('<option value="USD">USD</option>');
    expect(select).toContain('<option value="CUP">CUP</option>');
  });

  it('optional controls say so, required ones have aria-required; decimal inputs reference the separator hint', () => {
    // What is optional is marked in words, and so everything else is required.
    expect(html).toContain(`<span class="form-field__mark"> ${f.optional}</span>`);
    expect(html).toMatch(/<input id="p-name"[^>]*aria-required="true"/);
    expect(html).toMatch(/<input id="p-acquisition-purchaseAmount"[^>]*inputMode="decimal"[^>]*aria-describedby="p-decimal-hint"/);
    expect(html).toContain(`<p id="p-decimal-hint" class="field__hint">${f.decimalHint}</p>`);
  });

  it('submitting the form calls onSubmit once and prevents the browser navigation', () => {
    const onSubmit = vi.fn();
    const form = CreateProductView({ state: initialState(createInitialValues()), dispatch: () => {}, prefix: 'p', currencies, dictionary: d, onSubmit });
    const preventDefault = vi.fn();
    (form.props as { onSubmit: (event: unknown) => void }).onSubmit({ preventDefault });
    expect(preventDefault).toHaveBeenCalledTimes(1);
    expect(onSubmit).toHaveBeenCalledTimes(1);
  });
});

describe('Create request (existing POST /api/products; decimals as strings, ARC-NUM-8)', () => {
  it('builds the accepted schema only: trimmed texts, decimal comma → point, integers as JSON numbers, strings for decimals', () => {
    const body = createBody(typed(VALID).values);
    expect(body).toEqual({
      name: 'Arroz',
      quantityOnHand: 5,
      marginMode: 'MARKUP_ON_COST',
      marginPercent: '30',
      roundingMode: 'HALF_UP',
      roundingStep: '1',
      acquisition: { purchaseAmount: '100.50', purchaseCurrency: 'USD', amountBasis: 'PER_LOT', quantityPurchased: 2, purchasedAt: '2030-01-10', rateSnapshot: { cupPerUnit: '700.00' } },
    });
    expect(JSON.parse(JSON.stringify(body))).toEqual(body);
  });

  it('a CUP purchase sends no rate snapshot (ARC-COST-9); a non-digit quantity is sent as typed for the API to judge', () => {
    const body = createBody(typed([...VALID, [FIELD.purchaseCurrency, 'CUP'], [FIELD.quantityPurchased, '2.5']]).values);
    const acquisition = body.acquisition as Record<string, unknown>;
    expect(acquisition.rateSnapshot).toBeUndefined();
    expect(acquisition.quantityPurchased).toBe('2.5');
  });

  it('valid submission → POST /api/products (same-origin JSON) → 201 with the new id; the API stores the decimals verbatim', async () => {
    const rig = apiRig('p06t05-create');
    expect(rig.users()).toBe(0);
    const result = await mutate(rig.fetch, createRequest(typed(VALID).values));
    expect(result.kind).toBe('ok');
    const id = (result as { id: string }).id;
    expect(rig.calls).toHaveLength(1);
    expect(rig.calls[0]).toMatchObject({ method: 'POST', url: '/api/products', contentType: 'application/json', credentials: 'same-origin' });
    const stored = await rig.get(id);
    expect(stored).toMatchObject({ name: 'Arroz', quantityOnHand: 5, marginPercent: '30' });
    expect(stored.acquisition).toMatchObject({ purchaseAmount: '100.50', amountBasis: 'PER_LOT', quantityPurchased: 2, rateSnapshot: { cupPerUnit: '700.00', source: 'user', isMock: false }, version: 1 });
    expect(rig.users()).toBe(1);
  });

  it('additional costs typed in the form are created with the product, each with its explicit basis', async () => {
    const rig = apiRig('p06t05-create-extras');
    let state = typed(VALID);
    state = formReducer(state, { type: 'addExtra' });
    for (const [name, value] of [['label', 'Transporte'], ['amount', '5,5'], ['currency', 'EUR'], ['basis', 'PER_LOT']] as const) state = formReducer(state, { type: 'setExtra', index: 0, name, value });
    const result = await mutate(rig.fetch, createRequest(state.values));
    expect(result.kind).toBe('ok');
    const stored = await rig.get((result as { id: string }).id);
    expect(stored.additionalCosts).toMatchObject([{ label: 'Transporte', amount: '5.5', currency: 'EUR', basis: 'PER_LOT', removedAt: null }]);
  });

  it('CSRF stays with the API (ARC-SEC-8): without the browser Origin the API refuses (403) and the form reports an error; nothing is created', async () => {
    const rig = apiRig('p06t05-create-csrf', { origin: null });
    expect(await mutate(rig.fetch, createRequest(typed(VALID).values))).toEqual({ kind: 'error' });
    expect(rig.users()).toBe(0);
  });
});

describe('Create: the API validation errors mapped to the fields in Spanish (ARC-API-7)', () => {
  it('empty form → the REAL API issues land on their fields with dictionary copy, aria-invalid and aria-describedby; no English message', async () => {
    const rig = apiRig('p06t05-create-invalid');
    const state = initialState(createInitialValues());
    const result = await mutate(rig.fetch, createRequest(state.values));
    expect(result.kind).toBe('invalid');
    const paths = (result as Extract<typeof result, { kind: 'invalid' }>).issues.map((issue) => `${issue.path}:${issue.code}`);
    expect(paths).toEqual(
      expect.arrayContaining([
        'name:REQUIRED',
        'quantityOnHand:REQUIRED',
        'marginPercent:REQUIRED',
        'acquisition.purchaseAmount:REQUIRED',
        'acquisition.purchaseCurrency:REQUIRED',
        'acquisition.amountBasis:REQUIRED',
        'acquisition.quantityPurchased:REQUIRED',
        'acquisition.purchasedAt:REQUIRED',
      ]),
    );
    const after = formReducer(formReducer(state, { type: 'pending' }), { type: 'result', result });
    expect(after.status).toBe('idle');
    expect(after.problem).toBe('invalid');
    const html = render(after);
    expect(html).toContain(`<div class="notice notice--bad form-alert" role="alert"><p class="form-alert__message">${f.invalid}</p></div>`);
    expect(html).toMatch(/<input id="p-name"[^>]*aria-invalid="true" aria-describedby="p-name-error"/);
    expect(html).toContain(`<p id="p-name-error" class="field__error">${d.productFieldError.REQUIRED}</p>`);
    expect(html).toMatch(/<fieldset class="form-group form-group--invalid" aria-describedby="p-acquisition-amountBasis-hint p-acquisition-amountBasis-error">/);
    expect(html).toContain(`<p id="p-acquisition-amountBasis-error" class="field__error">${d.productFieldError.REQUIRED}</p>`);
    expect(html).not.toMatch(/This field|The request/);
    // The form stays usable with what the user typed.
    expect(html).toMatch(/<button type="submit" class="button button--main" aria-disabled="false">/);
  });

  it('field-specific wording for real API codes: integer quantity, future date, decimal grammar, margin range', async () => {
    const rig = apiRig('p06t05-create-specific');
    const state = typed([...VALID, [FIELD.quantityPurchased, '2.5'], [FIELD.purchasedAt, '2030-02-01'], [FIELD.purchaseAmount, '1.2.3'], [FIELD.marginPercent, '20000']]);
    const result = await mutate(rig.fetch, createRequest(state.values));
    const after = formReducer(state, { type: 'result', result });
    const html = render(after);
    expect(html).toContain(`<p id="p-acquisition-quantityPurchased-error" class="field__error">${d.productFieldErrorSpecific.integer}</p>`);
    expect(html).toContain(`<p id="p-acquisition-purchasedAt-error" class="field__error">${d.productFieldErrorSpecific.dateFuture}</p>`);
    expect(html).toContain(`<p id="p-acquisition-purchaseAmount-error" class="field__error">${d.productFieldError.INVALID_DECIMAL}</p>`);
    expect(html).toContain(`<p id="p-marginPercent-error" class="field__error">${d.productFieldErrorSpecific.marginRange}</p>`);
  });

  it('an issue on a path no field produced, or an unknown code, is reported truthfully without inventing a field error', () => {
    const state = typed(VALID);
    const after = formReducer(state, {
      type: 'result',
      result: { kind: 'invalid', issues: [{ path: 'somethingElse', code: 'UNKNOWN_FIELD' }, { path: 'name', code: 'BRAND_NEW_CODE' }] },
    });
    expect(after.problem).toBe('invalidOther');
    expect(Object.keys(after.errors)).toEqual(['name']);
    const html = render(after);
    expect(html).toContain(f.invalidOther);
    expect(html).toContain(`<p id="p-name-error" class="field__error">${d.productFieldError.UNKNOWN}</p>`);
  });

  it('a new cost row error lands on that row (the API path additionalCosts[i].field)', async () => {
    const rig = apiRig('p06t05-create-extra-invalid');
    const state = formReducer(typed(VALID), { type: 'addExtra' });
    const result = await mutate(rig.fetch, createRequest(state.values));
    const after = formReducer(state, { type: 'result', result });
    expect(Object.keys(after.errors).sort()).toEqual(['additionalCosts[0].amount', 'additionalCosts[0].basis', 'additionalCosts[0].currency', 'additionalCosts[0].label']);
    expect(render(after)).toMatch(/<select id="p-additionalCosts-0-basis"[^>]*aria-invalid="true" aria-describedby="p-additionalCosts-0-basis-error"/);
  });
});

describe('Create: no optimistic update, double-submit protection, redirect only after 2xx', () => {
  it('pending: the submit button is disabled and a "saving" status is announced', () => {
    const html = render(formReducer(typed(VALID), { type: 'pending' }));
    expect(html).toContain(`<p class="form-status" role="status">${f.saving}</p>`);
    expect(html).toMatch(/<button type="submit" class="button button--main" disabled="" aria-disabled="true">/);
  });

  it('a second submit while the first is in flight sends nothing; the redirect waits for the 2xx', async () => {
    const { fetch, pending } = deferredFetch();
    const actions: FormAction[] = [];
    const onSuccess = vi.fn();
    const submission = createSubmission(fetch, (action) => actions.push(action), onSuccess);
    expect(submission.submit(createRequest(typed(VALID).values))).toBe(true);
    expect(submission.submit(createRequest(typed(VALID).values))).toBe(false);
    expect(pending).toHaveLength(1);
    expect(actions).toEqual([{ type: 'pending' }]);
    await flush();
    expect(onSuccess).not.toHaveBeenCalled();
    pending[0]!.resolve(json({ data: { id: 'new-id' } }, 201));
    await flush();
    expect(onSuccess).toHaveBeenCalledWith({ kind: 'ok', id: 'new-id' });
    expect(actions.at(-1)).toEqual({ type: 'result', result: { kind: 'ok', id: 'new-id' } });
    // After success the form stays locked while the page moves on.
    expect(submission.submit(createRequest(typed(VALID).values))).toBe(false);
    expect(pending).toHaveLength(1);
  });

  it('an error answer re-enables the form (no redirect); the next submit sends a new request', async () => {
    const { fetch, pending } = deferredFetch();
    const onSuccess = vi.fn();
    let state = typed(VALID);
    const submission = createSubmission(fetch, (action) => (state = formReducer(state, action)), onSuccess);
    submission.submit(createRequest(state.values));
    expect(state.status).toBe('pending');
    expect(formReducer(state, { type: 'pending' })).toBe(state);
    pending[0]!.resolve(json({ error: { code: 'INTERNAL_ERROR', message: 'An unexpected error occurred.', requestId: 'req_1' } }, 500));
    await flush();
    expect(onSuccess).not.toHaveBeenCalled();
    expect(state).toMatchObject({ status: 'idle', problem: 'error' });
    expect(render(state)).toContain(f.error);
    expect(render(state)).not.toContain('An unexpected error');
    expect(submission.submit(createRequest(state.values))).toBe(true);
    expect(pending).toHaveLength(2);
  });

  it('every non-2xx answer or failure is classified without success: 403, 413, 415, 500, 503, malformed JSON, network', async () => {
    const answer = (response: Response | Error) => mutate(async () => (response instanceof Error ? Promise.reject(response) : response), createRequest(typed(VALID).values));
    for (const status of [403, 413, 415, 500, 503]) expect(await answer(json({ error: { code: 'X', message: 'm', requestId: 'r' } }, status))).toEqual({ kind: 'error' });
    expect(await answer(new Response('<html>', { status: 400 }))).toEqual({ kind: 'error' });
    expect(await answer(json({ error: { code: 'VALIDATION_FAILED', message: 'm', requestId: 'r' } }, 400))).toEqual({ kind: 'error' });
    expect(await answer(new Error('offline'))).toEqual({ kind: 'error' });
    expect(await answer(json({ data: {} }, 201))).toEqual({ kind: 'ok', id: null });
  });
});
