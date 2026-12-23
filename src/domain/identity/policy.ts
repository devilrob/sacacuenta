/** Author: Roberto Martin — www.getconnection.us */

/**
 * Identity policy constants and the session-token format. Pure: no I/O, no clock, no randomness (ARC-LAYER-1).
 *
 * Token (ARC-ID-2): 32 random bytes from a CSPRNG, base64url WITHOUT padding. 32 bytes are 256 bits; base64url carries
 * 6 bits per character, so the unpadded length is ceil(256 / 6) = 43 characters over the alphabet `A-Z a-z 0-9 - _`.
 * The format check below is the exact ARC-ID-12 pattern `^[A-Za-z0-9_-]{43}$`.
 */

/** Raw entropy of a session token, in bytes (ARC-ID-2). */
export const SESSION_TOKEN_BYTES = 32;

/** Encoded token length: ceil(SESSION_TOKEN_BYTES * 8 / 6) characters of unpadded base64url. */
export const SESSION_TOKEN_LENGTH = 43;

/** ARC-ID-12: the only shape the server ever looks up. */
export const SESSION_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

/** ARC-ID-11: `sessions.expires_at = now + 15 552 000 s` (180 days) at creation. */
export const SESSION_LIFETIME_SECONDS = 15_552_000;

/** ARC-ID-11: `last_seen_at` (session and user) is written at most once per 3 600 s. */
export const LAST_SEEN_THROTTLE_SECONDS = 3_600;

/**
 * True only for a well-formed session token. The length is checked first, so an oversized attacker-controlled value is
 * rejected in constant time without running the pattern over it, hashing it or touching the database (ARC-ID-12).
 */
export function isWellFormedSessionToken(value: unknown): value is string {
  return typeof value === 'string' && value.length === SESSION_TOKEN_LENGTH && SESSION_TOKEN_PATTERN.test(value);
}
