/** Author: Roberto Martin — www.getconnection.us */
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  LAST_SEEN_THROTTLE_SECONDS,
  SESSION_LIFETIME_SECONDS,
  SESSION_TOKEN_BYTES,
  isWellFormedSessionToken,
  type Clock,
  type IdGenerator,
  type IdentityRepository,
  type IdentityService,
  type LiveSession,
  type RandomSource,
} from '../../domain/identity';

/**
 * The anonymous identity service (ARC-ID-1/2/3/5/11/12/14). Orchestration only: the repository, clock, random
 * source and id generator are injected, there is no SQL here (ARC-DB-4) and no HTTP or cookie concern.
 *
 * - Token (ARC-ID-2): exactly 32 bytes from the injected `RandomSource`, base64url without padding (43 characters).
 * - Storage (ARC-ID-3): only `SHA-256(token)` as lowercase hex, over the 43 ASCII bytes of the token, is persisted. It is
 *   unsalted and unkeyed: keying it with `COOKIE_SECRET` would orphan every user on rotation. The plaintext
 *   token exists only in the returned value.
 * - Lookup (ARC-ID-12): a malformed value is rejected before any hashing or database access; a well-formed one is looked
 *   up by hash equality in the database. No constant-time comparison is needed or used: nothing compares secrets in
 *   application code, the comparison is an indexed equality on a preimage-resistant digest.
 * - Expiry and time: every timestamp comes from the injected `Clock` (UTC ISO-8601, milliseconds, `Z`). A session is
 *   live iff not revoked, `expires_at > now` and its user is ACTIVE. Sliding renewal of `expires_at` is a separate step; nothing
 *   here ever extends a session.
 * - Errors: an unknown, malformed, expired, revoked or disabled session is never an error. A failing store or a broken
 *   injected source rejects, and no message ever contains a token.
 */

/** Production clock (the domain itself never reads the system clock). */
export const systemClock: Clock = { now: () => new Date() };

/** Production CSPRNG: Node's `crypto.randomBytes`. */
export const cryptoRandomSource: RandomSource = { randomBytes: (length) => randomBytes(length) };

/** Production ids: Node's `crypto.randomUUID`, a lowercase UUIDv4 (ARC-ENT-1a). */
export const cryptoIdGenerator: IdGenerator = { newId: () => randomUUID() };

export interface IdentityServiceDependencies {
  readonly repository: IdentityRepository;
  readonly clock?: Clock;
  readonly random?: RandomSource;
  readonly ids?: IdGenerator;
}

/** ARC-ID-3: lowercase hex SHA-256 over the ASCII bytes of a WELL-FORMED token. */
export function hashSessionToken(token: string): string {
  return createHash('sha256').update(token, 'ascii').digest('hex');
}

/** ARC-ID-2: 32 bytes as unpadded base64url. */
export function encodeSessionToken(bytes: Uint8Array): string {
  if (bytes.length !== SESSION_TOKEN_BYTES) throw new RangeError(`the random source must return exactly ${SESSION_TOKEN_BYTES} bytes`);
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64url');
}

/** ARC-ID-11: a session is renewed only when at least this long has passed since the last renewal (24 h). */
export const SESSION_RENEWAL_MIN_AGE_SECONDS = 86_400;

/** The persistence the renewal needs (implemented by `createIdentityRepository`; declared here so the domain port stays as accepted). */
export interface SessionRenewalStore {
  renewSession(tokenHash: string, now: string, renewBefore: string, newExpiresAt: string): boolean;
}

/** `resolveAndRenewSession`: what the HTTP layer needs to decide whether the session cookie must be re-issued. */
export interface RenewableIdentityService extends IdentityService {
  /**
   * `resolveSession` (including its throttled `last_seen_at` touch) and, for a session that resolved, the sliding renewal of
   * ARC-ID-11: when `expires_at − now <= lifetime − 24 h` the expiry becomes `now + lifetime` (same token, no cap). `renewed`
   * says whether the expiry was extended. Unknown, malformed, expired, revoked and disabled sessions give `null` and never renew.
   */
  resolveAndRenewSession(token: string): Promise<{ readonly userId: string; readonly renewed: boolean } | null>;
}

export function createRenewableIdentityService(
  dependencies: IdentityServiceDependencies & { readonly repository: IdentityServiceDependencies['repository'] & SessionRenewalStore },
): RenewableIdentityService {
  const base = createIdentityService(dependencies);
  const clock = dependencies.clock ?? systemClock;
  return {
    ...base,
    async resolveAndRenewSession(token) {
      const resolved = await base.resolveSession(token);
      if (resolved === null) return null;
      const now = clock.now();
      const at = (seconds: number): string => new Date(now.getTime() + seconds * 1000).toISOString();
      const renewed = dependencies.repository.renewSession(
        hashSessionToken(token),
        now.toISOString(),
        at(SESSION_LIFETIME_SECONDS - SESSION_RENEWAL_MIN_AGE_SECONDS),
        at(SESSION_LIFETIME_SECONDS),
      );
      return { userId: resolved.userId, renewed };
    },
  };
}

export function createIdentityService(dependencies: IdentityServiceDependencies): IdentityService {
  const { repository } = dependencies;
  const clock = dependencies.clock ?? systemClock;
  const random = dependencies.random ?? cryptoRandomSource;
  const ids = dependencies.ids ?? cryptoIdGenerator;

  const iso = (date: Date): string => date.toISOString();
  const plusSeconds = (date: Date, seconds: number): Date => new Date(date.getTime() + seconds * 1000);

  /** The live session behind a token at `now`, or `null`; a malformed token never reaches the hash or the database. */
  function findLive(token: unknown, now: Date): LiveSession | null {
    if (!isWellFormedSessionToken(token)) return null;
    return repository.findLiveSession(hashSessionToken(token), iso(now));
  }

  /** ARC-ID-11: write `last_seen_at` only when the stored value is at least the throttle window old (`>=`). */
  function recordSeenIfDue(live: LiveSession, now: Date): void {
    const notAfter = iso(plusSeconds(now, -LAST_SEEN_THROTTLE_SECONDS));
    if (live.sessionLastSeenAt <= notAfter || live.userLastSeenAt <= notAfter) repository.recordSeen(live, iso(now), notAfter);
  }

  return {
    async createAnonymousUser() {
      const now = clock.now();
      const userId = ids.newId();
      const sessionId = ids.newId();
      const token = encodeSessionToken(random.randomBytes(SESSION_TOKEN_BYTES));
      repository.createUserWithSession({
        userId,
        sessionId,
        tokenHash: hashSessionToken(token),
        createdAt: iso(now),
        expiresAt: iso(plusSeconds(now, SESSION_LIFETIME_SECONDS)),
      });
      return { userId, token };
    },

    async resolveSession(token) {
      if (!isWellFormedSessionToken(token)) return null;
      const now = clock.now();
      const live = findLive(token, now);
      if (live === null) return null;
      recordSeenIfDue(live, now);
      return { userId: live.userId };
    },

    async touch(token) {
      if (!isWellFormedSessionToken(token)) return;
      const now = clock.now();
      const live = findLive(token, now);
      if (live !== null) recordSeenIfDue(live, now);
    },

    async revoke(token) {
      if (!isWellFormedSessionToken(token)) return;
      repository.revokeSession(hashSessionToken(token), iso(clock.now()));
    },
  };
}
