/** Author: Roberto Martin — www.getconnection.us */
import { createHash } from 'node:crypto';
import type { AppliedAnswer, CurrentRatesProvider, InstrumentRepository, Origin, ProviderAnswer, ProviderQuota, ProviderWait, SyncAttempt, SyncState as StoredSyncState } from '../../domain/rates/catalog';
import { ProviderAuthFailed, ProviderInvalidResponse, ProviderRateLimited } from '../../domain/rates/errors';
import type { ProviderHealthRepository } from '../../domain/rates/provider-health';
import type { EltoqueCredential } from '../config';
import { providerErrorCategory, type ProviderErrorCategory } from './service';

/**
 * Synchronization with the rate provider: when to ask, when not to, and what to do with the answer. One instance per process (`http.ts`).
 *
 * - Automatic: `tick()` runs every few seconds and asks only when a synchronization is due.
 * - The administrator can synchronize now or only test the connection. Each at most once a minute; simultaneous clicks share one request, and
 *   two requests never run at the same time.
 * - After a 429 nobody asks before the time the provider gave, or, without one, 1 minute, doubling up to 30.
 * - After a rejected key the automatic calls stop until the key changes, or a test or manual synchronization works.
 * - Waits inside the process are measured on a monotonic clock, so adjusting the server's clock neither shortens nor stretches them.
 * - The wait of a 429, also one a connection test got, is stored: after a restart the rest of it is respected, by the server's clock and never longer
 *   than the original wait. After a restart, too: a success keeps its interval, unless it came from a simulation and
 *   the real service is configured now, or the other way round; and a synchronization that got a 429 waits at least one; any other
 *   failure is tried at once. The rejected key and the one-minute pause of the buttons live in memory.
 * - A failure never removes or changes a stored rate. It only stops being the current one.
 *
 * Every synchronization has an identity, stored as pending BEFORE anything is sent. Its values, its success and its row in the log are one transaction.
 * So whatever cannot be stored (or a process that ends half way) leaves it pending, and a pending synchronization nobody is waiting for makes no value
 * current. If not even the pending mark can be stored, nothing is sent.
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
  /** Entries in the answer, of any kind, for `OK`. */
  readonly received: number | null;
  /** Accepted: entries with a value that can be used as a rate, for `OK`. Says nothing about their age or whether the site shows them. */
  readonly rates: number | null;
  /** Discarded: every entry that was malformed or whose code came more than once, for `OK`. The rest of `received` was accepted or is of a type that is not used. */
  readonly rejected: number | null;
  /** How many of `rejected` had a code that came more than once. */
  readonly repeated?: number | null;
  /** What a synchronization changed; `null` for a test, which stores no rate. */
  readonly applied: AppliedAnswer | null;
  /** `false`: this outcome is right, but the database refused to store it, so a restart will not know it. */
  readonly recorded: boolean;
}

/** `INTERRUPTED`: the last synchronization did not finish, or its result could not be stored. */
export type SyncState = Exclude<SyncOutcome, 'WAIT'> | 'PENDING' | 'INTERRUPTED';

export interface SyncStatus {
  readonly state: SyncState;
  /** Who did what `state` tells: it may have been stored when another source was configured, or before origins were recorded. */
  readonly stateOrigin: Origin;
  readonly keySource: 'env' | 'file';
  readonly key: EltoqueCredential['status'];
  readonly lastSuccessAt: string | null;
  /** Who gave that answer; `null` without one. */
  readonly lastSuccessOrigin: Origin | null;
  readonly lastFailureAt: string | null;
  /** `null` while nothing is scheduled (no key, or a rejected one). */
  readonly nextSyncAt: string | null;
  readonly intervalSeconds: number;
  readonly quota: ProviderQuota | null;
}

export interface ProviderSync {
  /** The provider is a simulation. */
  readonly simulated: boolean;
  /** Synchronizes if it is due. Never rejects. */
  tick(): Promise<void>;
  /**
   * `within(false)` runs in the transaction that stores the answer this call asked for. When the call joined a synchronization that was already running
   * and it worked, `within(true)` runs once instead, after it: this call changed nothing itself.
   */
  syncNow(within?: (joined: boolean) => void): Promise<SyncResult>;
  testConnection(): Promise<SyncResult>;
  status(): SyncStatus;
  /** Is this process still waiting for the answer of that synchronization? */
  isRunning(attemptId: string): boolean;
}

