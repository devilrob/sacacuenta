/** Author: Roberto Martin — www.getconnection.us */
'use client';

import Link from 'next/link';
import { useState } from 'react';
import type { Dictionary } from '../../../i18n';
import { effectOf, totalsOf, type Choices, type Totals } from '../../backup-parts';
import { FocusedPanel } from '../../FocusedPanel';
import { bringBackup, openBackup, type OpenedPart, type Refusal } from './model';

type Ready = { readonly kind: 'ready'; readonly parts: readonly OpenedPart[] };
export type BackupState =
  | { readonly kind: 'idle' }
  | { readonly kind: 'reading' }
  | { readonly kind: 'refused'; readonly refusal: Refusal; readonly partial: boolean }
  | Ready
  | { readonly kind: 'done'; readonly add: number; readonly replace: number };

const SAFE: Choices = { addSameName: false, replace: false };

/** One product or several, in words. */
const counted = (count: number, one: string, many: string): string => (count === 1 ? one : many.replace('{0}', String(count)));

/** Opens a copy: choose the file, see what it brings, decide, and only then bring it. */
export function OpenBackup({ dictionary: d }: { dictionary: Dictionary }) {
  const b = d.backup;
  const [state, setState] = useState<BackupState>({ kind: 'idle' });
  const busy = state.kind === 'reading';
  const open = async (file: File) => {
    setState({ kind: 'reading' });
    const result = await openBackup(fetch, await file.text().catch(() => ''));
    setState(result.kind === 'ok' ? { kind: 'ready', parts: result.parts } : { kind: 'refused', refusal: result.kind, partial: false });
  };
  const bring = async (parts: readonly OpenedPart[], choices: Choices) => {
    setState({ kind: 'reading' });
    const result = await bringBackup(fetch, parts, choices);
    setState(result.kind === 'ok' ? { kind: 'done', ...effectOf(totalsOf(parts.map(({ preview }) => preview)), choices) } : { kind: 'refused', refusal: result.kind, partial: result.partial });
  };
  return (
    <>
      <section className="panel backup-panel">
        <h2 className="section-title">{b.openTitle}</h2>
        <p>{b.openText}</p>
        <label className="field__label" htmlFor="copia">
          {b.fileLabel}
        </label>
        <input
          id="copia"
          className="input backup-file"
          type="file"
          accept=".json,application/json"
          disabled={busy}
          onChange={(event) => {
            const file = event.target.files?.[0];
            // The same file can be chosen again after a problem.
            event.target.value = '';
            if (file !== undefined) void open(file);
          }}
        />
        <p className="backup-status" role="status">
          {busy ? b.working : null}
        </p>
        {state.kind === 'refused' ? (
          <div className="notice notice--bad" role="alert">
            <p className="notice__message">{b[state.refusal]}</p>
            <p className="notice__message">{state.partial ? b.partial : b.nothingChanged}</p>
          </div>
        ) : null}
      </section>
      {state.kind === 'ready' ? <Decide parts={state.parts} dictionary={d} onBring={(choices) => void bring(state.parts, choices)} onCancel={() => setState({ kind: 'idle' })} /> : null}
      {state.kind === 'done' ? <Done add={state.add} replace={state.replace} dictionary={d} /> : null}
    </>
  );
}

function Decide({ parts, dictionary: d, onBring, onCancel }: { parts: readonly OpenedPart[]; dictionary: Dictionary; onBring: (choices: Choices) => void; onCancel: () => void }) {
  const [choices, setChoices] = useState(SAFE);
  const [confirmed, setConfirmed] = useState(false);
  const totals = totalsOf(parts.map(({ preview }) => preview));
  const change = (next: Partial<Choices>) => {
    setChoices({ ...choices, ...next });
    setConfirmed(false);
  };
  return (
    <FocusedPanel className="backup-panel" title={d.backup.previewTitle}>
      <DecideView totals={totals} choices={choices} confirmed={confirmed} dictionary={d} onChange={change} onConfirm={setConfirmed} onBring={() => onBring(choices)} onCancel={onCancel} />
    </FocusedPanel>
  );
}

export type DecideViewProps = {
  totals: Totals;
  choices: Choices;
  confirmed: boolean;
  dictionary: Dictionary;
  onChange: (next: Partial<Choices>) => void;
  onConfirm: (confirmed: boolean) => void;
  onBring: () => void;
  onCancel: () => void;
};

