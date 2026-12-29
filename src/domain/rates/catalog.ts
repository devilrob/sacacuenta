/** Author: Roberto Martin — www.getconnection.us */
import { isQuotableCurrency } from './currencies';
import type { ProviderHealthCategory } from './provider-health';

/**
 * The provider-neutral boundary of an external rate source that announces its own list of currencies and payment instruments.
 * An adapter (`src/server/providers/<name>`) turns the source's format into a `ProviderAnswer`; everything behind this file (storage,
 * synchronization, resolution, calculator) knows only these types, so a new API version or source means a new adapter and nothing else.
 * Pure: no I/O, clock or environment.
 */

/** `OTHER` is a type the adapter does not know: it is listed for the administrator and never used. */
export const INSTRUMENT_KINDS = ['CURRENCY', 'PAYMENT_METHOD', 'CRYPTO', 'OTHER'] as const;
export type InstrumentKind = (typeof INSTRUMENT_KINDS)[number];

/** How the source computed a published value: the median of the offers, or an exponential moving average when there were few. */
export const RATE_CALCULATIONS = ['MEDIAN', 'EMA'] as const;
export type RateCalculation = (typeof RATE_CALCULATIONS)[number];

/** Codes the rate and product tables accept. Any other published code can only be listed. */
const RATE_CODE_PATTERN = /^[A-Z][A-Z0-9]{2,7}$/;

/** Can this instrument ever give a price? Never cryptocurrencies or unknown types: the source does not state clearly what their value means. */
export function isUsableInstrument(kind: InstrumentKind, code: string): boolean {
  return (kind === 'CURRENCY' || kind === 'PAYMENT_METHOD') && RATE_CODE_PATTERN.test(code) && code !== 'CUP';
}

/** One entry of a valid answer. `cupPerUnit` is the published number, unchanged, and is `null` when the instrument is not usable. */
export interface PublishedInstrument {
  readonly code: string;
  readonly name: string;
  readonly kind: InstrumentKind;
  readonly calculation: RateCalculation | null;
  readonly cupPerUnit: string | null;
}

export interface ProviderAnswer {
  /** The time the source gives to the data (UTC ISO-8601). Age is measured from here. */
  readonly observedAt: string;
  /** When the complete answer arrived here. */
  readonly receivedAt: string;
  readonly instruments: readonly PublishedInstrument[];
  /** Codes whose entry was malformed: they ARE published, but this answer gives no value for them. */
  readonly rejectedCodes: readonly string[];
  /** Malformed entries without a readable code: it is then unknown which instrument they were. */
  readonly unidentified: number;
  /** Entries the answer carried, of any kind. When absent it is the sum of the three lists above. */
  readonly received?: number;
  /** Entries discarded because their code came more than once, all of them counted. Their codes are in `rejectedCodes`, once each. */
  readonly repeated?: number;
  /** The values are invented: they come from a simulated source. */
  readonly isMock?: boolean;
}

/** The request limits the source reports, exactly as sent; their unit is not interpreted. */
export interface ProviderQuota {
  readonly limit: string | null;
  readonly remaining: string | null;
  readonly reset: string | null;
  readonly readAt: string;
}

/** The port an adapter implements. Failures are the typed `ProviderError`s of `errors.ts`. */
export interface CurrentRatesProvider {
  readonly id: string;
  readonly apiVersion: string;
  /** Configured as a simulation: every value it gives is invented. */
  readonly simulated?: boolean;
  /** `retries` are extra attempts, only for no answer, timeouts and server errors. */
  fetchCurrent(request: { readonly token: string; readonly retries: number; readonly signal: AbortSignal }): Promise<ProviderAnswer>;
  /** The limits read from the most recent response, or `null`. */
  quota(): ProviderQuota | null;
}

/**
 * Who said something that is stored: the real service, a simulation, or nobody knows, because it was written before the origin was recorded. It is a
 * stored fact, never deduced from the provider configured now. What is `UNKNOWN` is attributed to nobody.
 */
export type Origin = 'PROVIDER' | 'SIMULATION' | 'UNKNOWN';