export interface ProviderSyncDependencies {
  readonly provider: CurrentRatesProvider;
  readonly credential: () => EltoqueCredential;
  readonly instruments: Pick<InstrumentRepository, 'applyAnswer' | 'syncState' | 'beginSync' | 'failSync' | 'saveWait'>;
  readonly health: ProviderHealthRepository;
  readonly clock: { now(): Date };
  /** Milliseconds that only go forward. Default: the process's monotonic clock. */
  readonly monotonic?: () => number;
  readonly newId: () => string;
  readonly intervalSeconds: number;
  readonly random?: () => number;
  /** A failure of our own (the database, for example) that the caller does not get as a rejection. */
  readonly onError?: (error: unknown) => void;
}

const MANUAL_GAP_MS = 60_000;
const UNKNOWN_WAIT_MS = 60_000;
const MAX_UNKNOWN_WAIT_MS = 1_800_000;
/** Between two tries while the database refuses the pending mark, when nothing is sent. */
const STORAGE_RETRY_MS = 60_000;
const AUTOMATIC_RETRIES = 2;

type Kind = 'sync' | 'test';
/** A state and who is behind it. */
type Told = readonly [state: SyncState, origin: Origin];
const plain = (outcome: SyncOutcome, retryInSeconds: number | null = null): SyncResult => ({ outcome, retryInSeconds, received: null, rates: null, rejected: null, applied: null, recorded: true });

