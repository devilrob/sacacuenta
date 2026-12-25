'use client';
/** Author: Roberto Martin — www.getconnection.us */
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import {
  CREATE_FIELDS,
  EDIT_FIELDS,
  ENTITY_KEYS,
  OVERVIEW_URL,
  createRequest,
  createUrl,
  editRequest,
  formatCtr,
  lifecycleRequest,
  outcomeOf,
  toLocalInput,
  updateUrl,
  type AdsOutcome,
  type EntityKey,
  type FieldSpec,
  type OverviewView,
} from './logic';
import { leaveIfSignedOut } from '../session-expired';

const MESSAGES: Record<AdsOutcome, string> = {
  ok: 'Hecho.',
  unauthenticated: 'Inicia sesión de administración para ver esta información.',
  invalid: 'Los datos enviados no son válidos.',
  notFound: 'El registro no existe.',
  error: 'No se pudo completar la solicitud. Inténtalo de nuevo.',
};

const TITLES: Record<EntityKey, string> = { advertisers: 'Anunciantes', slots: 'Espacios', campaigns: 'Campañas', creatives: 'Creatividades' };

/** One row as the list shows it: the entity key, its id, a summary and the lifecycle state (`active`, or the campaign status). */
interface ListRow {
  readonly id: string;
  readonly summary: string;
  readonly on: boolean;
  readonly state: string;
  readonly values: Readonly<Record<string, string | boolean>>;
  readonly kind?: string;
}

function rowsOf(entity: EntityKey, view: OverviewView): ListRow[] {
  switch (entity) {
    case 'advertisers':
      return view.advertisers.map((row) => ({ id: row.id, summary: row.name, on: row.active, state: row.active ? 'activo' : 'inactivo', values: { name: row.name } }));
    case 'slots':
      return view.slots.map((row) => ({ id: row.id, summary: `${row.key} · ${row.name}`, on: row.active, state: row.active ? 'activo' : 'inactivo', values: { name: row.name } }));
    case 'campaigns':
      return view.campaigns.map((row) => ({
        id: row.id,
        summary: `${row.name} · peso ${row.weight} · ${row.startsAt} → ${row.endsAt ?? 'sin fin'}`,
        on: row.status === 'ACTIVE',
        state: row.status,
        values: { name: row.name, startsAt: toLocalInput(row.startsAt), endsAt: row.endsAt === null ? '' : toLocalInput(row.endsAt), weight: String(row.weight) },
      }));
    case 'creatives':
      return view.creatives.map((row) => ({
        id: row.id,
        summary: `${row.headline} · ${row.kind} · ${row.targetUrl}`,
        on: row.active,
        state: row.active ? 'activo' : 'inactivo',
        kind: row.kind,
        values: { headline: row.headline, body: row.body ?? '', imageUrl: row.imageUrl ?? '', targetUrl: row.targetUrl },
      }));
  }
}

