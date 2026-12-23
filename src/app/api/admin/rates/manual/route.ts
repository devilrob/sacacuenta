/** Author: Roberto Martin — www.getconnection.us */
import { requireAdmin } from '../../../../../server/admin/guard';
import { adminRatesMethodNotAllowed, handleAdminManualRateCreate } from '../../../../../server/admin/rates-service';
import { observed } from '../../../../../server/log';

const ROUTE = '/api/admin/rates/manual';

// Evaluated per request (never prerendered at build) and always on the Node runtime.
export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/**
 * Create a manual OVERRIDE/FALLBACK rate (ARC-ADM-3/4, ARC-RATE-11). `POST` runs behind `requireAdmin`
 * and the ARC-SEC-8 CSRF check; the entry and its audit row are one transaction. Values are never edited: a new entry
 * supersedes an old one. Every other method answers `405` with `Allow: POST` once authenticated.
 */
export const POST = observed('POST', ROUTE, async (request: Request): Promise<Response> => requireAdmin(request) ?? (await handleAdminManualRateCreate(request)));
export const GET = observed('GET', ROUTE, (request: Request): Response => requireAdmin(request) ?? adminRatesMethodNotAllowed('POST'));
export const HEAD = observed('HEAD', ROUTE, (request: Request): Response => requireAdmin(request) ?? adminRatesMethodNotAllowed('POST'));
export const OPTIONS = observed('OPTIONS', ROUTE, (request: Request): Response => requireAdmin(request) ?? adminRatesMethodNotAllowed('POST'));
export const PUT = observed('PUT', ROUTE, (request: Request): Response => requireAdmin(request) ?? adminRatesMethodNotAllowed('POST'));
export const PATCH = observed('PATCH', ROUTE, (request: Request): Response => requireAdmin(request) ?? adminRatesMethodNotAllowed('POST'));
export const DELETE = observed('DELETE', ROUTE, (request: Request): Response => requireAdmin(request) ?? adminRatesMethodNotAllowed('POST'));
