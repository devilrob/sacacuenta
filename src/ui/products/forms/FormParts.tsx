/** Author: Roberto Martin — www.getconnection.us */
import type { ReactNode } from 'react';

/**
 * Presentational pieces of the product forms (ARC-UX-1, WCAG 2.1 AA). They hold no state, fetch nothing,
 * handle no event and contain no copy: every text arrives as a prop from the dictionary, and the interactive controls
 * (the form, its inputs and buttons) belong to the route components under src/app/products. The error and hint ids
 * are passed in so the control can reference them with `aria-describedby`.
 */

export type Described = { readonly id: string; readonly text: string };

export type FormFieldProps = {
  /** The id of the labelled control (passed as `children`). */
  id: string;
  label: string;
  /** "(obligatorio)" / "(opcional)", or null. */
  mark: string | null;
  hint: Described | null;
  error: Described | null;
  children: ReactNode;
};

/** A labelled control with its optional hint and its error text; the error is announced by text, not only by color. */
export function FormField({ id, label, mark, hint, error, children }: FormFieldProps) {
  return (
    <div className={`form-field${error === null ? '' : ' form-field--invalid'}`}>
      <label className="field__label" htmlFor={id}>
        {label}
        {mark === null ? null : <span className="form-field__mark"> {mark}</span>}
      </label>
      {hint === null ? null : (
        <p id={hint.id} className="field__hint">
          {hint.text}
        </p>
      )}
      {children}
      {error === null ? null : (
        <p id={error.id} className="field__error">
          {error.text}
        </p>
      )}
    </div>
  );
}

export type ChoiceGroupProps = {
  legend: string;
  mark: string | null;
  hint: Described | null;
  error: Described | null;
  /** The ids the group is described by (hint and error), or undefined. */
  describedBy: string | undefined;
  children: ReactNode;
};

/** A fieldset of radio choices with a legend, an optional hint and the group's error text. */
export function ChoiceGroup({ legend, mark, hint, error, describedBy, children }: ChoiceGroupProps) {
  return (
    <fieldset className={`form-group${error === null ? '' : ' form-group--invalid'}`} aria-describedby={describedBy}>
      <legend className="field__label">
        {legend}
        {mark === null ? null : <span className="form-field__mark"> {mark}</span>}
      </legend>
      {hint === null ? null : (
        <p id={hint.id} className="field__hint">
          {hint.text}
        </p>
      )}
      <div className="choices">{children}</div>
      {error === null ? null : (
        <p id={error.id} className="field__error">
          {error.text}
        </p>
      )}
    </fieldset>
  );
}

/** A group of related fields (a section of the form) with a visible legend. */
export function FormSection({ legend, help, children }: { legend: string; help: string | null; children: ReactNode }) {
  return (
    <fieldset className="panel form-section">
      <legend className="section-title form-section__legend">{legend}</legend>
      {help === null ? null : <p className="field__hint">{help}</p>}
      {children}
    </fieldset>
  );
}

/** A problem with the whole submission, announced to assistive technology. */
export function FormProblem({ message, children }: { message: string; children?: ReactNode }) {
  return (
    <div className="notice notice--bad form-alert" role="alert">
      <p className="form-alert__message">{message}</p>
      {children}
    </div>
  );
}

/** The visible, announced "saving…" state while the API has not answered. */
export function FormPending({ message }: { message: string }) {
  return (
    <p className="form-status" role="status">
      {message}
    </p>
  );
}

/** An explanatory note (the correction flow's history-retention explanation, the edit form's basis note). */
export function FormNote({ lines, children }: { lines: readonly string[]; children?: ReactNode }) {
  return (
    <div className="notice form-note" role="note">
      {lines.map((line) => (
        <p key={line} className="form-note__line">
          {line}
        </p>
      ))}
      {children}
    </div>
  );
}