function Field({ spec, id, defaultValue, options }: { spec: FieldSpec; id: string; defaultValue?: string | boolean; options?: readonly { value: string; label: string }[] }) {
  if (spec.type === 'checkbox') {
    return (
      <label className="admin-ads__check">
        <input name={spec.name} type="checkbox" defaultChecked={defaultValue === undefined ? true : defaultValue === true} /> {spec.label}
      </label>
    );
  }
  const shared = { id, name: spec.name, className: 'admin-ads__input', required: spec.required } as const;
  return (
    <>
      <label htmlFor={id}>{spec.label}</label>
      {spec.type === 'select' ? (
        <select {...shared} defaultValue={typeof defaultValue === 'string' ? defaultValue : undefined}>
          {(options ?? (spec.options ?? []).map((value) => ({ value, label: value }))).map((option) => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
        </select>
      ) : (
        <input {...shared} type={spec.type === 'datetime' ? 'datetime-local' : spec.type === 'number' ? 'number' : spec.type === 'url' ? 'url' : 'text'} defaultValue={typeof defaultValue === 'string' ? defaultValue : undefined} />
      )}
    </>
  );
}

/** The form values of a submitted form: strings, and `true`/`false` for checkboxes. */
function valuesOf(form: HTMLFormElement, specs: readonly FieldSpec[]): Record<string, string | boolean> {
  const data = new FormData(form);
  const values: Record<string, string | boolean> = {};
  for (const spec of specs) values[spec.name] = spec.type === 'checkbox' ? data.get(spec.name) !== null : String(data.get(spec.name) ?? '');
  return values;
}

/**
 * The admin ads client: it reads the overview from `/api/admin/ads` and mutates only through `/api/admin/ads/{entity}` (create)
 * and `/api/admin/ads/{entity}/{id}` (change). Nothing administrative is rendered by the server; a non-2xx answer shows a fixed
 * message, never the response body. Only MUTABLE fields have inputs; there is no delete, no campaign–slot control and no control
 * that changes the ads switch.
 */
export function AdsAdmin() {
  const [view, setView] = useState<OverviewView | null>(null);
  const [outcome, setOutcome] = useState<AdsOutcome | null>(null);
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState<string | null>(null);

  const load = useCallback(async (): Promise<void> => {
    try {
      const response = await fetch(OVERVIEW_URL, { credentials: 'same-origin', cache: 'no-store' });
      if (response.ok) setView(((await response.json()) as { data: OverviewView }).data);
      else {
        setView(null);
        leaveIfSignedOut(response.status);
        setOutcome(outcomeOf(response.status));
      }
    } catch {
      setOutcome('error');
    }
  }, []);

  useEffect(() => {
    // Initial load: the fetch runs after mount and every state update happens after an await.
    const controller = new AbortController();
    fetch(OVERVIEW_URL, { credentials: 'same-origin', cache: 'no-store', signal: controller.signal })
      .then(async (response) => {
        if (response.ok) setView(((await response.json()) as { data: OverviewView }).data);
        else {
          leaveIfSignedOut(response.status);
          setOutcome(outcomeOf(response.status));
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) setOutcome('error');
      });
    return () => controller.abort();
  }, []);

  async function send(url: string, request: RequestInit, onDone?: () => void): Promise<void> {
    setBusy(true);
    try {
      const response = await fetch(url, request);
      leaveIfSignedOut(response.status);
      setOutcome(outcomeOf(response.status));
      if (response.ok) {
        onDone?.();
        await load();
      }
    } catch {
      setOutcome('error');
    } finally {
      setBusy(false);
    }
  }

  function create(entity: EntityKey, event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    const form = event.currentTarget;
    void send(createUrl(entity), createRequest(entity, valuesOf(form, CREATE_FIELDS[entity])), () => form.reset());
  }

  function edit(entity: EntityKey, id: string, event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    void send(updateUrl(entity, id), editRequest(entity, valuesOf(event.currentTarget, EDIT_FIELDS[entity])), () => setEditing(null));
  }

  const parentOptions = (entity: EntityKey): { value: string; label: string }[] =>
    view === null ? [] : entity === 'campaigns' ? view.advertisers.map((row) => ({ value: row.id, label: row.name })) : view.campaigns.map((row) => ({ value: row.id, label: row.name }));

  return (
    <div className="admin-ads__panel">
      <p className="admin-ads__status" role="status" aria-live="polite">
        {outcome === null ? '' : MESSAGES[outcome]}
      </p>
      {view !== null && (
        <>
          <p>
            Anuncios habilitados (solo lectura): {view.settings.adsEnabled ? 'sí' : 'no'} · Referencia de aprobación presente: {view.settings.gateReferencePresent ? 'sí' : 'no'}
          </p>
          <p className="admin-ads__note">La activación de la publicidad está sujeta a la Commercial/Provider-Policy Gate; no se puede activar desde esta página.</p>
          {ENTITY_KEYS.map((entity) => (
            <section key={entity}>
              <h2 className="admin-ads__subtitle">{TITLES[entity]}</h2>
              <ul className="admin-ads__list">
                {rowsOf(entity, view).map((row) => (
                  <li key={row.id}>
                    {row.summary} <strong>({row.state})</strong>
                    <button className="admin-ads__button" type="button" disabled={busy} onClick={() => void send(updateUrl(entity, row.id), lifecycleRequest(entity, !row.on))}>
                      {row.on ? 'Desactivar' : row.state === 'DRAFT' ? 'Activar' : 'Reactivar'}
                    </button>
                    <button className="admin-ads__button" type="button" disabled={busy} onClick={() => setEditing(editing === row.id ? null : row.id)}>
                      Editar
                    </button>
                    {editing === row.id && (
                      <form className="admin-ads__form" onSubmit={(event) => edit(entity, row.id, event)}>
                        {EDIT_FIELDS[entity]
                          .filter((spec) => !(entity === 'creatives' && spec.name === 'imageUrl' && row.kind !== 'IMAGE'))
                          .map((spec) => (
                            <Field key={spec.name} spec={spec} id={`edit-${row.id}-${spec.name}`} defaultValue={row.values[spec.name]} />
                          ))}
                        <button className="admin-ads__button" type="submit" disabled={busy}>
                          Guardar
                        </button>
                      </form>
                    )}
                  </li>
                ))}
              </ul>
              <form className="admin-ads__form" onSubmit={(event) => create(entity, event)}>
                {CREATE_FIELDS[entity].map((spec) => (
                  <Field key={spec.name} spec={spec} id={`new-${entity}-${spec.name}`} options={spec.type === 'select' && spec.options === undefined ? parentOptions(entity) : undefined} />
                ))}
                <button className="admin-ads__button" type="submit" disabled={busy}>
                  Crear
                </button>
              </form>
            </section>
          ))}
          <h2 className="admin-ads__subtitle">Resultados por campaña (últimos 30 días UTC)</h2>
          <table className="admin-ads__table">
            <thead>
              <tr>
                <th>Campaña</th>
                <th>Impresiones</th>
                <th>Clics</th>
                <th>CTR</th>
              </tr>
            </thead>
            <tbody>
              {view.report.campaigns.map((entry) => (
                <tr key={entry.campaignId}>
                  <td>{view.campaigns.find((campaign) => campaign.id === entry.campaignId)?.name ?? '—'}</td>
                  <td>{entry.impressions}</td>
                  <td>{entry.clicks}</td>
                  <td>{formatCtr(entry.ctr)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {view.report.campaigns.map((entry) => (
            <details key={entry.campaignId}>
              <summary>{view.campaigns.find((campaign) => campaign.id === entry.campaignId)?.name ?? '—'}: por día</summary>
              <table className="admin-ads__table">
                <thead>
                  <tr>
                    <th>Día (UTC)</th>
                    <th>Impresiones</th>
                    <th>Clics</th>
                    <th>CTR</th>
                  </tr>
                </thead>
                <tbody>
                  {entry.days.map((day) => (
                    <tr key={day.day}>
                      <td>{day.day}</td>
                      <td>{day.impressions}</td>
                      <td>{day.clicks}</td>
                      <td>{formatCtr(day.ctr)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </details>
          ))}
        </>
      )}
    </div>
  );
}
