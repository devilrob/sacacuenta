/** Author: Roberto Martin — www.getconnection.us */

import type { CurrentRatesProvider, ProviderAnswer, ProviderQuota } from '../../../domain/rates/catalog';
import { ProviderAuthFailed, ProviderInvalidResponse, ProviderRateLimited, ProviderTimeout, ProviderUnavailable } from '../../../domain/rates/errors';
import { ELTOQUE_DEFAULT_BASE_URL } from '../../config/eltoque';
import { credentialDetector, readAnswerText } from './json';
import { parseCurrentRates } from './schema';

/**
 * Transport of the official elTOQUE API v2 (`GET {base}/v2/tasas`). It makes one request when asked and decides nothing else: schedule,
 * waits after a limit and storage belong to the synchronization service.
 *
 * - The key travels only here, as `Authorization: Bearer <key>`. It is a parameter of each call, never stored, logged or copied into an
 *   error, and redirects are not followed, so it cannot be forwarded. An answer that repeats it, even a successful one, is refused (`json.ts`).
 *   Every header whose value goes further than this file (`Retry-After` and the three `X-RateLimit-*`) is read only through `safeHeader`, which
 *   drops one that carries the key BEFORE it is interpreted: as a number it would no longer be recognized. `Content-Length` is only compared here.
 * - Failures are the typed provider errors with constant messages; no upstream text reaches them.
 * - Retries (exponential, with jitter) only for no answer, timeouts and 5xx. Never for 401/403/422 (key) or 429 (limit).
 */

const ENDPOINT_PATH = '/v2/tasas';
const DEFAULTS = Object.freeze({ timeoutMs: 5000, backoffBaseMs: 500, backoffMaxMs: 4000, maxBodyBytes: 1_048_576 });
/** About 31 years: only keeps the arithmetic safe. The provider documents whole seconds without a maximum. */
const MAX_RETRY_AFTER_SECONDS = 999_999_999;
const QUOTA_VALUE = /^-?[0-9]{1,12}$/;

export interface EltoqueClientOptions {
  /** Injected transport. Required: there is no default to the global `fetch`. */
  readonly fetch: typeof fetch;
  /** Absolute https base URL; defaults to the documented host. */
  readonly baseUrl?: string;
  /** The base URL is a simulated API: every answer is marked as invented data. */
  readonly simulated?: boolean;
  /** Per-attempt timeout, covering the headers and the body. */
  readonly timeoutMs?: number;
  readonly backoffBaseMs?: number;
  readonly backoffMaxMs?: number;
  readonly maxBodyBytes?: number;
  readonly random?: () => number;
  readonly sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  /** Read once the complete body has arrived: a slow answer must not look dated in the future. */
  readonly clock?: () => Date;
}

/** No answer or a 5xx: the only failures, with timeouts, that are tried again. */
class RetryableUnavailable extends ProviderUnavailable {}

/** Releases an unread body without waiting for it. */
function discard(response: Response): void {
  void response.body?.cancel().catch(() => undefined);
}

function positiveInteger(name: string, value: number, max: number): number {
  if (!Number.isInteger(value) || value < 1 || value > max) throw new TypeError(`elTOQUE client option ${name} is out of range`);
  return value;
}

function checkedBaseUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new TypeError('elTOQUE base URL is invalid');
  }
  if (url.protocol !== 'https:' || url.username !== '' || url.password !== '' || raw.includes('?') || raw.includes('#')) {
    throw new TypeError('elTOQUE base URL must be an https URL without userinfo, query or fragment');
  }
  return raw.replace(/\/+$/, '');
}

const defaultSleep = (ms: number, signal: AbortSignal): Promise<void> =>
  new Promise((resolve, reject) => {
    if (signal.aborted) return reject(new ProviderUnavailable());
    const done = (): void => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    };
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new ProviderUnavailable());
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });

/** A header of the provider, or `null` when it is missing or carries the credential. */
function safeHeader(headers: Headers, name: string, carriesCredential: (text: string) => boolean): string | null {
  const value = headers.get(name);
  return value === null || carriesCredential(value) ? null : value;
}

/**
 * `Retry-After` in whole seconds, respected whatever its length. Zero, a negative number, a date or anything else is "unknown" (`undefined`), never guessed:
 * this provider has been seen sending negative values.
 */
export function parseRetryAfter(header: string | null): number | undefined {
  if (header === null || !/^[0-9]+$/.test(header) || Number(header) === 0) return undefined;
  return Math.min(Number(header), MAX_RETRY_AFTER_SECONDS);
}

export class EltoqueClient implements CurrentRatesProvider {
  readonly id = 'eltoque-v2';
  readonly apiVersion = 'v2';
  readonly #simulated: boolean;
  readonly #fetch: typeof fetch;
  readonly #url: string;
  readonly #timeoutMs: number;
  readonly #backoffBaseMs: number;
  readonly #backoffMaxMs: number;
  readonly #maxBodyBytes: number;
  readonly #random: () => number;
  readonly #sleep: (ms: number, signal: AbortSignal) => Promise<void>;
  readonly #clock: () => Date;
  #quota: ProviderQuota | null = null;

