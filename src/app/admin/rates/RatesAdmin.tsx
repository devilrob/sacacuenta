'use client';
/** Author: Roberto Martin — www.getconnection.us */
import { useState, type FormEvent } from 'react';
import { es } from '../../../i18n/es';
import { havanaDate, havanaLocal } from '../../../i18n/havana-date';
import { Dialog, Outdated, Waiting } from '../parts';
import { RefusedRequest, sendChange, usePanelData } from '../use-panel-data';
import { duration, value } from '../words';
import { CREATE_URL, MODE, PROBLEM, STATUS_URL, fallbackLabel, freshnessLabel, healthText, manualOf, originLabel, outcomeOf, providerLabel, rateRequest, removalText, requestedCode, revokeUrl, simulationText, stateTag, type ManualRate, type Mode, type RateProblem, type RatesOutcome, type StatusView } from './logic';

const REFUSED: Record<RatesOutcome, string> = {
  ok: '',
  unauthenticated: 'Tu sesión terminó.',
  invalid: 'El servidor no aceptó los datos. Revísalos.',
  notFound: 'Esa tasa ya no está. Mira la lista otra vez.',
  error: 'No se pudo completar. Inténtalo de nuevo.',
};
const refusal = (error: unknown): string => REFUSED[error instanceof RefusedRequest ? outcomeOf(error.status) : 'error'];

const NAMES: Readonly<Record<string, string>> = es.currencyName;
const when = (instant: string | null): string => {
  if (instant === null) return 'nunca';
  const { date, time } = havanaDate(instant);
  return `${date}, ${time}`;
};
const untilText = ({ expiresAt }: ManualRate): string => (expiresAt === null ? 'sin fecha de fin' : `hasta ${when(expiresAt)}`);

type Open = { readonly kind: 'set'; readonly code: string; readonly from: ManualRate | null } | { readonly kind: 'remove'; readonly code: string; readonly mode: Mode };

