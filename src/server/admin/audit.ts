/** Author: Roberto Martin — www.getconnection.us */
import type { AdminAuditRepository, NewAdminAuditRecord } from '../../domain/admin/repository';

/**
 * Admin audit (ARC-ADM-3, ARC-ENT-13). No SQL here (ARC-DB-4): rows are written through the
 * `AdminAuditRepository` port, and only through an `AdminTransaction`, which exists only inside
 * `AdminSessionRepository.transaction(work)` — so an audit row can never be written outside the transaction of the event
 * it records.
 *
 * Content (ARC-SEC-11/12): `action` and `summary` come from the fixed table below; `target` is `null` for the
 * authentication events; nothing a client sent (username, password, token, cookie, body, IP, User-Agent) is ever passed
 * to or stored by these functions — their inputs are an action name, a server id, a server timestamp and the ARC-API-5
 * request id.
 */

/** The audited admin events and their fixed server summaries (each well under the 500-character limit). */
export const ADMIN_AUDIT_SUMMARIES = {
  login: 'Admin login succeeded.',
  logout: 'Admin logout.',
  login_failed: 'Admin login failed: invalid credentials.',
  // Fixed texts; the reason, rate and any other admin input are never copied into a summary.
  sessions_close_others: 'Administrator closed the other admin sessions.',
  sessions_close_all: 'Admin sessions closed: the application started or the credentials changed.',
  manual_rate_create: 'Manual rate created.',
  manual_rate_revoke: 'Manual rate revoked.',
  rates_sync: 'Rates synchronized by the administrator.',
  rates_sync_join: 'Administrator joined a rate synchronization that was already running.',
  instrument_show: 'Currency shown on the site.',
  instrument_hide: 'Currency hidden from the site.',
  // One fixed text per action; no name, URL, content, token or request body is ever copied in.
  advertiser_create: 'Advertiser created.',
  advertiser_update: 'Advertiser updated.',
  advertiser_deactivate: 'Advertiser deactivated.',
  advertiser_reactivate: 'Advertiser reactivated.',
  campaign_create: 'Campaign created.',
  campaign_update: 'Campaign updated.',
  campaign_deactivate: 'Campaign deactivated.',
  campaign_reactivate: 'Campaign reactivated.',
  creative_create: 'Creative created.',
  creative_update: 'Creative updated.',
  creative_deactivate: 'Creative deactivated.',
  creative_reactivate: 'Creative reactivated.',
  ad_slot_create: 'Ad slot created.',
  ad_slot_update: 'Ad slot updated.',
  ad_slot_deactivate: 'Ad slot deactivated.',
  ad_slot_reactivate: 'Ad slot reactivated.',
} as const;

export type AdminAuditAction = keyof typeof ADMIN_AUDIT_SUMMARIES;

/** Server-generated context of one audit row: a fresh UUIDv4, the event time (ARC-DB-5) and the request id (ARC-API-5). */
export interface AdminAuditContext {
  readonly id: string;
  readonly at: string;
  readonly requestId: string;
  /** The server id of the changed entity (a manual rate id); omitted, hence `null`, for the authentication events. */
  readonly target?: string;
}

/** The `admin_audit` row of an admin event: fixed action and summary; a server-generated target only for a mutation. */
export function adminAuditRecord(action: AdminAuditAction, context: AdminAuditContext): NewAdminAuditRecord {
  return { id: context.id, at: context.at, action, target: context.target ?? null, summary: ADMIN_AUDIT_SUMMARIES[action], requestId: context.requestId };
}

/** Any transaction scope that carries the audit trail: an `AdminTransaction` or an `AdminRatesTransaction`. */
export interface AuditedTransaction {
  readonly audit: AdminAuditRepository;
}

/**
 * Runs `mutation` and appends `record` in the caller's transaction `tx` (ARC-ADM-3). The audit row is written only when
 * `changed(result)` says the mutation changed state (default: always), so an audit row never exists without its mutation;
 * a throw from either side propagates, and the enclosing `transaction` then rolls BOTH back — never a committed mutation
 * without its audit row.
 */
export function withAudit<T>(tx: AuditedTransaction, record: NewAdminAuditRecord, mutation: () => T, changed: (result: T) => boolean = () => true): T {
  const result = mutation();
  if (changed(result)) tx.audit.append(record);
  return result;
}

/** An audited event that has no state mutation of its own (a failed login): only the audit row, in `tx`. */
export function recordAudit(tx: AuditedTransaction, record: NewAdminAuditRecord): void {
  tx.audit.append(record);
}
