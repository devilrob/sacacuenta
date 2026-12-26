/** Author: Roberto Martin — www.getconnection.us */
import { createHash } from 'node:crypto';
import type { AppliedAnswer, CurrentRatesProvider, InstrumentRepository, ProviderAnswer, ProviderQuota } from '../../domain/rates/catalog';
import { ProviderAuthFailed, ProviderInvalidResponse, ProviderRateLimited } from '../../domain/rates/errors';
import type { ProviderHealthRepository } from '../../domain/rates/provider-health';
import type { EltoqueCredential } from '../config';
import { providerErrorCategory } from './service';

/**
 * Synchronization with the rate provider: when to ask, when not to, and what to do with the answer. One instance per process (`http.ts`).
 *
 * - Automatic: `tick()` runs every few seconds and asks only when a synchronization is due.
 * - The administrator can synchronize now or only test the connection. Each at most once a minute; simultaneous clicks share one request, and
 *   two requests never run at the same time.
 * - After a 429 nobody asks before the time the provider gave, or, without one, 1 minute, doubling up to 30.
 * - After a rejected key the automatic calls stop until the key changes, or a test or manual synchronization works.
 * - A failure never removes or changes a stored rate.
 */

export type SyncOutcome =
  | 'OK'
  /** No usable key on the server. */
  | 'NOT_CONFIGURED'
  | 'AUTH_REJECTED'
  | 'RATE_LIMITED'
  /** Timeout, no network or a server error. */
  | 'NO_CONNECTION'
  | 'INVALID_RESPONSE'
  /** The answer is dated in this server's future: check its clock. */
  | 'CLOCK_SKEW'
  /** Asked again too soon; nothing was sent. */
  | 'WAIT';

export interface SyncResult {
  readonly outcome: SyncOutcome;
  /** For `RATE_LIMITED` and `WAIT`. */
  readonly retryInSeconds: number | null;
  /** Usable rates in the answer, for `OK`. */
  readonly rates: number | null;
  /** Entries the answer carried malformed, for `OK`. */
  readonly rejected: number | null;
  /** What a synchronization changed; `null` for a test, which stores nothing. */
  readonly applied: AppliedAnswer | null;
}

export type SyncState = Exclude<SyncOutcome, 'WAIT'> | 'PENDING';

export interface SyncStatus {
  readonly state: SyncState;
  readonly keySource: 'env' | 'file';
  readonly key: EltoqueCredential['status'];
  readonly lastSuccessAt: string | null;
  readonly lastFailureAt: string | null;
  /** `null` while nothing is scheduled (no key, or a rejected one). */
  readonly nextSyncAt: string | null;
  readonly intervalSeconds: number;
  readonly quota: ProviderQuota | null;
}

export interface ProviderSync {
  /** Synchronizes if it is due. Never rejects. */
  tick(): Promise<void>;
  /** `within` runs in the transaction that stores the answer. */
  syncNow(within?: () => void): Promise<SyncResult>;
  testConnection(): Promise<SyncResult>;
  status(): SyncStatus;
}

export interface ProviderSyncDependencies {
  readonly provider: CurrentRatesProvider;
  readonly credential: () => EltoqueCredential;
  readonly instruments: Pick<InstrumentRepository, 'applyAnswer'>;
  readonly health: ProviderHealthRepository;
  readonly clock: { now(): Date };
  readonly newId: () => string;
  readonly intervalSeconds: number;
  readonly random?: () => number;
  /** A failure of our own (the database, for example) during an automatic run. */
  readonly onError?: (error: unknown) => void;
}

const MANUAL_GAP_MS = 60_000;
const UNKNOWN_WAIT_MS = 60_000;
const MAX_UNKNOWN_WAIT_MS = 1_800_000;
const AUTOMATIC_RETRIES = 2;

type Kind = 'sync' | 'test';
const plain = (outcome: SyncOutcome, retryInSeconds: number | null = null): SyncResult => ({ outcome, retryInSeconds, rates: null, rejected: null, applied: null });

