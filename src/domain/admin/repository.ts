/** Author: Roberto Martin — www.getconnection.us */

import type { AdRepository } from '../ads/repository';
import type { ManualRateRepository } from '../rates/manual';

/**
 * The admin-session persistence port (ARC-LAYER-2, ARC-DB-4, ARC-ENT-13 `admin_sessions`) and the
 * append-only admin-audit port (`admin_audit`) with the transaction that makes a session write and its audit row atomic
 * (ARC-ADM-3). The server layer implements it (`src/server/db/admin-session-repository.ts`,
 * `src/server/db/admin-audit-repository.ts`); nothing here performs I/O, reads a clock or makes randomness: every
 * identifier, digest and timestamp is supplied by the caller (ARC-LAYER-1).
 *
 * Timestamps are UTC ISO-8601 strings with milliseconds and `Z` (ARC-DB-5), so equal-format strings compare in time
 * order. `tokenHash` is the lowercase-hex SHA-256 digest of the opaque admin token; the token itself never reaches the port.
 */

/** One stored admin session: exactly the ARC-ENT-13 `admin_sessions` columns. */
export interface AdminSession {
  readonly id: string;
  readonly tokenHash: string;
  readonly createdAt: string;
  /** MUTABLE: the last authenticated use (the idle expiry is measured from here). */
  readonly lastSeenAt: string;
  /** IMMUTABLE absolute expiry. */
  readonly expiresAt: string;
  /** SET-ONCE; `null` while the session is not revoked. */
  readonly revokedAt: string | null;
}

/** What creating a session needs; `lastSeenAt` starts equal to `createdAt` and `revokedAt` starts `null`. */
export interface NewAdminSession {
  readonly id: string;
  readonly tokenHash: string;
  readonly createdAt: string;
  readonly expiresAt: string;
}

/** The session operations; inside a transaction they run on that transaction. */
export interface AdminSessionStore {
  /** Stores a new session. A duplicate id or digest is an error (never a silent overwrite). */
  create(session: NewAdminSession): void;
  /**
   * The live session with this digest, READ ONLY: the same liveness rule as `touchLive`, but nothing is written — the last
   * use is not recorded (safe methods authenticate without changing state, ARC-SEC-8); `null` when there is none.
   */
  findLive(tokenHash: string, now: string, idleSince: string): AdminSession | null;
  /**
   * The live session with this digest, after recording `now` as its last use; `null` when there is none. Live means: not
   * revoked, `expiresAt > now` (absolute expiry) and `lastSeenAt > idleSince` (idle expiry). The check and the update are
   * one atomic step, so an expired or revoked session is never refreshed back to life.
   */
  touchLive(tokenHash: string, now: string, idleSince: string): AdminSession | null;
  /** Sets `revokedAt` once on the session with this digest; `true` iff a not-yet-revoked session was revoked now. */
  revoke(tokenHash: string, revokedAt: string): boolean;
  /** Sets `revokedAt` on every session not yet revoked, except the one with this digest; how many of them had not expired. */
  revokeAll(revokedAt: string, exceptTokenHash?: string): number;
}

/**
 * One `admin_audit` row to append (ARC-ENT-13, ARC-ADM-3). Every field is supplied by the server: `summary` is a
 * fixed server text (≤ 500 characters, no secret or PII) and never interpolates client input; `requestId` is the ARC-API-5
 * request id. No token, digest, password, cookie, body, IP, User-Agent or submitted username belongs here.
 */
export interface NewAdminAuditRecord {
  readonly id: string;
  readonly at: string;
  readonly action: string;
  /** `null` when the event has no target (login, logout, failed login). */
  readonly target: string | null;
  readonly summary: string;
  readonly requestId: string;
}

/** The append-only audit trail: insert only; nothing reads, changes or removes a row through this port. */
export interface AdminAuditRepository {
  append(record: NewAdminAuditRecord): void;
}

/** One written audit row, for reading. `position` is its place in the order of writing. */
export interface AdminAuditEntry {
  readonly position: number;
  readonly at: string;
  readonly action: string;
  readonly target: string | null;
}

/** Reading the trail: the newest first, in pages. */
export interface AdminAuditLog {
  /** At most `limit` rows written before `position` (or the newest ones). */
  recent(limit: number, before?: number): readonly AdminAuditEntry[];
  /** How many times `action` was recorded since an instant. */
  countSince(action: string, since: string): number;
}

/** What a unit of work sees: the session operations and the audit trail, both bound to the same transaction. */
export interface AdminTransaction {
  readonly adminSessions: AdminSessionStore;
  readonly audit: AdminAuditRepository;
}

export interface AdminSessionRepository extends AdminSessionStore {
  /** The live sessions (same rule as `findLive`), the last used first. */
  listLive(now: string, idleSince: string): readonly AdminSession[];
  /** When the newest session was created, live or not; `null` without any. */
  newestCreatedAt(): string | null;
  /**
   * Runs `work` in ONE transaction and returns its result: everything `work` does through `tx` commits together, or — if
   * `work` throws — nothing does and the error is rethrown (ARC-ADM-3: a mutation and its audit row are atomic). Not
   * re-entrant: `work` must not start another transaction. `work` must be synchronous: a Promise or other thenable result is
   * rejected and the transaction rolled back, and `tx` is unusable once the transaction has ended.
   */
  transaction<T>(work: (tx: AdminTransaction) => T): T;
}

/**
 * What a manual-rate unit of work sees (ARC-ADM-3): the manual-rate repository operations and the
 * append-only audit trail, both bound to the SAME transaction. Inside it the manual-rate operations open no transaction of
 * their own.
 */
export interface AdminRatesTransaction {
  readonly manualRates: ManualRateRepository;
  readonly audit: AdminAuditRepository;
}

/**
 * Runs a manual-rate mutation and its audit row as ONE transaction: everything `work` does through `tx` commits together, or —
 * if `work` throws — nothing does and the error is rethrown. Same contract as `AdminSessionRepository.transaction`: not
 * re-entrant, `work` must be synchronous (a Promise or other thenable result is rejected and rolled back), and `tx` is unusable
 * once the transaction has ended.
 */
export interface AdminRatesUnitOfWork {
  transaction<T>(work: (tx: AdminRatesTransaction) => T): T;
}

/**
 * What an ads unit of work sees (ARC-ADM-3): the admin operations of the ads repository — create, get and
 * update of the MUTABLE columns of the four entities, nothing else (no campaign–slot, serving or tracking method) — and the
 * append-only audit trail, both bound to the SAME transaction. Inside it the ad operations open no transaction of their own.
 */
export interface AdminAdsTransaction {
  readonly ads: Pick<
    AdRepository,
    | 'createSlot'
    | 'getSlot'
    | 'updateSlot'
    | 'createAdvertiser'
    | 'getAdvertiser'
    | 'updateAdvertiser'
    | 'createCampaign'
    | 'getCampaign'
    | 'updateCampaign'
    | 'createCreative'
    | 'getCreative'
    | 'updateCreative'
  >;
  readonly audit: AdminAuditRepository;
}

/** Same contract as `AdminRatesUnitOfWork`: one transaction, synchronous `work`, rollback on throw, `tx` unusable afterwards. */
export interface AdminAdsUnitOfWork {
  transaction<T>(work: (tx: AdminAdsTransaction) => T): T;
}
