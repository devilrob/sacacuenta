/** Author: Roberto Martin — www.getconnection.us */

import {
  ProviderAuthFailed,
  ProviderInvalidResponse,
  ProviderRateLimited,
  ProviderTimeout,
  ProviderUnavailable,
} from '../../../domain/rates/errors';
import { validateRateSet, type RateSet } from '../../../domain/rates/model';
import type { ExchangeRateProvider, GetRatesContext, RateProviderKind } from '../../../domain/rates/provider';
import { ELTOQUE_DEFAULT_BASE_URL } from '../../config/eltoque';
import { ELTOQUE_MAPPED_CODES, parseEltoqueBody, toQuotes, type EltoqueMappedCode } from './schema';

/**
 * elTOQUE provider (`GET {base}/v1/trmi`, contract).
 *
 * - Transport is the injected `fetch`; the module never touches the global one and makes no call by itself (E-TEST-1/2).
 * - The credential is sent only here, server-side, as `Authorization: Bearer <token>`. It is held in a private field, never
 *   logged, never copied into an error, and redirects are not followed (`redirect: 'manual'`), so it cannot be forwarded.
 * - Failures are the typed ARC-RATE-10 errors with constant messages; no upstream byte and no credential reaches a message.
 * - Retries (bounded, exponential with full jitter) happen only for timeouts and 5xx. 401/403/422 are never retried and are
 *   `ProviderAuthFailed`; 429 is never retried and surfaces `ProviderRateLimited` with the `Retry-After` seconds.
 * - There is no fallback to another provider (the rate service owns chain composition).
 */

const ENDPOINT_PATH = '/v1/trmi';
const DEFAULTS = Object.freeze({ timeoutMs: 5000, maxRetries: 2, backoffBaseMs: 200, backoffMaxMs: 2000, maxBodyBytes: 1_048_576 });
/** Largest `Retry-After` (seconds) taken at face value: one year. A larger or malformed value is reported as "unknown". */
const MAX_RETRY_AFTER_SECONDS = 31_536_000;
/** Sanity bound upper limit: a change bound above 1000 % is not a bound. */
const MAX_CHANGE_PERCENT = 1000;

export interface EltoqueProviderOptions {
  /** Bearer credential (runtime secret). Validated for shape only; never echoed. */
  readonly apiToken: string;
  /** Injected transport. Required: there is no default to the global `fetch`. */
  readonly fetch: typeof fetch;
  /** Absolute https base URL; defaults to the contract host. */
  readonly baseUrl?: string;
  /** Per-attempt timeout in milliseconds, covering the response headers and the body. */
  readonly timeoutMs?: number;
  /** Extra attempts after the first, only for timeouts and 5xx. */
  readonly maxRetries?: number;
  readonly backoffBaseMs?: number;
  readonly backoffMaxMs?: number;
  /** Injected randomness in [0, 1) for the jitter. */
  readonly random?: () => number;
  /** Injected wait between attempts. Defaults to a `setTimeout`-based wait that honors the abort signal. */
  readonly sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  readonly maxBodyBytes?: number;
  /**
   * Injected clock, read once when the complete `200` body has been received and before it is validated: that instant is
   * `fetchedAt`. When omitted, `fetchedAt` is the caller's `context.now`.
   */
  readonly clock?: () => Date;
  /**
   * Optional sanity bound against the previous ACCEPTED value of the same currency held in memory, as a whole percentage
   * (`50` rejects a move larger than 50 %). Disabled when omitted. The comparison is exact (BigInt over decimal strings).
   */
  readonly maxChangePercent?: number;
}

/**
 * Mapped codes elTOQUE no longer publishes: its documentation says it stopped publishing MLC, although the legacy
 * v1 answer still carries a number for it. The value is validated like any other (a malformed one still rejects the answer) and is
 * then dropped, so it is never quoted as a current provider rate. Manual rates for these codes do not pass through here.
 */
const DISCONTINUED_CODES: ReadonlySet<EltoqueMappedCode> = new Set<EltoqueMappedCode>(['MLC']);

