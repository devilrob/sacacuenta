/** Author: Roberto Martin — www.getconnection.us */
import { readAdminCredentials } from '../config';
import { logger } from '../log';
import { settleAdminSessions } from './auth';

/** One line for whoever reads the log when the panel cannot be opened; it names settings, never a value. */
export function announceAdminProtection(): void {
  if (readAdminCredentials()?.secondStep.state === 'MISSING') {
    logger.warn('admin sign-in is closed: set ADMIN_TOTP_SECRET or ADMIN_TOTP_SECRET_FILE, or ADMIN_ACCESS=private if the Internet does not reach this installation');
  }
}

export function closeEarlierAdminSessions(): void {
  try {
    settleAdminSessions();
  } catch {
    logger.error('earlier admin sessions could not be closed at start; the first admin request tries again');
  }
}
