'use client';
/** Author: Roberto Martin — www.getconnection.us */
import { useEffect, useRef, type ReactNode } from 'react';

/** The few pieces that the screens of the panel share. */

const FAILED = 'No se pudo cargar esta información. Inténtalo de nuevo.';

/** Before the first reading, or when it failed. */
export function Waiting({ failed, retry }: { failed: boolean; retry: () => Promise<void> }) {
  if (!failed) return <p role="status">Cargando…</p>;
  return (
    <div className="notice notice--bad" role="alert">
      <p className="notice__message">{FAILED}</p>
      <button className="button admin-gap" type="button" onClick={() => void retry()}>
        Reintentar
      </button>
    </div>
  );
}

/** What is on the screen is from before: the last reading failed. */
export function Outdated({ failed }: { failed: boolean }) {
  return <div role="status">{failed ? <p className="notice notice--warn">No se pudo actualizar. Lo que ves es de la última lectura.</p> : null}</div>;
}

export type Row = readonly [name: ReactNode, value: ReactNode];

export function List({ rows, log = false }: { rows: readonly Row[]; log?: boolean }) {
  return (
    <dl className={`admin-list${log ? ' admin-list--log' : ''}`}>
      {rows.map(([name, value], index) => (
        <div key={index}>
          <dt>{name}</dt>
          <dd>{value}</dd>
        </div>
      ))}
    </dl>
  );
}

export function Facts({ facts }: { facts: readonly { readonly name: string; readonly value: string; readonly more?: string }[] }) {
  return (
    <dl className="admin-facts">
      {facts.map(({ name, value, more }) => (
        <div key={name}>
          <dt>{name}</dt>
          <dd>
            <span className="admin-facts__value">{value}</span>
            {more === undefined ? null : <div className="admin-facts__more">{more}</div>}
          </dd>
        </div>
      ))}
    </dl>
  );
}

export function Panel({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="panel">
      <h2 className="section-title">{title}</h2>
      {children}
    </section>
  );
}

/** The browser's own dialog: it keeps the keyboard inside, closes with Escape and gives the focus back. */
export function Dialog({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const element = dialog.current;
    if (element === null || element.open) return;
    element.showModal();
    element.querySelector<HTMLElement>('[data-first]')?.focus();
  }, []);
  return (
    <dialog ref={dialog} className="admin-dialog" aria-labelledby="titulo-dialogo" onClose={onClose}>
      <h2 className="section-title" id="titulo-dialogo">
        {title}
      </h2>
      {children}
    </dialog>
  );
}