/** An instrument as it is stored. */
export interface StoredInstrument extends PublishedInstrument {
  /** Was it in the last valid answer? */
  readonly published: boolean;
  /** Is it offered on the public site now? Never while its type is not usable. */
  readonly visible: boolean;
  /** The administrator's last decision, kept whatever the provider does with the instrument; `null` when there has been none. */
  readonly ownerVisible: boolean | null;
  /** The value is simulated. */
  readonly isMock: boolean;
  /** Origin of the value. */
  readonly origin: Origin;
  /** Origin of the last observation that it is not published; `null` while it is. It can differ from the origin of the value. */
  readonly withdrawalOrigin: Origin | null;
  /** First time an administrator offered an instrument outside the built-in list; from then on products may use it. */
  readonly activatedAt: string | null;
  readonly firstSeenAt: string;
  readonly observedAt: string;
  readonly fetchedAt: string;
  readonly unpublishedAt: string | null;
  /** The synchronization whose answer gave this value; `null` when it is older than these identities. */
  readonly syncId: string | null;
}

/** One synchronization. The identity, never the time, says which answer a value belongs to. */
export interface SyncAttempt {
  readonly id: string;
  readonly at: string;
}

/** The wait after a 429, on the server's clock so that it can be stored. */
export interface ProviderWait {
  readonly from: string;
  readonly until: string;
  /** Consecutive 429 answers without a usable time, this one included; 0 when the provider gave one. */
  readonly unknownWaits: number;
}

export interface SyncState {
  /** The synchronization started last. `PENDING` until its result is stored. */
  readonly attempt: (SyncAttempt & { readonly outcome: 'PENDING' | 'SUCCESS' | 'FAILURE'; readonly errorCategory: ProviderHealthCategory | null }) | null;
  /** The synchronization whose values are current, or `null`: after a failure, or when an earlier one never got its result stored. */
  readonly current: SyncAttempt | null;
  readonly wait: ProviderWait | null;
  /** Origin of the last valid answer. */
  readonly answerOrigin: Origin;
  /** Origin of the last answer that could say what is not published: every entry had a readable code. */
  readonly absenceOrigin: Origin;
}

export interface AppliedAnswer {
  readonly changes: readonly { readonly code: string; readonly from: string; readonly to: string }[];
  readonly discovered: readonly string[];
  readonly unpublished: readonly string[];
}

export interface InstrumentRepository {
  list(): readonly StoredInstrument[];
  /**
   * Stores one valid answer atomically: current values, new instruments, the ones no longer published, and a history row for each
   * changed value. `within` runs in the same transaction (an audit row, for example). The values, and only the ones in this answer, become the
   * current ones, under the identity of `attempt` (or a new one), in the same transaction.
   */
  applyAnswer(answer: ProviderAnswer, newId: () => string, within?: () => void, attempt?: SyncAttempt): AppliedAnswer;
  /** `null` before the first attempt. */
  syncState(): SyncState | null;
  /** Written before the request. Current values stay current, unless the attempt before this one never got its result stored. */
  beginSync(attempt: SyncAttempt): void;
  /** Stores that a synchronization failed: no value is current any more. `within` runs in the same transaction. */
  failSync(attempt: SyncAttempt, category: ProviderHealthCategory, wait: ProviderWait | null, within?: () => void): void;
  /** Stores or clears the wait alone: a connection test says nothing about the rates. */
  saveWait(wait: ProviderWait | null): void;
  /** `false` when the code is unknown or not usable, or nothing changed; then nothing is written and `within` does not run. */
  setVisible(code: string, visible: boolean, at: string, within?: () => void): boolean;
}

/** Built-in instruments are offered as soon as they are published; any other waits for the administrator. */
export const isVisibleOnDiscovery = (code: string): boolean => isQuotableCurrency(code);

/**
 * May this stored instrument have a price NOW, from any source? Activation is history; this is the current answer. The built-in currencies are
 * SacaCuenta's own list, so a provider that reclassifies one only takes away its automatic value. Any other code is known only through the
 * provider: while it is announced as a cryptocurrency or an unknown type, not even a manual rate prices it.
 */
export const isEligible = ({ kind, code }: Pick<StoredInstrument, 'kind' | 'code'>): boolean => isUsableInstrument(kind, code) || isQuotableCurrency(code);

/** The administrator's decision or, without one, the default of the code. Says nothing about eligibility. */
export const isWantedVisible = ({ ownerVisible, code }: Pick<StoredInstrument, 'ownerVisible' | 'code'>): boolean => ownerVisible ?? isVisibleOnDiscovery(code);
