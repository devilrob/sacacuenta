/** Author: Roberto Martin — www.getconnection.us */

/**
 * Ports and result types of the anonymous identity service (ARC-ID-1…ARC-ID-14, ARC-LAYER-1/2/4).
 * The domain declares the seams; `src/server/identity/service.ts` implements `IdentityService` and
 * `src/server/db/identity-repository.ts` implements `IdentityRepository`. Time, ids and randomness are injected.
 */

/** Injected time (ARC-LAYER-1: the domain never reads the system clock). */
export interface Clock {
  now(): Date;
}

/** Injected id source (ARC-ENT-1a): every call returns a new lowercase UUIDv4. */
export interface IdGenerator {
  newId(): string;
}

/** Injected CSPRNG (ARC-ID-2): returns exactly `length` cryptographically secure random bytes. */
export interface RandomSource {
  randomBytes(length: number): Uint8Array;
}

/** What creating an anonymous user hands back. The token is the plaintext bearer secret: it is never stored. */
export interface AnonymousUser {
  readonly userId: string;
  readonly token: string;
}

export interface ResolvedSession {
  readonly userId: string;
}

/**
 * The identity seam (ARC-LAYER-4c; future accounts and recovery attach here, ARC-ID-8). It knows nothing about HTTP or
 * cookies. Any token that does not resolve (unknown, malformed, expired, revoked, disabled user) is not an
 * error: `resolveSession` gives `null`, `touch` and `revoke` do nothing. Only infrastructure failures reject.
 */
export interface IdentityService {
  /** Creates an ACTIVE user with one session and returns the user id and the plaintext token (ARC-ID-1, ARC-ID-2). */
  createAnonymousUser(): Promise<AnonymousUser>;
  /** `{userId}` for a live session, otherwise `null` (ARC-ID-5, ARC-ID-12). A successful resolution touches (throttled). */
  resolveSession(token: string): Promise<ResolvedSession | null>;
  /** Records "seen now" for a live session and its user, at most once per `LAST_SEEN_THROTTLE_SECONDS` (ARC-ID-11). */
  touch(token: string): Promise<void>;
  /** Sets `revoked_at` once; the session never resolves again (ARC-ID-14). Idempotent; unknown tokens are ignored. */
  revoke(token: string): Promise<void>;
}

/** A new user with its single session; timestamps are UTC ISO-8601 with milliseconds and `Z` (ARC-DB-5). */
export interface NewIdentity {
  readonly userId: string;
  readonly sessionId: string;
  /** Lowercase hex SHA-256 of the token (ARC-ID-3). The plaintext token never reaches the repository. */
  readonly tokenHash: string;
  readonly createdAt: string;
  readonly expiresAt: string;
}

/** A session that satisfies ARC-ID-12 at the queried instant. */
export interface LiveSession {
  readonly sessionId: string;
  readonly userId: string;
  readonly sessionLastSeenAt: string;
  readonly userLastSeenAt: string;
}

/**
 * Persistence port for the identity tables (ARC-DB-4, ARC-LAYER-2). Synchronous because the SQLite driver is.
 * Failures of the store are thrown, never turned into "not found".
 */
export interface IdentityRepository {
  /** Inserts the user and its session atomically. */
  createUserWithSession(identity: NewIdentity): void;
  /** Looks the session up by token hash equality; only `revoked_at IS NULL`, `expires_at > now` and ACTIVE users match. */
  findLiveSession(tokenHash: string, now: string): LiveSession | null;
  /** Sets `last_seen_at = seenAt` on the session and user rows whose value is `<= notAfter`; never touches `expires_at`. */
  recordSeen(session: Pick<LiveSession, 'sessionId' | 'userId'>, seenAt: string, notAfter: string): void;
  /** Sets `revoked_at` on the matching session if it is not revoked yet (SET-ONCE). */
  revokeSession(tokenHash: string, revokedAt: string): void;
}
