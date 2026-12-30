/** Author: Roberto Martin — www.getconnection.us */
import type { ConfigIssue, EnvSource } from './load-config';
import { readSmallFile } from './small-file';

/**
 * The second step of the Owner's sign-in: `ADMIN_TOTP_SECRET` or `ADMIN_TOTP_SECRET_FILE` (never both, CFG-X10), and `ADMIN_ACCESS`.
 *
 * The application cannot see whether the Internet reaches it, so the installation has to say that it is private: `ADMIN_ACCESS=private` makes the second
 * step optional. In every other case (`public`, or nothing said) it is required, and without it nobody signs in; the rest of the site works.
 * A secret that is configured and cannot be read is never taken as "no second step", in either case.
 *
 * Recovery is only this configuration: whoever controls the server puts another secret, or takes it away in a private installation.
 */

export type AdminAccess = 'private' | 'public';
export type SecondStep =
  | { readonly state: 'OFF' }
  | { readonly state: 'ON'; readonly secret: Buffer }
  /** Required and not configured, or configured and unusable: signing in is closed. */
  | { readonly state: 'MISSING' };

export interface AdminProtection {
  readonly access: AdminAccess;
  readonly secondStep: SecondStep;
}

/** RFC 4226 recommends 160 bits: 32 base32 characters. */
const MIN_SECRET_LENGTH = 32;
const MAX_SECRET_LENGTH = 128;
const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

/** The bytes of a base32 secret as authenticator applications take it (capitals, no padding, no spaces), or `null`. */
export function parseTotpSecret(text: string): Buffer | null {
  if (text.length < MIN_SECRET_LENGTH || text.length > MAX_SECRET_LENGTH || !/^[A-Z2-7]+$/.test(text) || [1, 3, 6].includes(text.length % 8)) return null;
  const bytes: number[] = [];
  let bits = 0;
  let pending = 0;
  for (const char of text) {
    pending = ((pending << 5) | ALPHABET.indexOf(char)) & 0xfff;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((pending >> bits) & 0xff);
    }
  }
  return Buffer.from(bytes);
}

const isSet = (value: string | undefined): value is string => value !== undefined && value !== '';

/** For `loadConfig`. Pure, and never includes a value. The file itself is read when it is needed, like the key of elTOQUE. */
export function validateProtectionEnv(env: EnvSource): { readonly issues: readonly ConfigIssue[]; readonly crossIssue: ConfigIssue | null } {
  const issues: ConfigIssue[] = [];
  const [access, secret, file] = [env['ADMIN_ACCESS'], env['ADMIN_TOTP_SECRET'], env['ADMIN_TOTP_SECRET_FILE']];
  if (isSet(access) && access !== 'private' && access !== 'public') issues.push({ variable: 'ADMIN_ACCESS', rule: 'ADMIN_ACCESS_ENUM' });
  if (isSet(secret) && parseTotpSecret(secret) === null) issues.push({ variable: 'ADMIN_TOTP_SECRET', rule: 'ADMIN_TOTP_SECRET_FORMAT' });
  if (isSet(file) && (!file.startsWith('/') || file.includes('\0'))) issues.push({ variable: 'ADMIN_TOTP_SECRET_FILE', rule: 'ADMIN_TOTP_SECRET_FILE_ABSOLUTE' });
  return { issues, crossIssue: isSet(secret) && isSet(file) ? { variable: 'ADMIN_TOTP_SECRET_FILE', rule: 'CFG-X10' } : null };
}

function configuredSecret(env: EnvSource): Buffer | null {
  const [secret, file] = [env['ADMIN_TOTP_SECRET'], env['ADMIN_TOTP_SECRET_FILE']];
  if (isSet(secret)) return isSet(file) ? null : parseTotpSecret(secret);
  try {
    return parseTotpSecret(readSmallFile(file as string, MAX_SECRET_LENGTH + 2).replace(/\r?\n$/, ''));
  } catch {
    return null;
  }
}

/** The protection as it is NOW: the file is read on every call. */
export function readAdminProtection(env: EnvSource = process.env): AdminProtection {
  const access: AdminAccess = env['ADMIN_ACCESS'] === 'private' ? 'private' : 'public';
  if (!isSet(env['ADMIN_TOTP_SECRET']) && !isSet(env['ADMIN_TOTP_SECRET_FILE'])) return { access, secondStep: { state: access === 'private' ? 'OFF' : 'MISSING' } };
  const secret = configuredSecret(env);
  return { access, secondStep: secret === null ? { state: 'MISSING' } : { state: 'ON', secret } };
}