export function createProviderSync(deps: ProviderSyncDependencies): ProviderSync {
  const { provider, credential, instruments, health, clock, newId, intervalSeconds, random = Math.random, onError } = deps;
  const intervalMs = intervalSeconds * 1000;
  const nowMs = (): number => clock.now().getTime();

  const running = new Map<Kind, Promise<SyncResult>>();
  let queue: Promise<unknown> = Promise.resolve();
  const lastManual = new Map<Kind, { readonly at: number; readonly key: string }>();
  let waitUntil: number | null = null;
  let unknownWaits = 0;
  /** Digest of the key the provider rejected, so that a new key is recognized without keeping the old one. */
  let rejectedKey: string | null = null;
  /** Outcome of the last synchronization of this process; before one, the stored log answers. */
  let lastOutcome: SyncOutcome | null = null;
  let nextAt: number | null = null;

  const digest = (key: EltoqueCredential): string => (key.status === 'CONFIGURED' ? createHash('sha256').update(key.token).digest('hex') : key.status);
  const secondsUntil = (at: number): number => Math.max(1, Math.ceil((at - nowMs()) / 1000));
  /** A wait set before the server's clock was moved back must not last for days. */
  const waiting = (): number | null => (waitUntil !== null && waitUntil > nowMs() && waitUntil - nowMs() <= 86_400_000 ? waitUntil : null);

  function dueAt(): number {
    if (nextAt === null) {
      // After a restart: respect the interval if the last synchronization worked, and try at once otherwise.
      const { lastSuccess, lastFailure } = health.summary(provider.id);
      const worked = lastSuccess !== null && (lastFailure === null || lastSuccess.at >= lastFailure.at);
      nextAt = worked ? Date.parse(lastSuccess.at) + intervalMs : nowMs();
    }
    // If the server's clock was moved back, wait one interval from now, not until the old date.
    nextAt = Math.min(nextAt, nowMs() + Math.ceil(intervalMs * 1.1));
    return nextAt;
  }

  /** Records what a failure means for the next requests and gives its outcome. */
  function failed(error: unknown, key: string): SyncResult {
    if (error instanceof ProviderAuthFailed) {
      rejectedKey = key;
      return plain('AUTH_REJECTED');
    }
    // Another key was tried and not rejected: from here on the normal schedule applies to it.
    if (rejectedKey !== key) rejectedKey = null;
    if (error instanceof ProviderRateLimited) {
      const wait = error.retryAfter === undefined ? Math.min(UNKNOWN_WAIT_MS * 2 ** unknownWaits, MAX_UNKNOWN_WAIT_MS) : error.retryAfter * 1000;
      unknownWaits = error.retryAfter === undefined ? unknownWaits + 1 : 0;
      waitUntil = nowMs() + wait;
      return plain('RATE_LIMITED', secondsUntil(waitUntil));
    }
    if (error instanceof ProviderInvalidResponse) return plain(error.reason === 'CLOCK' ? 'CLOCK_SKEW' : 'INVALID_RESPONSE');
    return plain('NO_CONNECTION');
  }

  function log(startedAt: Date, error: unknown): void {
    try {
      const category = error === null ? null : providerErrorCategory(error);
      health.append({ id: newId(), providerId: provider.id, at: startedAt.toISOString(), outcome: error === null ? 'SUCCESS' : 'FAILURE', errorCategory: category });
    } catch {
      // Diagnostic data only: failing to write it changes nothing else.
    }
  }

  async function perform(kind: Kind, retries: number, within?: () => void): Promise<SyncResult> {
    const current = credential();
    if (current.status !== 'CONFIGURED') return plain('NOT_CONFIGURED');
    const limited = waiting();
    if (limited !== null) return plain('RATE_LIMITED', secondsUntil(limited));

    const startedAt = clock.now();
    let answer: ProviderAnswer;
    try {
      answer = await provider.fetchCurrent({ token: current.token, retries, signal: new AbortController().signal });
    } catch (error) {
      const result = failed(error, digest(current));
      if (kind === 'sync') {
        lastOutcome = result.outcome;
        nextAt = nowMs() + intervalMs * (1 + random() * 0.1);
        log(startedAt, error);
      }
      return result;
    }
    waitUntil = null;
    unknownWaits = 0;
    rejectedKey = null;
    const result = { ...plain('OK'), rates: answer.instruments.filter((instrument) => instrument.cupPerUnit !== null).length, rejected: answer.rejectedCodes.length + answer.unidentified };
    if (kind === 'test') {
      // The connection works again: do not make the rates wait for the next cycle.
      if (lastOutcome !== null && lastOutcome !== 'OK') nextAt = nowMs();
      return result;
    }
    nextAt = nowMs() + intervalMs * (1 + random() * 0.1);
    const applied = instruments.applyAnswer(answer, newId, within);
    lastOutcome = 'OK';
    log(startedAt, null);
    return { ...result, applied };
  }

  /** Shares a running request of the same kind and waits for one of the other. */
  function run(kind: Kind, retries: number, within?: () => void): Promise<SyncResult> {
    const active = running.get(kind);
    if (active !== undefined) return active;
    const task = queue.then(() => perform(kind, retries, within)).finally(() => running.delete(kind));
    running.set(kind, task);
    queue = task.catch(() => undefined);
    return task;
  }

  function manual(kind: Kind, within?: () => void): Promise<SyncResult> {
    const active = running.get(kind);
    if (active !== undefined) return active;
    const current = credential();
    if (current.status !== 'CONFIGURED') return Promise.resolve(plain('NOT_CONFIGURED'));
    const limited = waiting();
    if (limited !== null) return Promise.resolve(plain('RATE_LIMITED', secondsUntil(limited)));
    const last = lastManual.get(kind);
    const key = digest(current);
    const elapsed = last === undefined ? MANUAL_GAP_MS : nowMs() - last.at;
    // Someone who has just changed the key can try it at once.
    if (last?.key === key && elapsed >= 0 && elapsed < MANUAL_GAP_MS) return Promise.resolve(plain('WAIT', secondsUntil(last.at + MANUAL_GAP_MS)));
    lastManual.set(kind, { at: nowMs(), key });
    return run(kind, 0, within);
  }

  return {
    async tick() {
      try {
        const current = credential();
        if (current.status !== 'CONFIGURED' || digest(current) === rejectedKey || waiting() !== null) return;
        // A new key after a rejected one is tried at once.
        if (rejectedKey === null && nowMs() < dueAt()) return;
        await run('sync', AUTOMATIC_RETRIES);
      } catch (error) {
        onError?.(error);
      }
    },
    syncNow: (within) => manual('sync', within),
    testConnection: () => manual('test'),
    status() {
      const current = credential();
      const { lastSuccess, lastFailure } = health.summary(provider.id);
      const failedLast = lastFailure !== null && (lastSuccess === null || lastFailure.at > lastSuccess.at);
      const limited = waiting();
      const rejected = rejectedKey !== null && digest(current) === rejectedKey;
      const fromLog = (): SyncState => {
        if (!failedLast) return lastSuccess === null ? 'PENDING' : 'OK';
        if (lastOutcome === 'CLOCK_SKEW') return 'CLOCK_SKEW';
        switch (lastFailure.errorCategory) {
          case 'ProviderInvalidResponse':
            return 'INVALID_RESPONSE';
          // The key changed, the wait is over, or the server restarted: the next attempt will tell.
          case 'ProviderAuthFailed':
          case 'ProviderRateLimited':
            return lastSuccess === null ? 'PENDING' : 'OK';
          default:
            return 'NO_CONNECTION';
        }
      };
      const configured = current.status === 'CONFIGURED';
      return {
        state: !configured ? 'NOT_CONFIGURED' : rejected ? 'AUTH_REJECTED' : limited !== null ? 'RATE_LIMITED' : fromLog(),
        keySource: current.source,
        key: current.status,
        lastSuccessAt: lastSuccess?.at ?? null,
        lastFailureAt: lastFailure?.at ?? null,
        nextSyncAt: !configured || rejected ? null : new Date(Math.max(rejectedKey === null ? dueAt() : nowMs(), limited ?? 0, nowMs())).toISOString(),
        intervalSeconds,
        quota: provider.quota(),
      };
    },
  };
}
