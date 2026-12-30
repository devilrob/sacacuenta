/** Author: Roberto Martin — www.getconnection.us */
import type { ConfigIssue, EnvSource } from './load-config';
import { readAdminProtection, validateProtectionEnv, type AdminProtection } from './second-step';

/**
 * Admin credentials (`ADMIN_USERNAME` / `ADMIN_PASSWORD_HASH`, CFG-X5, ARC-ADM-1/2, ARC-CFG-2/6/9;
 * password-hash design decision).
 *
 * - `ADMIN_USERNAME`: `^[A-Za-z0-9._-]{3,64}$`; E≡U.
 * - `ADMIN_PASSWORD_HASH` (secret): E≡U; a PHC string of the scrypt form
 *   `$scrypt$ln=<log2 N>,r=<r>,p=<p>$<salt>$<hash>` with salt and hash in unpadded standard base64 (the PHC "B64" encoding),
 *   parameters ≥ the minimums (`ln` ≥ 17, `r` ≥ 8, `p` ≥ 1, salt ≥ 16 bytes, hash ≥ 32 bytes) and within the
 *   ceilings (memory 128·N·r ≤ 256 MiB, `p` ≤ 4, salt and hash ≤ 64 bytes). Anything else — a plaintext password, an
 *   unreplaced `REPLACE_…` placeholder, another algorithm (argon2id included), a non-canonical encoding — is
 *   refused at startup.
 * - Admin is enabled only when both are set; exactly one set is CFG-X5 (ARC-ADM-1). No default credentials exist.
 *
 * `validateAdminEnv` is used by `loadConfig` (the one startup validation, pure). `readAdminCredentials` is the post-startup
 * reader for server code; it re-parses (parsing is needed anyway to verify a password) and fails CLOSED: anything that is not
 * a complete, valid pair reads as "admin disabled". Issues name a variable and a rule, never a value (ARC-CFG-2).
 */

export const ADMIN_USERNAME_PATTERN = /^[A-Za-z0-9._-]{3,64}$/;

/** Minimum scrypt parameters (OWASP Password Storage baseline for scrypt: N = 2^17, r = 8, p = 1). */
export const SCRYPT_MIN_LOG2_N = 17;
export const SCRYPT_MIN_R = 8;
export const SCRYPT_MIN_P = 1;
export const SCRYPT_MIN_SALT_BYTES = 16;
export const SCRYPT_MIN_HASH_BYTES = 32;
/** Ceilings: bound the memory and CPU one verification may take (a hash is operator-supplied, never trusted blindly). */
export const SCRYPT_MAX_MEMORY_BYTES = 256 * 1024 * 1024;
export const SCRYPT_MAX_P = 4;
export const SCRYPT_MAX_SALT_BYTES = 64;
export const SCRYPT_MAX_HASH_BYTES = 64;

/**
 * Longest salt / hash TEXT the parser will decode: the unpadded-base64 length of the byte ceiling, ⌈4·bytes/3⌉ (64 bytes →
 * 86 characters). Any unpadded text of at most this length decodes to at most the ceiling, and any longer text to more, so
 * the check is exact; it runs on the text BEFORE `Buffer.from`, so an oversized value is never decoded.
 */
const unpaddedB64Length = (bytes: number): number => Math.ceil((bytes * 4) / 3);
const SCRYPT_MAX_SALT_B64_CHARS = unpaddedB64Length(SCRYPT_MAX_SALT_BYTES);
const SCRYPT_MAX_HASH_B64_CHARS = unpaddedB64Length(SCRYPT_MAX_HASH_BYTES);

const SECRET_PLACEHOLDER_PREFIX = 'REPLACE_';
const PHC_SCRYPT = /^\$scrypt\$ln=([1-9][0-9]?),r=([1-9][0-9]{0,3}),p=([1-9][0-9]{0,2})\$([A-Za-z0-9+/]+)\$([A-Za-z0-9+/]+)$/;

export interface ScryptHash {
  readonly log2N: number;
  readonly r: number;
  readonly p: number;
  readonly salt: Buffer;
  readonly hash: Buffer;
}

export type ScryptHashParse =
  | { readonly ok: true; readonly value: ScryptHash }
  | { readonly ok: false; readonly rule: 'ADMIN_PASSWORD_HASH_PLACEHOLDER' | 'ADMIN_PASSWORD_HASH_FORMAT' | 'ADMIN_PASSWORD_HASH_PARAMETERS' };

const B64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

/**
 * Whether `text` (already `[A-Za-z0-9+/]+`) has the shape of canonical unpadded base64, judged on the text alone — no decode,
 * no allocation: a length ≡ 1 (mod 4) encodes nothing, and a final partial quantum must leave its unused low bits zero. Run
 * before the text-length ceilings so a malformed field stays FORMAT at any length.
 */
function isB64Shape(text: string): boolean {
  const remainder = text.length % 4;
  if (remainder === 1) return false;
  if (remainder === 0) return true;
  return (B64_ALPHABET.indexOf(text.charAt(text.length - 1)) & (remainder === 2 ? 0x0f : 0x03)) === 0;
}

