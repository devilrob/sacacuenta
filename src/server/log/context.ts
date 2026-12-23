/** Author: Roberto Martin — www.getconnection.us */
import { AsyncLocalStorage } from 'node:async_hooks';
import type { IdSource } from './request-id';

/**
 * The request context: ONE `AsyncLocalStorage` store per request, entered with `run` by the shared route wrapper and by nothing else. There
 * is no module-level mutable "current id": the store lives only for the duration of the call it wraps, follows `await`, promise chains,
 * `Promise.all` and timers started inside it, and does not exist outside it (startup, migrations, preflight, scripts, plain unit tests -> `system`).
 *
 * The storage object is kept on `globalThis` under a registered symbol so that two copies of this module in different server chunks still share
 * one storage (the same pattern as the ephemeral cookie secret in `config/runtime.ts`).
 */
export interface RequestContext {
  readonly requestId: string;
  readonly idSource: IdSource;
  /** Secret values taken from THIS request (cookie values, the `Authorization` credential), redacted from every string logged within it. */
  readonly secrets: readonly string[];
}

const KEY = Symbol.for('sacacuenta.requestContext');

function storage(): AsyncLocalStorage<RequestContext> {
  const holder = globalThis as unknown as Record<symbol, AsyncLocalStorage<RequestContext> | undefined>;
  return (holder[KEY] ??= new AsyncLocalStorage<RequestContext>());
}

export function runWithRequestContext<T>(context: RequestContext, fn: () => T): T {
  return storage().run(context, fn);
}

export function currentRequestContext(): RequestContext | undefined {
  return storage().getStore();
}

/** The id of the request being served, or `undefined` outside any request context. */
export function currentRequestId(): string | undefined {
  return storage().getStore()?.requestId;
}
