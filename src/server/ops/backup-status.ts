/** Author: Roberto Martin — www.getconnection.us */
import { join } from 'node:path';
import { readSmallFile } from '../config/small-file';

/**
 * What `scripts/backup.sh` left written in the data directory about its last run. The application only reads this small file: it never makes, opens or
 * looks for a backup, and needs no access to where they are kept.
 *
 * Without the file, or with one that cannot be trusted (damaged, or dated in the future), the state is UNKNOWN, never "there are no backups".
 */
export const BACKUP_STATUS_FILE = 'backup-status.json';
/** Decision of the Owner: without a verified backup for this long, the panel warns. */
export const BACKUP_WARNING_HOURS = 48;

const MAX_BYTES = 1024;
const CLOCK_TOLERANCE_MS = 5 * 60_000;

export interface BackupStatus {
  /** `VERIFIED`: the last run ended well. `FAILED`: the last run failed, whatever happened before. */
  readonly state: 'VERIFIED' | 'FAILED' | 'UNKNOWN';
  readonly verifiedAt: string | null;
  readonly bytes: number | null;
  readonly failedAt: string | null;
  /** There is no verified backup of the last 48 hours, or none is known. */
  readonly overdue: boolean;
}

const UNKNOWN: BackupStatus = { state: 'UNKNOWN', verifiedAt: null, bytes: null, failedAt: null, overdue: true };

/** Exactly what `toISOString` writes. `Date` turns 31 February into 3 March, so the date has to come back as it was written. */
function isInstant(at: string): boolean {
  const ms = Date.parse(at);
  return !Number.isNaN(ms) && new Date(ms).toISOString() === at;
}

export function parseBackupStatus(text: string, now: Date): BackupStatus {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return UNKNOWN;
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return UNKNOWN;
  const { version, verifiedAt = null, bytes = null, failedAt = null } = value as Record<string, unknown>;
  const instant = (at: unknown): at is string => typeof at === 'string' && isInstant(at) && Date.parse(at) <= now.getTime() + CLOCK_TOLERANCE_MS;
  if (version !== 1 || (verifiedAt !== null && !instant(verifiedAt)) || (failedAt !== null && !instant(failedAt)) || (verifiedAt === null && failedAt === null)) return UNKNOWN;
  if (verifiedAt === null ? bytes !== null : !Number.isSafeInteger(bytes) || (bytes as number) <= 0) return UNKNOWN;
  return {
    state: verifiedAt === null || (failedAt !== null && failedAt >= verifiedAt) ? 'FAILED' : 'VERIFIED',
    verifiedAt,
    bytes: bytes as number | null,
    failedAt,
    overdue: verifiedAt === null || now.getTime() - Date.parse(verifiedAt) >= BACKUP_WARNING_HOURS * 3_600_000,
  };
}

export function readBackupStatus(dataDir: string, now: Date): BackupStatus {
  try {
    return parseBackupStatus(readSmallFile(join(dataDir, BACKUP_STATUS_FILE), MAX_BYTES), now);
  } catch {
    return UNKNOWN;
  }
}