/** Unpadded standard base64 in its one canonical spelling, or `null`. */
function decodeB64(text: string): Buffer | null {
  if (text.length % 4 === 1) return null;
  const bytes = Buffer.from(text, 'base64');
  return bytes.toString('base64').replace(/=+$/, '') === text ? bytes : null;
}

/** Parses and bounds-checks a PHC scrypt string. Pure; never echoes the input. */
export function parseScryptPhc(value: string): ScryptHashParse {
  if (value.startsWith(SECRET_PLACEHOLDER_PREFIX)) return { ok: false, rule: 'ADMIN_PASSWORD_HASH_PLACEHOLDER' };
  const match = PHC_SCRYPT.exec(value);
  if (match === null) return { ok: false, rule: 'ADMIN_PASSWORD_HASH_FORMAT' };
  const [log2N, r, p] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const [saltText, hashText] = [match[4] as string, match[5] as string];
  // Encoding shape first, on the text only: a malformed field is FORMAT whatever its length.
  if (!isB64Shape(saltText) || !isB64Shape(hashText)) return { ok: false, rule: 'ADMIN_PASSWORD_HASH_FORMAT' };
  // Text-length ceilings next: nothing is decoded (allocated) for a field that cannot fit its byte ceiling.
  if (saltText.length > SCRYPT_MAX_SALT_B64_CHARS || hashText.length > SCRYPT_MAX_HASH_B64_CHARS) {
    return { ok: false, rule: 'ADMIN_PASSWORD_HASH_PARAMETERS' };
  }
  const salt = decodeB64(saltText);
  const hash = decodeB64(hashText);
  if (salt === null || hash === null) return { ok: false, rule: 'ADMIN_PASSWORD_HASH_FORMAT' };
  const memory = 128 * 2 ** log2N * r;
  const withinBounds =
    log2N >= SCRYPT_MIN_LOG2_N &&
    r >= SCRYPT_MIN_R &&
    p >= SCRYPT_MIN_P &&
    p <= SCRYPT_MAX_P &&
    memory <= SCRYPT_MAX_MEMORY_BYTES &&
    salt.length >= SCRYPT_MIN_SALT_BYTES &&
    salt.length <= SCRYPT_MAX_SALT_BYTES &&
    hash.length >= SCRYPT_MIN_HASH_BYTES &&
    hash.length <= SCRYPT_MAX_HASH_BYTES;
  if (!withinBounds) return { ok: false, rule: 'ADMIN_PASSWORD_HASH_PARAMETERS' };
  return { ok: true, value: { log2N, r, p, salt, hash } };
}

/** The PHC string for already-derived bytes (used by tests and by an operator's own tooling; never by a route). */
export function formatScryptPhc(hash: ScryptHash): string {
  const b64 = (bytes: Buffer): string => bytes.toString('base64').replace(/=+$/, '');
  return `$scrypt$ln=${hash.log2N},r=${hash.r},p=${hash.p}$${b64(hash.salt)}$${b64(hash.hash)}`;
}

const isSet = (value: string | undefined): value is string => value !== undefined && value !== '';

/**
 * Per-variable issues and the CFG-X5 cross issue (evaluated by `loadConfig` only after every per-variable rule passed).
 * Never includes a value.
 */
export function validateAdminEnv(env: EnvSource): { readonly issues: readonly ConfigIssue[]; readonly crossIssue: ConfigIssue | null } {
  const issues: ConfigIssue[] = [];
  const username = env['ADMIN_USERNAME'];
  const hash = env['ADMIN_PASSWORD_HASH'];
  if (isSet(username) && !ADMIN_USERNAME_PATTERN.test(username)) issues.push({ variable: 'ADMIN_USERNAME', rule: 'ADMIN_USERNAME_FORMAT' });
  if (isSet(hash)) {
    const parsed = parseScryptPhc(hash);
    if (!parsed.ok) issues.push({ variable: 'ADMIN_PASSWORD_HASH', rule: parsed.rule });
  }
  let crossIssue: ConfigIssue | null = null;
  if (isSet(username) && !isSet(hash)) crossIssue = { variable: 'ADMIN_PASSWORD_HASH', rule: 'CFG-X5' };
  if (!isSet(username) && isSet(hash)) crossIssue = { variable: 'ADMIN_USERNAME', rule: 'CFG-X5' };
  const protection = validateProtectionEnv(env);
  issues.push(...protection.issues);
  return { issues, crossIssue: crossIssue ?? protection.crossIssue };
}

export interface AdminCredentials extends AdminProtection {
  readonly username: string;
  readonly passwordHash: ScryptHash;
}

/** The configured admin credentials, or `null` when admin is disabled (ARC-ADM-1). Fails closed on anything invalid. */
export function readAdminCredentials(env: EnvSource = process.env): AdminCredentials | null {
  const username = env['ADMIN_USERNAME'];
  const hash = env['ADMIN_PASSWORD_HASH'];
  if (!isSet(username) || !isSet(hash) || !ADMIN_USERNAME_PATTERN.test(username)) return null;
  const parsed = parseScryptPhc(hash);
  return parsed.ok ? { username, passwordHash: parsed.value, ...readAdminProtection(env) } : null;
}