  constructor(options: EltoqueClientOptions) {
    if (typeof options.fetch !== 'function') throw new TypeError('elTOQUE client requires an injected fetch');
    this.#fetch = options.fetch;
    this.#simulated = options.simulated ?? false;
    this.#url = `${checkedBaseUrl(options.baseUrl ?? ELTOQUE_DEFAULT_BASE_URL)}${ENDPOINT_PATH}`;
    this.#timeoutMs = positiveInteger('timeoutMs', options.timeoutMs ?? DEFAULTS.timeoutMs, 60_000);
    this.#backoffBaseMs = positiveInteger('backoffBaseMs', options.backoffBaseMs ?? DEFAULTS.backoffBaseMs, 60_000);
    this.#backoffMaxMs = positiveInteger('backoffMaxMs', options.backoffMaxMs ?? DEFAULTS.backoffMaxMs, 60_000);
    this.#maxBodyBytes = positiveInteger('maxBodyBytes', options.maxBodyBytes ?? DEFAULTS.maxBodyBytes, 16_777_216);
    this.#random = options.random ?? Math.random;
    this.#sleep = options.sleep ?? defaultSleep;
    this.#clock = options.clock ?? (() => new Date());
  }

  get simulated(): boolean {
    return this.#simulated;
  }

  quota(): ProviderQuota | null {
    return this.#quota;
  }

  async fetchCurrent({ token, retries, signal }: { readonly token: string; readonly retries: number; readonly signal: AbortSignal }): Promise<ProviderAnswer> {
    if (token === '' || /[\s\p{Cc}]/u.test(token)) throw new ProviderAuthFailed();
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await this.#attempt(token, signal);
      } catch (error) {
        const retryable = error instanceof ProviderTimeout || error instanceof RetryableUnavailable;
        if (!retryable || attempt >= retries || signal.aborted) throw error;
        // Half fixed, half random: the wait always grows, and many installations never retry at the same moment.
        const ceiling = Math.min(this.#backoffMaxMs, this.#backoffBaseMs * 2 ** attempt);
        await this.#sleep(Math.floor((ceiling / 2) * (1 + this.#random())), signal);
      }
    }
  }

  async #attempt(token: string, callerSignal: AbortSignal): Promise<ProviderAnswer> {
    if (callerSignal.aborted) throw new ProviderUnavailable();
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, this.#timeoutMs);
    const onCallerAbort = (): void => controller.abort();
    callerSignal.addEventListener('abort', onCallerAbort, { once: true });
    try {
      const response = await this.#fetch(this.#url, {
        method: 'GET',
        headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
        redirect: 'manual',
        cache: 'no-store',
        signal: controller.signal,
      });
      return await this.#interpret(response, credentialDetector(token));
    } catch (error) {
      if (error instanceof ProviderUnavailable || error instanceof ProviderInvalidResponse || error instanceof ProviderAuthFailed || error instanceof ProviderRateLimited) throw error;
      if (timedOut) throw new ProviderTimeout();
      throw new RetryableUnavailable();
    } finally {
      clearTimeout(timer);
      callerSignal.removeEventListener('abort', onCallerAbort);
    }
  }

  async #interpret(response: Response, carriesCredential: (text: string) => boolean): Promise<ProviderAnswer> {
    this.#readQuota(response.headers, carriesCredential);
    const { status } = response;
    if (status === 200) {
      const text = await this.#readBody(response);
      const receivedAt = this.#clock();
      const answer = parseCurrentRates(readAnswerText(text, carriesCredential), receivedAt);
      // Once more on what was understood: writing a number out in full (`1.5e3`) can show digits the text did not.
      if (answer.instruments.some(({ cupPerUnit }) => cupPerUnit !== null && carriesCredential(cupPerUnit))) throw new ProviderInvalidResponse();
      return this.#simulated ? { ...answer, isMock: true } : answer;
    }
    discard(response);
    if (status === 429) throw new ProviderRateLimited(parseRetryAfter(safeHeader(response.headers, 'Retry-After', carriesCredential)));
    if (status === 401 || status === 403 || status === 422) throw new ProviderAuthFailed();
    if (status >= 500 && status <= 599) throw new RetryableUnavailable();
    throw new ProviderInvalidResponse();
  }

  #readQuota(headers: Headers, carriesCredential: (text: string) => boolean): void {
    const read = (name: string): string | null => {
      const value = safeHeader(headers, name, carriesCredential);
      return value !== null && QUOTA_VALUE.test(value) ? value : null;
    };
    const [limit, remaining, reset] = [read('X-RateLimit-Limit'), read('X-RateLimit-Remaining'), read('X-RateLimit-Reset')];
    if (limit !== null || remaining !== null || reset !== null) this.#quota = { limit, remaining, reset, readAt: this.#clock().toISOString() };
  }

  /** Reads the body with a hard byte cap, so an oversized or endless body never fills memory. */
  async #readBody(response: Response): Promise<string> {
    const declared = response.headers.get('Content-Length');
    if (declared !== null && /^[0-9]+$/.test(declared) && Number(declared) > this.#maxBodyBytes) {
      discard(response);
      throw new ProviderInvalidResponse();
    }
    if (response.body === null) return '';
    const reader = response.body.getReader();
    const decoder = new TextDecoder('utf-8', { fatal: true });
    const decode = (run: () => string): string => {
      try {
        return run();
      } catch {
        throw new ProviderInvalidResponse();
      }
    };
    let received = 0;
    let text = '';
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        received += value.byteLength;
        if (received > this.#maxBodyBytes) {
          void reader.cancel().catch(() => undefined);
          throw new ProviderInvalidResponse();
        }
        text += decode(() => decoder.decode(value, { stream: true }));
      }
      text += decode(() => decoder.decode());
    } finally {
      reader.releaseLock();
    }
    return text;
  }
}
