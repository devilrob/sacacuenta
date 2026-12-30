/** Author: Roberto Martin — www.getconnection.us */
import type { ChangeEvent, ReactNode } from 'react';
import type { Dictionary } from '../../../i18n';
import { havanaDate } from '../../../i18n/havana-date';
import { formatDecimalText } from '../../../i18n/number';
import { ErrorState, Loading } from '../../../ui';
import { ChoiceGroup, FormField, FormPending, FormProblem, FormSection, type Described } from '../../../ui/products/forms';
import {
  AMOUNT_BASES,
  EXTRA_FIELDS,
  FIELD,
  MARGIN_MODES,
  ROUNDING_MODES,
  extraKey,
  fieldId,
  fill,
  issueMessage,
  type ExtraField,
  type FieldKey,
  type FormAction,
  type FormProblem as FormProblemKind,
  type FormState,
  type PurchaseKey,
  type SavedExtra,
} from './forms';
import type { DetailResult } from '../model';
import { RateSourceLine } from '../../../ui/rates/RateParts';
import { isOfDay, type PurchaseQuote, type SiteRates } from './purchase-rate';

/**
 * Form sections shared by the create, edit and correction routes. Each control is a labelled native control
 * whose change is dispatched to the route's form reducer (no state here). An API error on a field is shown under it,
 * referenced by `aria-describedby` and flagged with `aria-invalid`. Copy comes from the dictionary only.
 */

export type FieldsContext = {
  /** Unique id prefix of the form (React `useId`). */
  readonly prefix: string;
  readonly state: FormState;
  readonly dispatch: (action: FormAction) => void;
  readonly dictionary: Dictionary;
  /** Id of the form's decimal-separator hint, referenced by the decimal inputs. */
  readonly decimalHintId: string;
};

const describedBy = (...items: (Described | null | string)[]): string | undefined => {
  const ids = items.map((item) => (item === null ? null : typeof item === 'string' ? item : item.id)).filter((id): id is string => id !== null);
  return ids.length === 0 ? undefined : ids.join(' ');
};

function errorFor(ctx: FieldsContext, key: string, id: string): Described | null {
  const issue = ctx.state.errors[key];
  return issue === undefined ? null : { id: `${id}-error`, text: issueMessage(issue, key, ctx.dictionary) };
}

export const valueOf = (ctx: FieldsContext, key: FieldKey): string => ctx.state.values.fields[key] ?? '';

const setter = (ctx: FieldsContext, key: FieldKey) => (event: ChangeEvent<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>) =>
  ctx.dispatch({ type: 'set', key, value: event.target.value });

type InputKind = 'text' | 'decimal' | 'integer' | 'date';

/** One text-like input with its label, optional hint and API error. */
export function InputField({ ctx, name, label, required, kind, hint, onChange }: { ctx: FieldsContext; name: FieldKey; label: string; required: boolean; kind: InputKind; hint?: string; onChange?: (value: string) => void }) {
  const f = ctx.dictionary.productForm;
  const id = fieldId(ctx.prefix, name);
  const error = errorFor(ctx, name, id);
  const hinted: Described | null = hint === undefined ? null : { id: `${id}-hint`, text: hint };
  return (
    <FormField id={id} label={label} mark={required ? null : f.optional} hint={hinted} error={error}>
      <input
        id={id}
        className="input"
        type={kind === 'date' ? 'date' : 'text'}
        inputMode={kind === 'decimal' ? 'decimal' : kind === 'integer' ? 'numeric' : undefined}
        autoComplete="off"
        value={valueOf(ctx, name)}
        onChange={onChange === undefined ? setter(ctx, name) : (event) => onChange(event.target.value)}
        aria-required={required ? true : undefined}
        aria-invalid={error === null ? undefined : true}
        aria-describedby={describedBy(hinted, kind === 'decimal' ? ctx.decimalHintId : null, error)}
      />
    </FormField>
  );
}

