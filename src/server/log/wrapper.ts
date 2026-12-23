/** Author: Roberto Martin — www.getconnection.us */
import { runWithRequestContext, type RequestContext } from './context';
import { emit, type LogFields, type LogLevel } from './logger';
import { safeErrorCode } from './redact';
import { secretsFromHeaders } from './request-secrets';
import { ID_SOURCE_HEADER, isRequestId, mintRequestId, parseIdSource, type IdSource } from './request-id';

/**
 * The shared route wrapper. A route file wraps its already exported handlers and changes nothing else: exported method set, `dynamic`,
 * `runtime`, handler arguments (including being called with none) and the response stay as they were. For each call the wrapper
 *   - obtains the request id (the id `src/proxy.ts` forwarded, if it has the ARC-API-5 format; otherwise it mints one, `idSource: wrapper`),
 *   - enters the request context (the only place that does), so every module and every log record of the request shares ONE id,
 *   - measures the duration with a monotonic clock,
 *   - observes the response ACTUALLY returned and emits ONE summary after the response exists.
 * The summary carries the request id, method, the route template (never the raw URL or query), the status as returned, `durationMs` and an
 * `outcome`; never a body, a cookie, `Authorization`, any other header value or a query string. The wrapper never sets or alters a header.
 *
 * An exception escaping a wrapped API handler is logged structurally (validated name and code, stack frames; never its message) and answered with the ARC-API-2/ARC-API-6 `500`
 * envelope carrying the same id and no stack. An exception escaping an operational handler is rethrown unchanged (ARC-API-1).
 */
type Result = Response | Promise<Response>;
type Handler<A extends unknown[], R extends Result> = (...args: A) => R;

function requestOf(args: readonly unknown[]): Request | undefined {
  const first = args[0];
  return typeof first === 'object' && first !== null && 'headers' in first && typeof (first as Request).headers?.get === 'function' ? (first as Request) : undefined;
}

/** Cookie values and the `Authorization` credential of the request: known secrets of THIS request, replaced by value inside every string logged within it. */
function requestSecrets(request: Request | undefined): string[] {
  return request === undefined ? [] : secretsFromHeaders((name) => request.headers.get(name));
}

function contextFor(request: Request | undefined): RequestContext {
  const forwarded = request?.headers.get('x-request-id');
  const secrets = requestSecrets(request);
  if (isRequestId(forwarded)) return { requestId: forwarded, idSource: parseIdSource(request?.headers.get(ID_SOURCE_HEADER)) ?? 'forwarded', secrets };
  return { requestId: mintRequestId(), idSource: 'wrapper' satisfies IdSource, secrets };
}

function outcomeOf(status: number): string {
  if (status >= 500) return 'server_error';
  if (status >= 400) return 'client_error';
  if (status >= 300) return 'redirect';
  return 'success';
}

function levelOf(status: number): LogLevel {
  if (status >= 500) return 'error';
  if (status >= 400) return 'warn';
  return 'info';
}

function internalErrorResponse(requestId: string): Response {
  const body = { error: { code: 'INTERNAL_ERROR', message: 'An unexpected error occurred.', requestId } };
  return new Response(JSON.stringify(body), { status: 500, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Request-Id': requestId } });
}

function errorFields(error: unknown): LogFields {
  // Structural only: the logger omits `message` and any non-`Error` cause and keeps a validated name, code and the stack frames.
  if (error instanceof Error) return { name: error.name, code: safeErrorCode((error as { code?: unknown }).code), message: error.message, stack: error.stack, cause: error.cause };
  return { name: 'NonError' };
}

const now = (): number => performance.now();
const elapsed = (start: number): number => Math.max(0.001, Math.round((now() - start) * 1000) / 1000);

function wrap<A extends unknown[], R extends Result>(method: string, route: string, handler: Handler<A, R>, operational: boolean): Handler<A, R> {
  const wrapped = (...args: A): R => {
    const request = requestOf(args);
    const context = contextFor(request);
    return runWithRequestContext(context, (): R => {
      const start = now();
      const summarize = (status: number | null, durationMs: number, outcome: string): void => {
        const fields: LogFields = { method, route, ...(status === null ? {} : { status }), durationMs, outcome, idSource: context.idSource };
        if (operational) emit('debug', 'request completed', fields);
        else emit(status === null ? 'error' : levelOf(status), 'request completed', fields);
      };
      const failed = (error: unknown): Response => {
        const durationMs = elapsed(start);
        if (operational) {
          summarize(null, durationMs, 'exception');
          throw error;
        }
        emit('error', 'request handler failed', { method, route, ...errorFields(error) });
        summarize(500, durationMs, 'server_error');
        return internalErrorResponse(context.requestId);
      };
      let result: Result;
      try {
        result = handler(...args);
      } catch (error) {
        return failed(error) as R;
      }
      if (result instanceof Promise) {
        return result.then(
          (response) => {
            summarize(response.status, elapsed(start), outcomeOf(response.status));
            return response;
          },
          (error: unknown) => failed(error),
        ) as R;
      }
      summarize(result.status, elapsed(start), outcomeOf(result.status));
      return result as R;
    });
  };
  // The declared arity is part of the handler's contract (a thin route handler that takes no request cannot read one): keep it.
  Object.defineProperty(wrapped, 'length', { value: handler.length });
  return wrapped;
}

/** Wraps one exported API handler. `route` is the matched route template, e.g. `/api/products/[id]`. */
export function observed<A extends unknown[], R extends Result>(method: string, route: string, handler: Handler<A, R>): Handler<A, R> {
  return wrap(method, route, handler, false);
}

/** Wraps one exported operational handler (`/health`, `/ready`, `/version`): debug-level summary, exceptions rethrown unchanged. */
export function observedOperational<A extends unknown[], R extends Result>(method: string, route: string, handler: Handler<A, R>): Handler<A, R> {
  return wrap(method, route, handler, true);
}