/** Reads and changes everything through the guarded `/api/admin/rates/**`. One row for each currency; the forms are dialogs over the list. */
export function RatesAdmin() {
  const { data, readAt, failed, reload } = usePanelData<StatusView>(STATUS_URL);
  /** `undefined` until something is opened or closed here: before that, what the address asks for. */
  const [chosen, setOpen] = useState<Open | null | undefined>(undefined);
  const [done, setDone] = useState('');

  if (data === null) return <Waiting failed={failed} retry={reload} />;

  // Opened from a link of one currency: its form is what the Owner came for. There is data only in the browser, so there is an address.
  const linked = chosen === undefined ? requestedCode(window.location.search, data.rates) : null;
  const open = linked === null ? (chosen ?? null) : ({ kind: 'set', code: linked, from: manualOf(data.manualRates, linked, 'FALLBACK')?.rate ?? null } as const);

  const finish = async (text: string): Promise<void> => {
    setOpen(null);
    setDone(text);
    await reload();
  };

  return (
    <>
      <Outdated failed={failed} />
      <div role="status">{done === '' ? null : <p className="notice">{done}</p>}</div>
      <div className="table-box">
        <table className="table admin-rates__table">
          <thead>
            <tr>
              <th scope="col">Moneda</th>
              <th scope="col" className="table__number">CUP por unidad</th>
              <th scope="col">Fuente</th>
              <th scope="col">Estado</th>
              <th scope="col"><span className="visually-hidden">Acciones</span></th>
            </tr>
          </thead>
          <tbody>
            {data.rates.map((rate) => {
              const manual = (['OVERRIDE', 'FALLBACK'] as const).flatMap((mode) => manualOf(data.manualRates, rate.code, mode)?.rate ?? []);
              const tag = stateTag(rate);
              return (
                <tr key={rate.code} data-code={rate.code}>
                  <th scope="row">
                    <strong>{rate.code}</strong> {NAMES[rate.code] === undefined || NAMES[rate.code] === rate.code ? null : <span className="admin-name">{NAMES[rate.code]}</span>}
                  </th>
                  <td className="table__number">
                    <span className="table__label">CUP por unidad</span>
                    <strong className="number">{value(rate.cupPerUnit)}</strong>
                  </td>
                  <td>
                    <span className="table__label">Fuente</span>
                    <span className="table__value">
                      {originLabel(rate)}
                      {rate.isFallback ? <small>{fallbackLabel(rate)}</small> : null}
                      {manual.map((entry) => (
                        <small key={entry.id} data-manual={entry.mode}>
                          Tasa manual, {(MODE[entry.mode] ?? '').toLowerCase()}: {value(entry.cupPerUnit)}, {untilText(entry)}. {entry.reason}
                        </small>
                      ))}
                    </span>
                  </td>
                  <td>
                    <span className="table__label">Estado</span>
                    <span className="table__value">
                      <span className={`tag tag--${tag.tone}`}>{tag.text}</span>
                      {rate.ageSeconds === null ? null : <small>{freshnessLabel(rate)}, hace {duration(rate.ageSeconds)}</small>}
                    </span>
                  </td>
                  <td>
                    <span className="admin-actions">
                      {!rate.eligible || manual.some((entry) => entry.mode === 'OVERRIDE') ? null : (
                        <button className="button" type="button" aria-label={`Poner tasa de ${rate.code}`} onClick={() => setOpen({ kind: 'set', code: rate.code, from: null })}>
                          Poner tasa
                        </button>
                      )}
                      {manual.map((entry) => {
                        const which = `${entry.mode === 'FALLBACK' ? 'el respaldo' : 'la tasa manual'} de ${rate.code}`;
                        return (
                          <span key={entry.id} className="admin-actions">
                            {rate.eligible ? (
                              <button className="button" type="button" aria-label={`Cambiar ${which}`} onClick={() => setOpen({ kind: 'set', code: rate.code, from: entry })}>
                                {entry.mode === 'FALLBACK' ? 'Cambiar respaldo' : 'Cambiar'}
                              </button>
                            ) : null}
                            <button className="button button--text" type="button" aria-label={`Quitar ${which}`} onClick={() => setOpen({ kind: 'remove', code: rate.code, mode: entry.mode as Mode })}>
                              {entry.mode === 'FALLBACK' ? 'Quitar respaldo' : 'Quitar'}
                            </button>
                          </span>
                        );
                      })}
                    </span>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <p className="admin-muted">
        Proveedor: {providerLabel(data.provider)}
        {simulationText(data)}
      </p>
      <p className="admin-muted">{healthText(data, when)}</p>

      {open?.kind === 'set' ? <SetRate key={open.code} code={open.code} from={open.from} data={data} readAt={readAt} onClose={() => setOpen(null)} onDone={finish} /> : null}
      {open?.kind === 'remove' ? <RemoveRate code={open.code} mode={open.mode} data={data} onClose={() => setOpen(null)} onDone={finish} /> : null}
    </>
  );
}

interface DialogProps {
  readonly code: string;
  readonly data: StatusView;
  readonly onClose: () => void;
  readonly onDone: (text: string) => Promise<void>;
}

function SetRate({ code, from, data, readAt, onClose, onDone }: DialogProps & { from: ManualRate | null; readAt: number }) {
  const [mode, setMode] = useState<Mode>((from?.mode as Mode | undefined) ?? 'OVERRIDE');
  const [problem, setProblem] = useState<RateProblem | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  async function save(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    const form = event.currentTarget;
    const read = new FormData(form);
    const text = (name: string): string => String(read.get(name) ?? '');
    // The one being changed goes, whatever its mode, and so does any other of the chosen mode: only the new one stays.
    const replaces = new Set([...(from === null ? [] : (manualOf(data.manualRates, code, from.mode as Mode)?.ids ?? [])), ...(manualOf(data.manualRates, code, mode)?.ids ?? [])]);
    const request = rateRequest(code, { cupPerUnit: text('cupPerUnit'), mode, until: text('until'), reason: text('reason') }, [...replaces], Date.now());
    if ('problem' in request) {
      setProblem(request.problem);
      form.querySelector<HTMLElement>(`[data-field="${request.problem}"]`)?.focus();
      return;
    }
    setProblem(null);
    setBusy(true);
    try {
      await sendChange(CREATE_URL, request.body);
      await onDone(mode === 'OVERRIDE' ? `Listo: el sitio usa tu tasa de ${code}.` : `Listo: tu respaldo de ${code} está guardado.`);
    } catch (refused) {
      setError(refusal(refused));
      setBusy(false);
    }
  }

  const invalid = (field: RateProblem, hint?: string) => {
    const described = [hint, problem === field ? `error-${field}` : undefined].filter(Boolean).join(' ');
    return { 'data-field': field, ...(problem === field ? { 'aria-invalid': true } : {}), ...(described === '' ? {} : { 'aria-describedby': described }) };
  };
  const message = (field: RateProblem) => (problem === field ? <p className="field__error" id={`error-${field}`}>{PROBLEM[field]}</p> : null);

  return (
    <Dialog title={`Tasa manual de ${code}`} onClose={onClose}>
      <form onSubmit={(event) => void save(event)} noValidate>
        <div role="alert">{error === '' ? null : <p className="notice notice--bad">{error}</p>}</div>
        <div className="field">
          <label className="field__label" htmlFor="rate-value">CUP por unidad</label>
          <input className="input input--big" id="rate-value" name="cupPerUnit" type="text" inputMode="decimal" autoComplete="off" maxLength={16} data-first="" defaultValue={from === null ? '' : value(from.cupPerUnit)} {...invalid('value')} />
          {message('value')}
        </div>
        <fieldset className="admin-fieldset">
          <legend className="field__label">Cuándo se usa</legend>
          <div className="choices">
            {([['OVERRIDE', 'Tapa la tasa automática'], ['FALLBACK', 'Si la automática falta o falla']] as const).map(([option, text]) => (
              <label key={option} className="choice">
                <input className="choice__input" type="radio" name="mode" value={option} checked={mode === option} onChange={() => setMode(option)} />
                <span>
                  {MODE[option]}
                  <span className="admin-choice__more">{text}</span>
                </span>
              </label>
            ))}
          </div>
        </fieldset>
        <div className="field">
          <label className="field__label" htmlFor="rate-until">Hasta (opcional)</label>
          <input className="input" id="rate-until" name="until" type="datetime-local" min={havanaLocal(new Date(readAt).toISOString())} defaultValue={from?.expiresAt == null ? '' : havanaLocal(from.expiresAt)} {...invalid('until', 'rate-until-help')} />
          <p className="field__hint" id="rate-until-help">Hora de La Habana. Si lo dejas vacío, vale hasta que la quites.</p>
          {message('until')}
        </div>
        <div className="field">
          <label className="field__label" htmlFor="rate-reason">Motivo</label>
          <input className="input" id="rate-reason" name="reason" type="text" autoComplete="off" maxLength={500} defaultValue={from?.reason ?? ''} {...invalid('reason', 'rate-reason-help')} />
          <p className="field__hint" id="rate-reason-help">Solo lo ves tú. Se guarda con la tasa.</p>
          {message('reason')}
        </div>
        <div className="admin-dialog__actions">
          <button className="button" type="button" onClick={onClose}>Cancelar</button>
          <button className="button button--main" type="submit" disabled={busy}>Guardar</button>
        </div>
      </form>
    </Dialog>
  );
}

function RemoveRate({ code, mode, data, onClose, onDone }: DialogProps & { mode: Mode }) {
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  async function remove(): Promise<void> {
    setBusy(true);
    try {
      // The oldest first: if one fails, the rate that applies is still the one on the screen.
      for (const id of [...(manualOf(data.manualRates, code, mode)?.ids ?? [])].reverse()) await sendChange(revokeUrl(id));
      await onDone(mode === 'FALLBACK' ? `Quitaste el respaldo de ${code}.` : `Quitaste la tasa manual de ${code}.`);
    } catch (refused) {
      setError(refusal(refused));
      setBusy(false);
    }
  }

  return (
    <Dialog title={mode === 'FALLBACK' ? `¿Quitar el respaldo de ${code}?` : `¿Quitar la tasa manual de ${code}?`} onClose={onClose}>
      <div role="alert">{error === '' ? null : <p className="notice notice--bad">{error}</p>}</div>
      <p>{removalText(data, code, mode)}</p>
      <div className="admin-dialog__actions">
        <button className="button" type="button" data-first="" onClick={onClose}>Cancelar</button>
        <button className="button button--solid-danger" type="button" disabled={busy} onClick={() => void remove()}>Quitar</button>
      </div>
    </Dialog>
  );
}