/** A select with its label and API error; `placeholder` adds an empty first option so nothing is chosen silently. */
export function SelectField({
  ctx,
  name,
  label,
  options,
  placeholder,
  onChange,
}: {
  ctx: FieldsContext;
  name: FieldKey;
  label: string;
  options: readonly { value: string; label: string }[];
  placeholder: boolean;
  onChange?: (value: string) => void;
}) {
  const f = ctx.dictionary.productForm;
  const id = fieldId(ctx.prefix, name);
  const error = errorFor(ctx, name, id);
  return (
    <FormField id={id} label={label} mark={null} hint={null} error={error}>
      <select
        id={id}
        className="input"
        value={valueOf(ctx, name)}
        onChange={onChange === undefined ? setter(ctx, name) : (event) => onChange(event.target.value)}
        aria-required
        aria-invalid={error === null ? undefined : true}
        aria-describedby={describedBy(error)}
      >
        {placeholder ? <option value="">{f.chooseOption}</option> : null}
        {options.map((option) => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
      </select>
    </FormField>
  );
}

export const currencyOptions = (currencies: readonly string[]) => currencies.map((code) => ({ value: code, label: code }));

/** Name, notes and the quantity on hand (create and edit). */
export function ProductFields({ ctx }: { ctx: FieldsContext }) {
  const f = ctx.dictionary.productForm;
  const id = fieldId(ctx.prefix, FIELD.notes);
  const error = errorFor(ctx, FIELD.notes, id);
  return (
    <FormSection legend={f.productLegend} help={null}>
      <InputField ctx={ctx} name={FIELD.name} label={f.nameLabel} required kind="text" />
      <FormField id={id} label={f.notesLabel} mark={f.optional} hint={null} error={error}>
        <textarea
          id={id}
          className="input form-field__textarea"
          value={valueOf(ctx, FIELD.notes)}
          onChange={setter(ctx, FIELD.notes)}
          aria-invalid={error === null ? undefined : true}
          aria-describedby={describedBy(error)}
        />
      </FormField>
      <InputField ctx={ctx} name={FIELD.quantityOnHand} label={f.quantityOnHandLabel} required kind="integer" />
    </FormSection>
  );
}

/** The two ways of counting the profit, side by side, as in the calculator. */
function MarginModeField({ ctx }: { ctx: FieldsContext }) {
  const d = ctx.dictionary;
  const id = fieldId(ctx.prefix, FIELD.marginMode);
  const error = errorFor(ctx, FIELD.marginMode, id);
  return (
    <ChoiceGroup legend={d.productForm.marginModeLabel} mark={null} hint={null} error={error} describedBy={describedBy(error)}>
      {MARGIN_MODES.map((mode) => (
        <label key={mode} className="choice" htmlFor={`${id}-${mode}`}>
          <input id={`${id}-${mode}`} className="choice__input" type="radio" name={id} value={mode} checked={valueOf(ctx, FIELD.marginMode) === mode} onChange={setter(ctx, FIELD.marginMode)} />
          {d.calculatorMarginMode[mode]}
        </label>
      ))}
    </ChoiceGroup>
  );
}

/** Margin mode and percent, rounding mode and step (create and edit; the non-basis pricing fields, ARC-ENT-8). */
export function PricingFields({ ctx }: { ctx: FieldsContext }) {
  const d = ctx.dictionary;
  const f = d.productForm;
  return (
    <FormSection legend={f.pricingLegend} help={null}>
      <MarginModeField ctx={ctx} />
      <InputField ctx={ctx} name={FIELD.marginPercent} label={f.marginPercentLabel} required kind="decimal" hint={d.calculatorMarginHint[MARGIN_MODES.find((mode) => mode === valueOf(ctx, FIELD.marginMode)) ?? 'MARKUP_ON_COST']} />
      <SelectField ctx={ctx} name={FIELD.roundingMode} label={f.roundingModeLabel} placeholder={false} options={ROUNDING_MODES.map((mode) => ({ value: mode, label: d.calculatorRoundingMode[mode] }))} />
      <InputField ctx={ctx} name={FIELD.roundingStep} label={f.roundingStepLabel} required kind="decimal" />
    </FormSection>
  );
}

/**
 * The acquisition basis (create and correction): amount, currency, the explicit amount basis (a radio group with
 * NO option checked unless the form's values say so, ARC-COST-7; quantity purchased, date and rate, which is optional unless the currency or
 * the date was changed (`rateNeeded`). `siteRates` are the ones of the site, and `chooseRate` says what a purchase may do with them.
 */
export function AcquisitionFields({ ctx, currencies, siteRates }: { ctx: FieldsContext; currencies: readonly string[]; siteRates: SiteRates }) {
  const d = ctx.dictionary;
  const f = d.productForm;
  const groupId = fieldId(ctx.prefix, FIELD.amountBasis);
  const hint: Described = { id: `${groupId}-hint`, text: f.amountBasisHelp };
  const error = errorFor(ctx, FIELD.amountBasis, groupId);
  const basis = valueOf(ctx, FIELD.amountBasis);
  const setPurchase = (key: PurchaseKey) => (value: string) => ctx.dispatch({ type: 'set', key, value, rates: { site: siteRates, now: new Date() } });
  const { rateNeeded = false, rateChangedBy, rateFrom } = ctx.state;
  /** A rate of another day that the reader confirmed is never told as the one of the purchase; the line under it says what it is. */
  const ofAnotherDay = rateFrom ? !isOfDay(rateFrom, valueOf(ctx, FIELD.purchasedAt)) : false;
  /** What happened with the rate, next to the field that was changed. */
  const note = (key: PurchaseKey) => {
    const currency = valueOf(ctx, FIELD.purchaseCurrency);
    const byCalculation = rateChangedBy === 'calculation' && key === FIELD.purchasedAt;
    const [needed, replaced] = byCalculation ? [f.calculationRateNeeded, f.calculationRateReplaced] : key === FIELD.purchaseCurrency ? [f.currencyRateNeeded, f.currencyRateReplaced] : [f.dateRateNeeded, f.dateRateReplaced];
    return (
      <p className="rate-note" role="status">
        {rateNeeded && !ofAnotherDay && (byCalculation || rateChangedBy === key) && currency !== '' ? fill(valueOf(ctx, FIELD.snapshot) === '' ? needed : replaced, currency) : null}
      </p>
    );
  };
  const labels = { PER_UNIT: f.basisPerUnit, PER_LOT: f.basisPerLot };
  return (
    <FormSection legend={f.acquisitionLegend} help={null}>
      <div className="form-pair">
        <InputField ctx={ctx} name={FIELD.purchaseAmount} label={f.purchaseAmountLabel} required kind="decimal" />
        <SelectField ctx={ctx} name={FIELD.purchaseCurrency} label={f.purchaseCurrencyLabel} placeholder options={currencyOptions(currencies)} onChange={setPurchase(FIELD.purchaseCurrency)} />
      </div>
      {note(FIELD.purchaseCurrency)}
      <ChoiceGroup legend={f.amountBasisLegend} mark={null} hint={hint} error={error} describedBy={describedBy(hint, error)}>
        {AMOUNT_BASES.map((option) => {
          const optionId = `${groupId}-${option}`;
          return (
            <label key={option} className="choice" htmlFor={optionId}>
              <input
                id={optionId}
                className="choice__input"
                type="radio"
                name={groupId}
                value={option}
                checked={basis === option}
                onChange={setter(ctx, FIELD.amountBasis)}
              />
              {labels[option]}
            </label>
          );
        })}
      </ChoiceGroup>
      <InputField ctx={ctx} name={FIELD.quantityPurchased} label={f.quantityPurchasedLabel} required kind="integer" />
      <InputField ctx={ctx} name={FIELD.purchasedAt} label={f.purchasedAtLabel} required kind="date" onChange={setPurchase(FIELD.purchasedAt)} />
      {note(FIELD.purchasedAt)}
      <InputField ctx={ctx} name={FIELD.snapshot} label={f.snapshotLabel} required={rateNeeded} kind="decimal" hint={rateNeeded ? f.snapshotHelpNeeded : f.snapshotHelp} />
      <RateOrigin ctx={ctx} />
    </FormSection>
  );
}

/** An instant in Havana time. */
function When({ template, instant, dictionary: d }: { template: string; instant: string; dictionary: Dictionary }) {
  const { date, time } = havanaDate(instant);
  return <time dateTime={instant}>{fill(template, d.rates.observedAt.replace('{0}', date).replace('{1}', time))}</time>;
}

/** Who gives a rate and when it is from, the same for the one in the form and for the one offered. */
function QuoteOrigin({ quote, dictionary: d }: { quote: PurchaseQuote; dictionary: Dictionary }) {
  return (
    <>
      <RateSourceLine rate={quote} dictionary={d} /> <When template={d.productForm.rateDated} instant={quote.observedAt} dictionary={d} />
    </>
  );
}

/** Where the rate in the form comes from, when the reader did not write it, or the one that is offered and only the reader can take. */
export function RateOrigin({ ctx }: { ctx: FieldsContext }) {
  const d = ctx.dictionary;
  const f = d.productForm;
  const { rateFrom, rateOffer, rateNeeded } = ctx.state;
  if (rateFrom) {
    return (
      <p className="field__hint rate-basis">
        <QuoteOrigin quote={rateFrom} dictionary={d} /> {isOfDay(rateFrom, valueOf(ctx, FIELD.purchasedAt)) ? null : f.rateOtherDay}
      </p>
    );
  }
  if (!rateNeeded || !rateOffer || valueOf(ctx, FIELD.snapshot).trim() !== '') return null;
  const value = formatDecimalText(rateOffer.cupPerUnit);
  return (
    <div className="notice rate-offer" role="group" aria-label={f.rateOfferLabel}>
      <p className="notice__message">{f.rateOffer.replace('{0}', rateOffer.code).replace('{1}', value)}</p>
      <p className="field__hint">
        <QuoteOrigin quote={rateOffer} dictionary={d} /> {rateOffer.retrievedAt === null ? null : <When template={f.rateRetrieved} instant={rateOffer.retrievedAt} dictionary={d} />}
      </p>
      <button type="button" className="button" onClick={() => ctx.dispatch({ type: 'confirmRate' })}>
        {fill(f.rateOfferUse, value)}
      </button>
    </div>
  );
}

/** New additional costs typed in this form (create: `additionalCosts`; edit: `addAdditionalCosts`). */
export function NewExtrasFields({ ctx, currencies, showHelp }: { ctx: FieldsContext; currencies: readonly string[]; showHelp: boolean }) {
  const d = ctx.dictionary;
  const f = d.productForm;
  const labels: Record<ExtraField, string> = { label: f.extraLabelLabel, amount: f.extraAmountLabel, currency: f.extraCurrencyLabel, basis: f.extraBasisLabel };
  return (
    <FormSection legend={f.extrasLegend} help={showHelp ? f.extrasHelp : null}>
      {ctx.state.values.extras.map((extra, index) => (
        <fieldset key={index} className="form-extra">
          <legend className="field__label">{f.newExtraLegend}</legend>
          {EXTRA_FIELDS.map((name) => {
            const key = extraKey(index, name);
            const id = fieldId(ctx.prefix, key);
            const error = errorFor(ctx, key, id);
            const common = {
              id,
              className: 'input',
              value: extra[name],
              onChange: (event: ChangeEvent<HTMLInputElement | HTMLSelectElement>) => ctx.dispatch({ type: 'setExtra', index, name, value: event.target.value }),
              'aria-required': true,
              'aria-invalid': error === null ? undefined : true,
              'aria-describedby': describedBy(name === 'amount' ? ctx.decimalHintId : null, error),
            } as const;
            return (
              <FormField key={name} id={id} label={labels[name]} mark={null} hint={null} error={error}>
                {name === 'currency' ? (
                  <select {...common}>
                    <option value="">{f.chooseOption}</option>
                    {currencies.map((code) => (
                      <option key={code} value={code}>
                        {code}
                      </option>
                    ))}
                  </select>
                ) : name === 'basis' ? (
                  <select {...common}>
                    <option value="">{f.chooseOption}</option>
                    {AMOUNT_BASES.map((option) => (
                      <option key={option} value={option}>
                        {d.productBasis[option]}
                      </option>
                    ))}
                  </select>
                ) : (
                  <input {...common} type="text" inputMode={name === 'amount' ? 'decimal' : undefined} autoComplete="off" />
                )}
              </FormField>
            );
          })}
          <button type="button" className="button" onClick={() => ctx.dispatch({ type: 'removeExtra', index })}>
            {f.removeExtra}
          </button>
        </fieldset>
      ))}
      <button type="button" className="button" onClick={() => ctx.dispatch({ type: 'addExtra' })}>
        {f.addExtra}
      </button>
    </FormSection>
  );
}

/** Saved additional costs (edit only): each can be marked for removal by id; its values are shown, never edited. */
export function SavedExtrasFields({ ctx, saved }: { ctx: FieldsContext; saved: readonly SavedExtra[] }) {
  const d = ctx.dictionary;
  const f = d.productForm;
  if (saved.length === 0) return null;
  return (
    <FormSection legend={f.savedExtrasLegend} help={f.savedExtrasHelp}>
      {saved.map((extra) => {
        const id = fieldId(ctx.prefix, `remove-${extra.id}`);
        return (
          <div key={extra.id} className="form-choice">
            <input
              id={id}
              className="form-choice__input"
              type="checkbox"
              checked={ctx.state.values.removeIds.includes(extra.id)}
              onChange={() => ctx.dispatch({ type: 'toggleRemove', id: extra.id })}
              aria-describedby={`${id}-amount`}
            />
            <label className="form-choice__label" htmlFor={id}>
              {fill(f.removeSavedExtra, extra.label)}
            </label>
            <span id={`${id}-amount`} className="form-choice__detail">
              {`${extra.amount} ${extra.currency} · ${d.productBasis[extra.basis]}`}
            </span>
          </div>
        );
      })}
    </FormSection>
  );
}

/** The copy of a whole-form problem; `error` may be replaced by a flow-specific message (delete). */
export function problemMessage(problem: FormProblemKind, d: Dictionary, errorMessage?: string, conflictMessage?: string): string {
  const f = d.productForm;
  const messages: Record<FormProblemKind, string> = {
    invalid: f.invalid,
    invalidOther: f.invalidOther,
    error: errorMessage ?? f.error,
    notFound: f.notFound,
    conflict: conflictMessage ?? f.conflict,
    basisImmutable: f.basisImmutable,
  };
  return messages[problem];
}

/**
 * The end of a form: the whole-form problem (if the last attempt failed), the announced pending state and the submit
 * button, disabled from the moment a request is sent until the API answers with an error (after a 2xx the page moves
 * on and the button stays disabled, so a second request is impossible).
 */
export function SubmitArea({
  state,
  dictionary: d,
  label,
  pendingLabel,
  danger,
  errorMessage,
  conflictMessage,
  problemLink,
}: {
  state: FormState;
  dictionary: Dictionary;
  label: string;
  pendingLabel: string;
  danger?: boolean;
  errorMessage?: string;
  conflictMessage?: string;
  /** A way forward shown with a conflict / basis-immutable problem (a link rendered by the route). */
  problemLink?: ReactNode;
}) {
  const busy = state.status !== 'idle';
  return (
    <div className="form-actions">
      {state.problem === null ? null : (
        <FormProblem message={problemMessage(state.problem, d, errorMessage, conflictMessage)}>
          {state.problem === 'conflict' || state.problem === 'basisImmutable' ? problemLink : null}
        </FormProblem>
      )}
      {busy ? <FormPending message={pendingLabel} /> : null}
      <button type="submit" className={`button ${danger === true ? 'button--solid-danger' : 'button--main'}`} disabled={busy} aria-disabled={busy}>
        {label}
      </button>
    </div>
  );
}

/** The truthful loading / not-found / error (with retry) state while the edit, correction or delete route loads its product. */
export function LoadState({ result, dictionary: d, onRetry }: { result: Exclude<DetailResult, { kind: 'ok' }> | null; dictionary: Dictionary; onRetry: () => void }) {
  if (result === null) return <Loading message={d.products.loadingOne} />;
  if (result.kind === 'notFound') return <ErrorState message={d.products.notFound} />;
  return (
    <>
      <ErrorState message={d.products.errorOne} />
      <button type="button" className="button" onClick={onRetry}>
        {d.products.retry}
      </button>
    </>
  );
}

/** The correction reason (required; the API trims it and accepts 1–500 characters, ARC-COST-8). */
export function ReasonField({ ctx }: { ctx: FieldsContext }) {
  const f = ctx.dictionary.productForm;
  const id = fieldId(ctx.prefix, FIELD.reason);
  const error = errorFor(ctx, FIELD.reason, id);
  const hint: Described = { id: `${id}-hint`, text: f.reasonHelp };
  return (
    <FormField id={id} label={f.reasonLabel} mark={null} hint={hint} error={error}>
      <textarea
        id={id}
        className="input form-field__textarea"
        value={valueOf(ctx, FIELD.reason)}
        onChange={setter(ctx, FIELD.reason)}
        aria-required
        aria-invalid={error === null ? undefined : true}
        aria-describedby={describedBy(hint, error)}
      />
    </FormField>
  );
}
