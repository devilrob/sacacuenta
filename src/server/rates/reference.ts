/** Author: Roberto Martin — www.getconnection.us */
import { createHmac, timingSafeEqual } from 'node:crypto';
import { havanaDay } from '../../i18n/havana-date';
import type { AcquisitionRateSnapshot, CalendarDate } from '../../domain/inventory/model';
import { getCookieSecret } from '../config';

/**
 * How the server recognises a rate it offered itself. Each page that can save a purchase gets, with every usable rate, a reference: the currency, the
 * value, the source, the test-data mark and the date of that rate, signed with a key derived from `COOKIE_SECRET` (ARC-ID-9). When the purchase comes
 * back with the reference, its origin is the one in the signed text and nothing the browser says. Equal figures prove nothing and are never looked at.
 *
 * It is signed and not looked up because the stored value of elTOQUE is replaced at every synchronization, and because it adds no copy of any rate to
 * the database. It holds public data only, gives access to nothing, and names nobody.
 */

const PURPOSE = 'purchase-rate';
/** Long enough for a form left open overnight. The rate it names is dated anyway, so an old one never passes for a new one. */
export const REFERENCE_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_LENGTH = 1024;
const SHAPE = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/;
/** The only origins that can be verified. `unknown`, and any other id, is not one. */
const SITE_SOURCES: ReadonlySet<string> = new Set(['eltoque', 'manual', 'mock']);
const CLAIM_KEYS = 'code,cupPerUnit,isMock,issuedAt,observedAt,source';

export interface OfferedRate {
  readonly code: string;
  readonly cupPerUnit: string;
  readonly source: string;
  readonly isMock: boolean;
  /** When its source dates it. */
  readonly observedAt: string;
}

export interface ReferenceOptions {
  readonly now: Date;
  /** Defaults to `COOKIE_SECRET`, read per call: a rotation makes older references unknown, never false. */
  readonly secret?: string;
}

const sign = (payload: string, secret: string, purpose = PURPOSE): Buffer => {
  const key = createHmac('sha256', secret).update(`sacacuenta/v1/${purpose}`).digest();
  return createHmac('sha256', key).update(payload).digest();
};

/** The reference of a rate, or `null` for one whose origin the server itself does not know. */
export function referenceOf(rate: OfferedRate, { now, secret = getCookieSecret() }: ReferenceOptions): string | null {
  if (!SITE_SOURCES.has(rate.source)) return null;
  const { code, cupPerUnit, source, isMock, observedAt } = rate;
  const payload = Buffer.from(JSON.stringify({ code, cupPerUnit, source, isMock, observedAt, issuedAt: now.getTime() }), 'utf8').toString('base64url');
  return `${payload}.${sign(payload, secret).toString('base64url')}`;
}

/** What a genuine reference says, or `null` when it is malformed, forged, changed or too old. The signature is checked before anything is read. */
export function readReference(reference: string, { now, secret = getCookieSecret() }: ReferenceOptions): OfferedRate | null {
  if (reference.length > MAX_LENGTH || !SHAPE.test(reference)) return null;
  const [payload, signature] = reference.split('.') as [string, string];
  const given = Buffer.from(signature, 'base64url');
  const expected = sign(payload, secret);
  if (given.length !== expected.length || given.toString('base64url') !== signature || !timingSafeEqual(given, expected)) return null;
  // Signed by this server, so it has the shape `referenceOf` gave it; another version of it may not.
  const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as OfferedRate & { readonly issuedAt: number };
  if (Object.keys(claims).sort().join(',') !== CLAIM_KEYS || !SITE_SOURCES.has(claims.source)) return null;
  const age = now.getTime() - claims.issuedAt;
  if (!(age >= 0 && age <= REFERENCE_TTL_MS)) return null;
  const { code, cupPerUnit, source, isMock, observedAt } = claims;
  return { code, cupPerUnit, source, isMock, observedAt };
}

/**
 * The verified origin of the rate of a purchase, or `null`. The reference must be of that currency and that exact value, and its source must date it on
 * the day of the purchase or before, in Cuba: a later rate cannot be the one of the purchase.
 */
export function verifiedSnapshot(
  { reference, currency, cupPerUnit, purchasedAt }: { readonly reference: string; readonly currency: string; readonly cupPerUnit: string; readonly purchasedAt: CalendarDate },
  options: ReferenceOptions,
): AcquisitionRateSnapshot | null {
  const rate = readReference(reference, options);
  if (rate === null || rate.code !== currency || rate.cupPerUnit !== cupPerUnit || havanaDay(new Date(rate.observedAt)) > purchasedAt) return null;
  return { cupPerUnit, source: rate.source, isMock: rate.isMock, observedAt: rate.observedAt };
}

const BACKUP_PURPOSE = 'backup-rate';

/** A rate as a purchase recorded it, to be recognised in a copy of the products. */
export interface RecordedRate {
  readonly currency: string;
  readonly purchasedAt: CalendarDate;
  readonly snapshot: AcquisitionRateSnapshot;
}

/** Can this origin be proved at all? A personal rate and an unknown one say so themselves. */
export const isSiteRate = ({ source }: Pick<AcquisitionRateSnapshot, 'source'>): boolean => SITE_SOURCES.has(source);

const backupSignature = ({ currency, purchasedAt, snapshot: { cupPerUnit, source, isMock, observedAt } }: RecordedRate, secret: string): Buffer =>
  sign(JSON.stringify([currency, purchasedAt, cupPerUnit, source, isMock, observedAt ?? null]), secret, BACKUP_PURPOSE);

/**
 * The signature that goes in a copy with a rate of the site. It has no end, because a copy is kept for years, and it is of a use of its own: it is not a
 * reference, so it cannot give today's purchase the origin of an old rate.
 */
export const backupProof = (rate: RecordedRate, secret: string = getCookieSecret()): string => backupSignature(rate, secret).toString('base64url');

export function isBackupProof(proof: string, rate: RecordedRate, secret: string = getCookieSecret()): boolean {
  if (!isSiteRate(rate.snapshot) || !/^[A-Za-z0-9_-]{43}$/.test(proof)) return false;
  const given = Buffer.from(proof, 'base64url');
  return given.toString('base64url') === proof && timingSafeEqual(given, backupSignature(rate, secret));
}