class RetryableUnavailable extends ProviderUnavailable {}

/** A parsed `200` body and the instant its last byte was received (`undefined` without an injected clock). */
interface ReceivedBody {
  readonly body: unknown;
  readonly receivedAt: Date | undefined;
}

/** Releases an unread body without waiting for it: the outcome never depends on the connection teardown. */
function discard(response: Response): void {
  void response.body?.cancel().catch(() => undefined);
}

function positiveInteger(name: string, value: number, max: number): number {
  if (!Number.isInteger(value) || value < 1 || value > max) throw new TypeError(`elTOQUE provider option ${name} is out of range`);
  return value;
}

function checkedBaseUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new TypeError('elTOQUE provider base URL is invalid');
  }
  if (url.protocol !== 'https:' || url.username !== '' || url.password !== '' || raw.includes('?') || raw.includes('#')) {
    throw new TypeError('elTOQUE provider base URL must be an https URL without userinfo, query or fragment');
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

/** `Retry-After` as delta-seconds (digits only). HTTP-date and anything else is "unknown" (`undefined`), never guessed. */
export function parseRetryAfter(header: string | null): number | undefined {
  if (header === null || !/^[0-9]{1,9}$/.test(header)) return undefined;
  const seconds = Number(header);
  return seconds <= MAX_RETRY_AFTER_SECONDS ? seconds : undefined;
}

/** Decimal string (ARC-NUM-3, already validated) as an integer count of millionths, for exact comparisons. */
function scaled(decimal: string): bigint {
  const [whole = '0', fraction = ''] = decimal.split('.');
  return BigInt(whole) * 1_000_000n + BigInt(fraction.padEnd(6, '0'));
}

export class ElToqueRateProvider implements ExchangeRateProvider {
  readonly id = 'eltoque-rate-provider';
  readonly kind: RateProviderKind = 'eltoque';
  readonly #token: string;
  readonly #fetch: typeof fetch;
  readonly #url: string;
  readonly #timeoutMs: number;
  readonly #maxRetries: number;
  readonly #backoffBaseMs: number;
  readonly #backoffMaxMs: number;
  readonly #random: () => number;
  readonly #sleep: (ms: number, signal: AbortSignal) => Promise<void>;
  readonly #maxBodyBytes: number;
  readonly #clock: (() => Date) | undefined;
  readonly #maxChangePercent: number | undefined;
  readonly #previous = new Map<EltoqueMappedCode, bigint>();

  constructor(options: EltoqueProviderOptions) {
    if (typeof options.apiToken !== 'string' || options.apiToken === '' || /[\s\u0000-\u001f\u007f]/u.test(options.apiToken)) {
      throw new TypeError('elTOQUE provider requires a non-empty API token without whitespace or control characters');
    }
    if (typeof options.fetch !== 'function') throw new TypeError('elTOQUE provider requires an injected fetch');
    this.#token = options.apiToken;
    this.#fetch = options.fetch;
    this.#url = `${checkedBaseUrl(options.baseUrl ?? ELTOQUE_DEFAULT_BASE_URL)}${ENDPOINT_PATH}`;
    this.#timeoutMs = positiveInteger('timeoutMs', options.timeoutMs ?? DEFAULTS.timeoutMs, 600_000);
    const retries = options.maxRetries ?? DEFAULTS.maxRetries;
    if (!Number.isInteger(retries) || retries < 0 || retries > 5) throw new TypeError('elTOQUE provider option maxRetries is out of range');
    this.#maxRetries = retries;
    this.#backoffBaseMs = positiveInteger('backoffBaseMs', options.backoffBaseMs ?? DEFAULTS.backoffBaseMs, 60_000);
    this.#backoffMaxMs = positiveInteger('backoffMaxMs', options.backoffMaxMs ?? DEFAULTS.backoffMaxMs, 600_000);
    this.#random = options.random ?? Math.random;
    this.#sleep = options.sleep ?? defaultSleep;
    this.#maxBodyBytes = positiveInteger('maxBodyBytes', options.maxBodyBytes ?? DEFAULTS.maxBodyBytes, 16_777_216);
    this.#clock = options.clock;
    this.#maxChangePercent = options.maxChangePercent === undefined ? undefined : positiveInteger('maxChangePercent', options.maxChangePercent, MAX_CHANGE_PERCENT);
  }

  async getRates(context: GetRatesContext): Promise<RateSet> {
    let lastFailure: ProviderTimeout | RetryableUnavailable | undefined;
    for (let attempt = 0; attempt <= this.#maxRetries; attempt += 1) {
      if (attempt > 0) {
        const ceiling = Math.min(this.#backoffMaxMs, this.#backoffBaseMs * 2 ** (attempt - 1));
        await this.#sleep(Math.floor(this.#random() * ceiling), context.signal);
      }
      try {
        const { body, receivedAt } = await this.#attempt(context.signal);
        return this.#normalize(body, receivedAt ?? context.now);
      } catch (error) {
        if (error instanceof ProviderTimeout || error instanceof RetryableUnavailable) {
          lastFailure = error;
          continue;
        }
        throw error;
      }
    }
    throw lastFailure instanceof ProviderTimeout ? new ProviderTimeout() : new ProviderUnavailable();
  }

  /** One HTTP attempt: returns the parsed JSON body of a 200 and its receipt instant, or throws the typed failure for everything else. */
  async #attempt(callerSignal: AbortSignal): Promise<ReceivedBody> {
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
      let response: Response;
      try {
        response = await this.#fetch(this.#url, {
          method: 'GET',
          headers: { Authorization: `Bearer ${this.#token}`, Accept: 'application/json' },
          redirect: 'manual',
          cache: 'no-store',
          signal: controller.signal,
        });
      } catch {
        if (timedOut) throw new ProviderTimeout();
        throw new ProviderUnavailable();
      }
      return await this.#interpret(response, () => timedOut);
    } finally {
      clearTimeout(timer);
      callerSignal.removeEventListener('abort', onCallerAbort);
    }
  }

  async #interpret(response: Response, timedOut: () => boolean): Promise<ReceivedBody> {
    const { status } = response;
    if (status === 200) {
      let text: string;
      try {
        text = await this.#readBody(response);
      } catch (error) {
        if (error instanceof ProviderInvalidResponse) throw error;
        if (timedOut()) throw new ProviderTimeout();
        throw new ProviderUnavailable();
      }
      const receivedAt = this.#clock?.();
      try {
        return { body: JSON.parse(text) as unknown, receivedAt };
      } catch {
        throw new ProviderInvalidResponse();
      }
    }
    discard(response);
    if (status === 429) throw new ProviderRateLimited(parseRetryAfter(response.headers.get('Retry-After')));
    if (status === 401 || status === 403 || status === 422) throw new ProviderAuthFailed();
    if (status >= 500 && status <= 599) throw new RetryableUnavailable();
    throw new ProviderInvalidResponse();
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

  #normalize(body: unknown, fetchedAt: Date): RateSet {
    const { observedAt, rates } = parseEltoqueBody(body, fetchedAt);
    const snapshot = { observedAt, rates: new Map([...rates].filter(([code]) => !DISCONTINUED_CODES.has(code))) };
    if (snapshot.rates.size === 0) throw new ProviderInvalidResponse();
    const bound = this.#maxChangePercent;
    if (bound !== undefined) {
      for (const code of ELTOQUE_MAPPED_CODES) {
        const next = snapshot.rates.get(code);
        const previous = this.#previous.get(code);
        if (next === undefined || previous === undefined) continue;
        const delta = scaled(next) > previous ? scaled(next) - previous : previous - scaled(next);
        if (delta * 100n > previous * BigInt(bound)) throw new ProviderInvalidResponse();
      }
    }
    const rateSet = validateRateSet({ quotes: toQuotes(snapshot, fetchedAt) });
    for (const [code, value] of snapshot.rates) this.#previous.set(code, scaled(value));
    return rateSet;
  }
}