export function createProviderSync(deps: ProviderSyncDependencies): ProviderSync {
  const { provider, credential, instruments, health, clock, newId, intervalSeconds, random = Math.random, onError, monotonic = () => performance.now() } = deps;
  const intervalMs = intervalSeconds * 1000;

  const running = new Map<Kind, Promise<SyncResult>>();
  let queue: Promise<unknown> = Promise.resolve();
  const lastManual = new Map<Kind, { readonly at: number; readonly key: string }>();
  // Every instant below is on the monotonic clock.
  let waitUntil: number | null = null;
  let unknownWaits = 0;
  /** Digest of the key the provider rejected, so that a new key is recognized without keeping the old one. */
  let rejectedKey: string | null = null;
  /** Outcome of the last synchronization of this process; before one, the stored log answers. */
  let lastOutcome: SyncOutcome | null = null;
  let nextAt: number | null = null;
  /** The synchronization whose answer is awaited, and what the page said before it started. */
  let awaited: { readonly id: string; readonly before: Told } | null = null;
  let waitLoaded = false;
  /** Who is asked now. What was stored before may have another origin, and keeps it. */
  const own: Exclude<Origin, 'UNKNOWN'> = provider.simulated === true ? 'SIMULATION' : 'PROVIDER';
  let waitOrigin: Origin = own;

  const digest = (key: EltoqueCredential): string => (key.status === 'CONFIGURED' ? createHash('sha256').update(key.token).digest('hex') : key.status);
  const secondsUntil = (at: number): number => Math.max(1, Math.ceil((at - monotonic()) / 1000));

  /** The end of the wait after a 429, or `null`. The first call takes over what is left of the stored one. */
  function waiting(): number | null {
    if (!waitLoaded) {
      const state = instruments.syncState();
      const wait = state?.wait ?? null;
      if (state !== null && wait !== null) {
        const [from, until] = [Date.parse(wait.from), Date.parse(wait.until)];
        // On the server's clock, the only one that survives a restart. If it was moved back, never more than the original wait.
        waitUntil = monotonic() + Math.min(until - clock.now().getTime(), until - from);
        unknownWaits = wait.unknownWaits;
        waitOrigin = state.waitOrigin;
      }
      waitLoaded = true;
    }
    return waitUntil !== null && waitUntil > monotonic() ? waitUntil : null;
  }

  /** The last valid answer came from what is configured now: the success of a simulation says nothing about the real service, nor the other way round. */
  const ownAnswer = (state: StoredSyncState): boolean => state.answerOrigin === own;

  function dueAt(): number {
    if (nextAt === null) {
      const state = instruments.syncState();
      const attempt = state?.attempt ?? null;
      const spaced = (attempt?.outcome === 'SUCCESS' && state?.current != null && ownAnswer(state)) || attempt?.errorCategory === 'ProviderRateLimited' ? attempt : null;
      // Also on the server's clock: never more than one interval, wherever that clock is.
      const remaining = spaced === null ? 0 : Date.parse(spaced.at) + intervalMs - clock.now().getTime();
      nextAt = monotonic() + Math.min(Math.max(remaining, 0), intervalMs);
    }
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
      waitUntil = monotonic() + wait;
      waitOrigin = own;
      return plain('RATE_LIMITED', secondsUntil(waitUntil));
    }
    if (error instanceof ProviderInvalidResponse) return plain(error.reason === 'CLOCK' ? 'CLOCK_SKEW' : 'INVALID_RESPONSE');
    return plain('NO_CONNECTION');
  }

  /** The wait a 429 has just set, as it is stored. */
  function currentWait(): ProviderWait | null {
    if (waitUntil === null) return null;
    const from = clock.now().getTime();
    return { from: new Date(from).toISOString(), until: new Date(from + Math.ceil(Math.max(0, waitUntil - monotonic()))).toISOString(), unknownWaits, origin: waitOrigin };
  }

  /** Runs a write that must not hide what the provider said. `false` when it failed. */
  function stored(write: () => void): boolean {
    try {
      write();
      return true;
    } catch (error) {
      onError?.(error);
      return false;
    }
  }

  const logRow = (attempt: SyncAttempt, errorCategory: ProviderErrorCategory | null): void =>
    health.append({ id: attempt.id, providerId: provider.id, at: attempt.at, outcome: errorCategory === null ? 'SUCCESS' : 'FAILURE', errorCategory, origin: own });

  /**
   * The failure and its row in the log are one transaction. When that is refused, the failure alone is tried once more: it is what decides prices. When
   * that is refused too, the synchronization stays pending in the database, which prices read as "nothing is current".
   */
  function recordFailure(attempt: SyncAttempt, error: unknown, wait: ProviderWait | null): boolean {
    const category = providerErrorCategory(error);
    return stored(() => instruments.failSync(attempt, category, wait, () => logRow(attempt, category))) || stored(() => instruments.failSync(attempt, category, wait));
  }

  async function perform(kind: Kind, retries: number, within?: () => void): Promise<SyncResult> {
    const current = credential();
    if (current.status !== 'CONFIGURED') return plain('NOT_CONFIGURED');
    const limited = waiting();
    if (limited !== null) return plain('RATE_LIMITED', secondsUntil(limited));

    if (kind === 'test') return ask(current, retries, null);
    const attempt: SyncAttempt = { id: newId(), at: clock.now().toISOString(), origin: own };
    const before = storedState();
    try {
      instruments.beginSync(attempt);
    } catch (error) {
      nextAt = monotonic() + STORAGE_RETRY_MS;
      throw error;
    }
    awaited = { id: attempt.id, before };
    try {
      return await ask(current, retries, attempt, within);
    } finally {
      awaited = null;
    }
  }

  /** One question to the provider. `attempt` is the synchronization it belongs to, or `null` for a test. */
  async function ask(current: Extract<EltoqueCredential, { status: 'CONFIGURED' }>, retries: number, attempt: SyncAttempt | null, within?: () => void): Promise<SyncResult> {
    let answer: ProviderAnswer;
    try {
      answer = await provider.fetchCurrent({ token: current.token, retries, signal: new AbortController().signal });
    } catch (error) {
      const result = failed(error, digest(current));
      const wait = result.outcome === 'RATE_LIMITED' ? currentWait() : null;
      if (attempt === null) return { ...result, recorded: wait === null || stored(() => instruments.saveWait(wait)) };
      lastOutcome = result.outcome;
      nextAt = monotonic() + intervalMs * (1 + random() * 0.1);
      return { ...result, recorded: recordFailure(attempt, error, wait) };
    }
    const waited = waitUntil !== null || unknownWaits > 0;
    waitUntil = null;
    unknownWaits = 0;
    rejectedKey = null;
    const received = answer.received ?? answer.instruments.length + answer.rejectedCodes.length + answer.unidentified;
    const result = {
      ...plain('OK'),
      received,
      rates: answer.instruments.filter((instrument) => instrument.cupPerUnit !== null).length,
      // Entries, not codes: one code can come several times.
      rejected: received - answer.instruments.length,
      repeated: answer.repeated ?? 0,
    };
    if (attempt === null) {
      // The next 429 starts again from the shortest wait, also after a restart. The stored wait itself is already over.
      if (waited) stored(() => instruments.saveWait(null));
      // The connection works again: do not make the rates wait for the next cycle.
      const last = instruments.syncState()?.attempt ?? null;
      if (last !== null && last.outcome !== 'SUCCESS') nextAt = monotonic();
      return result;
    }
    nextAt = monotonic() + intervalMs * (1 + random() * 0.1);
    lastOutcome = null;
    const applied = instruments.applyAnswer(
      answer,
      newId,
      () => {
        within?.();
        logRow(attempt, null);
      },
      attempt,
    );
    lastOutcome = 'OK';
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

  /** What the stored state says about the last synchronization, apart from the key and the wait. */
  function storedState(): Told {
    const state = instruments.syncState();
    const attempt = state?.attempt ?? null;
    if (state === null || attempt === null) return ['PENDING', own];
    if (attempt.outcome === 'PENDING') {
      if (awaited?.id === attempt.id) return awaited.before;
      // This process may still know the outcome it could not store.
      return lastOutcome === null || lastOutcome === 'OK' || lastOutcome === 'WAIT' ? ['INTERRUPTED', state.attemptOrigin] : [lastOutcome, own];
    }
    if (attempt.outcome === 'SUCCESS') return ownAnswer(state) ? ['OK', own] : ['PENDING', own];
    if (lastOutcome === 'CLOCK_SKEW') return ['CLOCK_SKEW', own];
    const by = state.attemptOrigin;
    if (attempt.errorCategory === 'ProviderRateLimited') return ['RATE_LIMITED', by];
    // The failure of the other source says nothing about this one, which is asked at once.
    if (by !== 'UNKNOWN' && by !== own) return ['PENDING', own];
    switch (attempt.errorCategory) {
      case 'ProviderInvalidResponse':
        return ['INVALID_RESPONSE', by];
      // The key changed or the server restarted: the next attempt, which follows at once, will tell.
      case 'ProviderAuthFailed':
        return ['PENDING', own];
      default:
        return ['NO_CONNECTION', by];
    }
  }

  async function manual(kind: Kind, within?: (joined: boolean) => void): Promise<SyncResult> {
    const active = running.get(kind);
    if (active !== undefined) {
      return active.then((result) => {
        if (result.outcome === 'OK') within?.(true);
        return result;
      });
    }
    const current = credential();
    if (current.status !== 'CONFIGURED') return plain('NOT_CONFIGURED');
    const limited = waiting();
    if (limited !== null) return plain('RATE_LIMITED', secondsUntil(limited));
    const last = lastManual.get(kind);
    const key = digest(current);
    const elapsed = last === undefined ? MANUAL_GAP_MS : monotonic() - last.at;
    // Someone who has just changed the key can try it at once.
    if (last?.key === key && elapsed < MANUAL_GAP_MS) return plain('WAIT', secondsUntil(last.at + MANUAL_GAP_MS));
    lastManual.set(kind, { at: monotonic(), key });
    return run(kind, 0, () => within?.(false));
  }

  return {
    simulated: provider.simulated ?? false,
    async tick() {
      try {
        const current = credential();
        if (current.status !== 'CONFIGURED' || digest(current) === rejectedKey || waiting() !== null) return;
        // A new key after a rejected one is tried at once.
        if (rejectedKey === null && dueAt() > monotonic()) return;
        await run('sync', AUTOMATIC_RETRIES);
      } catch (error) {
        onError?.(error);
      }
    },
    syncNow: (within) => manual('sync', within),
    testConnection: () => manual('test'),
    isRunning: (attemptId) => awaited?.id === attemptId,
    status() {
      const current = credential();
      const { lastSuccess, lastFailure } = health.summary(provider.id);
      const stored = instruments.syncState();
      const attempt = stored?.attempt ?? null;
      const limited = waiting();
      const rejected = rejectedKey !== null && digest(current) === rejectedKey;
      const configured = current.status === 'CONFIGURED';
      const [state, stateOrigin]: Told = !configured ? ['NOT_CONFIGURED', own] : rejected ? ['AUTH_REJECTED', own] : limited !== null ? ['RATE_LIMITED', waitOrigin] : storedState();
      const [lastSuccessAt, lastSuccessOrigin]: readonly [string | null, Origin | null] = attempt?.outcome === 'SUCCESS' ? [attempt.at, stored?.answerOrigin ?? 'UNKNOWN'] : lastSuccess === null ? [null, null] : [lastSuccess.at, lastSuccess.origin ?? 'UNKNOWN'];
      return {
        state,
        stateOrigin,
        keySource: current.source,
        key: current.status,
        lastSuccessAt,
        lastSuccessOrigin,
        lastFailureAt: attempt?.outcome === 'FAILURE' ? attempt.at : (lastFailure?.at ?? null),
        nextSyncAt: !configured || rejected ? null : new Date(clock.now().getTime() + Math.max(rejectedKey === null ? dueAt() : 0, limited ?? 0, monotonic()) - monotonic()).toISOString(),
        intervalSeconds,
        quota: provider.quota(),
      };
    },
  };
}