/** What the copy brings and what to do with it. Nothing is replaced without choosing it and confirming how many. */
export function DecideView({ totals, choices, confirmed, dictionary: d, onChange, onConfirm, onBring, onCancel }: DecideViewProps) {
  const b = d.backup;
  const { add, replace } = effectOf(totals, choices);
  const groups = [
    [b.newLabel, totals.new],
    [b.sameLabel, totals.same],
    [b.differentLabel, totals.different],
    [b.sameNameLabel, totals.sameName],
  ] as const;
  const adding = counted(add, b.addOne, b.addMany);
  const replacing = counted(replace, b.replaceOne, b.replaceMany);
  const action = add === 0 ? replacing : replace === 0 ? adding : b.addAndReplace.replace('{0}', String(add)).replace('{1}', String(replace));
  return (
    <>
      <dl className="product-facts">
        {groups
          .filter(([label, names]) => label === b.newLabel || names.length > 0)
          .map(([label, names]) => (
            <div key={label} className="product-facts__item">
              <dt>{label}</dt>
              <dd className="number">{names.length}</dd>
            </div>
          ))}
      </dl>
      {totals.unconfirmedRates === 0 ? null : <p className="products-note">{counted(totals.unconfirmedRates, b.unconfirmedOne, b.unconfirmedMany)}</p>}
      {totals.different.length === 0 ? null : (
        <fieldset className="form-group backup-choice">
          <legend className="field__label">{b.differentQuestion}</legend>
          <Names names={totals.different} dictionary={d} />
          <div className="choices">
            <label className="choice">
              <input className="choice__input" type="radio" name="distintos" checked={!choices.replace} onChange={() => onChange({ replace: false })} />
              <span>{b.keepMine}</span>
            </label>
            <label className="choice">
              <input className="choice__input" type="radio" name="distintos" checked={choices.replace} onChange={() => onChange({ replace: true })} />
              <span>{b.useCopy}</span>
            </label>
          </div>
        </fieldset>
      )}
      {totals.sameName.length === 0 ? null : (
        <fieldset className="form-group backup-choice">
          <legend className="field__label">{b.sameNameQuestion}</legend>
          <Names names={totals.sameName} dictionary={d} />
          <label className="choice">
            <input className="choice__input" type="checkbox" checked={choices.addSameName} onChange={(event) => onChange({ addSameName: event.target.checked })} />
            <span>{b.addSameName}</span>
          </label>
        </fieldset>
      )}
      {replace === 0 ? null : (
        <div className="notice notice--bad">
          <label className="choice">
            <input className="choice__input" type="checkbox" checked={confirmed} onChange={(event) => onConfirm(event.target.checked)} />
            <span>{counted(replace, b.confirmOne, b.confirmMany)}</span>
          </label>
        </div>
      )}
      {add === 0 && replace === 0 ? <p>{b.nothingToAdd}</p> : replace === 0 ? <p>{b.mineUntouched}</p> : null}
      <div className="product-actions">
        {add === 0 && replace === 0 ? null : (
          <button type="button" className={`button ${replace === 0 ? 'button--main' : 'button--solid-danger'}`} disabled={replace > 0 && !confirmed} onClick={onBring}>
            {action}
          </button>
        )}
        <button type="button" className="button" onClick={onCancel}>
          {b.cancel}
        </button>
      </div>
    </>
  );
}

function Names({ names, dictionary: d }: { names: readonly string[]; dictionary: Dictionary }) {
  return (
    <details className="backup-names">
      <summary>{d.backup.seeNames}</summary>
      <ul>
        {/* Two products can have the same name; the list never changes while it is open. */}
        {names.map((name, index) => (
          <li key={`${index}:${name}`}>{name}</li>
        ))}
      </ul>
    </details>
  );
}

function Done({ add, replace, dictionary: d }: { add: number; replace: number; dictionary: Dictionary }) {
  const b = d.backup;
  return (
    <FocusedPanel className="backup-panel" title={b.doneTitle}>
      {add === 0 ? null : <p>{counted(add, b.addedOne, b.addedMany)}</p>}
      {replace === 0 ? null : <p>{counted(replace, b.replacedOne, b.replacedMany)}</p>}
      <Link className="button button--main" href="/products" prefetch={false}>
        {b.seeProducts}
      </Link>
    </FocusedPanel>
  );
}
