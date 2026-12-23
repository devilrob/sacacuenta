/** Author: Roberto Martin — www.getconnection.us */
import { emit } from './logger';
import { isRequestId } from './request-id';
import { recordLookup, secretsFromHeaders } from './request-secrets';
import { safeErrorCode } from './redact';

/**
 * Framework request errors (`onRequestError` in `src/instrumentation.ts`, ARC-OBS-1). Next.js hands the hook the request as `{ path, method,
 * headers }` and a context with the router kind and the route template. The record is `request` scope ONLY when the hook received exactly one
 * `X-Request-Id` value of the ARC-API-5 format (the id `src/proxy.ts` established and forwarded). When it did not, nothing is invented,
 * regenerated or copied from the client: the record is a `system` record marked `correlated: false` (U-1). The hook never changes the response.
 *
 * The raw URL is never logged: only the route TEMPLATE the framework matched (`routePath`). The error is logged STRUCTURALLY: a
 * validated `name` and `code` and the stack frames; its `message` and any non-`Error` cause are free-form (framework error text can contain the
 * request's own cookie) and are never emitted. The request's own cookie values and `Authorization` credential, taken from the headers the hook
 * received, are in addition replaced by value inside whatever string remains.
 */
export interface FrameworkRequestInfo {
  readonly path?: string;
  readonly method?: string;
  readonly headers?: Readonly<Record<string, string | string[] | undefined>>;
}

export interface FrameworkErrorContext {
  readonly routerKind?: string;
  readonly routePath?: string;
  readonly routeType?: string;
  readonly renderSource?: string;
}

/** The one valid forwarded request id of the request, or `undefined` (absent, repeated, malformed, case-variant). */
export function observableRequestId(request: FrameworkRequestInfo | undefined): string | undefined {
  const raw = request?.headers?.['x-request-id'];
  return typeof raw === 'string' && isRequestId(raw) ? raw : undefined;
}

export function logFrameworkRequestError(error: unknown, request: FrameworkRequestInfo | undefined, context: FrameworkErrorContext | undefined): void {
  const requestId = observableRequestId(request);
  const fields = {
    method: typeof request?.method === 'string' ? request.method.slice(0, 16) : undefined,
    route: context?.routePath,
    routerKind: context?.routerKind,
    routeType: context?.routeType,
    renderSource: context?.renderSource,
    ...(error instanceof Error ? { name: error.name, code: safeErrorCode((error as { code?: unknown }).code), message: error.message, stack: error.stack, cause: error.cause } : { name: 'NonError' }),
    ...(requestId === undefined ? { correlated: false } : {}),
  };
  const secrets = secretsFromHeaders(recordLookup(request?.headers));
  emit('error', requestId === undefined ? 'framework request error (request id not observable)' : 'framework request error', fields, requestId === undefined ? { secrets } : { requestId, secrets });
}
