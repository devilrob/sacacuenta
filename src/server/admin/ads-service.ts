/** Author: Roberto Martin — www.getconnection.us */
import { randomUUID } from 'node:crypto';
import { CAMPAIGN_STATUSES, CREATIVE_KINDS, type AdSlot, type Advertiser, type Campaign, type CampaignStatus, type Creative, type CreativeKind } from '../../domain/ads/model';
import type { AdRepository, AdSlotChanges, AdvertiserChanges, CampaignChanges, CreativeChanges } from '../../domain/ads/repository';
import type { AdminAdsUnitOfWork } from '../../domain/admin/repository';
import { adsEnabled, runtimeAdsConfig } from '../ads/flag';
import { isAdsGateReferencePresent, readRuntimeConfig, readTrustProxy } from '../config';
import { openDatabase } from '../db';
import { createAdRepository, createAdminAdsUnitOfWork } from '../db/ad-repository';
import { adminApiError, adminCheckCsrf, adminCredentialsOf, adminCsrfFailureResponse, adminFailure, adminJson, newAdminRequestId, readAdminBody, type AdminAuthOptions } from './auth';
import { adminAuditRecord, recordAudit, withAudit, type AdminAuditAction } from './audit';

/**
 * Admin ads service (ARC-ADM-3/4, ARC-ADS-1, ARC-ENT-12).
 * No SQL here (ARC-DB-4): everything goes through the domain ports.
 *
 * - `GET /api/admin/ads` is read-only: the four entity lists (soft-deactivated rows included), the effective `ADS_ENABLED` (the
 *   process-start snapshot, never settable here), whether the gate reference is present (a boolean, never its value) and the
 *   campaign/day impressions, clicks and CTR of the last 30 UTC days from the existing first-party tracking rows.
 * - `POST /api/admin/ads/{entity}` creates a row and `PATCH /api/admin/ads/{entity}/{id}` changes it, for the entities
 *   `advertisers`, `slots`, `campaigns` and `creatives`. A change names ONLY fields of the per-entity allowlist below (the
 *   ARC-ENT-12 MUTABLE columns); any other key, immutable ones included, is refused with `400` — never ignored — and
 *   nothing from the body reaches the repository except through the allowlist. There is no `DELETE` and no hard delete: "delete"
 *   is a soft-deactivate (`active` false, campaign status `PAUSED`).
 * - One operation is one audit row (C-3): a request changes either the lifecycle field (`active` / `status`) or the other
 *   mutable fields, never both; a request that changes nothing writes nothing. Every mutation and its audit row run in ONE
 *   `AdminAdsUnitOfWork` transaction: both commit or neither does.
 * - `campaign_slots` has no operation here (C-4).
 */

export interface AdminAdsDeps {
  /** Read side only; mutations go through `unitOfWork`. */
  readonly repository: Pick<AdRepository, 'listSlots' | 'listAdvertisers' | 'listCampaigns' | 'listCreatives' | 'campaignDayCounts'>;
  readonly unitOfWork: AdminAdsUnitOfWork;
  readonly clock: { now(): Date };
  readonly ids: { newId(): string };
  /** The effective `ADS_ENABLED` (process-start snapshot). */
  readonly adsEnabled: () => boolean;
  /** Whether the gate reference is present; the value is never read by this module. */
  readonly gateReferencePresent: () => boolean;
}

export interface AdminAdsOptions extends AdminAuthOptions {
  /** Defaults to the process-wide composition over the managed database. */
  readonly deps?: AdminAdsDeps;
}

const DAY_MS = 86_400_000;
/** Exactly the last 30 UTC days including the current one. */
export const AD_REPORT_DAYS = 30;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SLOT_KEY = /^[a-z][a-z0-9_]{2,31}$/;
const ISO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;

function defaultDeps(): AdminAdsDeps {
  const db = openDatabase({ dataDir: readRuntimeConfig().dataDir });
  const ids = { newId: () => randomUUID() };
  const clock = { now: () => new Date() };
  return {
    repository: createAdRepository(db, { ids, clock }),
    unitOfWork: createAdminAdsUnitOfWork(db, { ids, clock }),
    clock,
    ids,
    adsEnabled: () => adsEnabled(runtimeAdsConfig()),
    gateReferencePresent: () => isAdsGateReferencePresent(process.env),
  };
}

/* ------------------------------------------------------------------------------------------------------------------ */
/* Allowlists (ARC-ENT-12): the ONLY fields a request may name                                                         */
/* ------------------------------------------------------------------------------------------------------------------ */

type Entity = 'advertisers' | 'slots' | 'campaigns' | 'creatives';
const ENTITIES: readonly Entity[] = ['advertisers', 'slots', 'campaigns', 'creatives'];

const CREATE_FIELDS: Record<Entity, readonly string[]> = {
  advertisers: ['name', 'active'],
  slots: ['key', 'name', 'active'],
  campaigns: ['advertiserId', 'name', 'status', 'startsAt', 'endsAt', 'weight'],
  creatives: ['campaignId', 'kind', 'headline', 'body', 'imageUrl', 'targetUrl', 'active'],
};
/** The MUTABLE fields after create. Identity, key, foreign keys, `kind` and creation time are not here, so they are refused. */
const UPDATE_FIELDS: Record<Entity, readonly string[]> = {
  advertisers: ['name', 'active'],
  slots: ['name', 'active'],
  campaigns: ['name', 'status', 'startsAt', 'endsAt', 'weight'],
  creatives: ['headline', 'body', 'imageUrl', 'targetUrl', 'active'],
};
/** The lifecycle field of each entity (C-3): changed alone, never together with another field. */
const LIFECYCLE_FIELD: Record<Entity, string> = { advertisers: 'active', slots: 'active', campaigns: 'status', creatives: 'active' };
const AUDIT_ENTITY: Record<Entity, 'advertiser' | 'ad_slot' | 'campaign' | 'creative'> = { advertisers: 'advertiser', slots: 'ad_slot', campaigns: 'campaign', creatives: 'creative' };
const VIEW_KEY: Record<Entity, string> = { advertisers: 'advertiser', slots: 'slot', campaigns: 'campaign', creatives: 'creative' };

const isEntity = (value: string): value is Entity => (ENTITIES as readonly string[]).includes(value);

/* ------------------------------------------------------------------------------------------------------------------ */
/* Payloads                                                                                                            */
/* ------------------------------------------------------------------------------------------------------------------ */

const advertiserView = (row: Advertiser) => ({ id: row.id, name: row.name, active: row.active, createdAt: row.createdAt });
const slotView = (row: AdSlot) => ({ id: row.id, key: row.key, name: row.name, active: row.active, createdAt: row.createdAt });
const campaignView = (row: Campaign) => ({
  id: row.id,
  advertiserId: row.advertiserId,
  name: row.name,
  status: row.status,
  startsAt: row.startsAt,
  endsAt: row.endsAt,
  weight: row.weight,
  createdAt: row.createdAt,
});
const creativeView = (row: Creative) => ({
  id: row.id,
  campaignId: row.campaignId,
  kind: row.kind,
  headline: row.headline,
  body: row.body,
  imageUrl: row.imageUrl,
  targetUrl: row.targetUrl,
  active: row.active,
  createdAt: row.createdAt,
});

type Row = Advertiser | AdSlot | Campaign | Creative;
const VIEWS: Record<Entity, (row: never) => unknown> = { advertisers: advertiserView, slots: slotView, campaigns: campaignView, creatives: creativeView };
const viewOf = (entity: Entity, row: Row): unknown => VIEWS[entity](row as never);

const utcDay = (date: Date): string => date.toISOString().slice(0, 10);

/** The last `AD_REPORT_DAYS` UTC days ending with `now`'s day, oldest first. */
export function adReportDays(now: Date): string[] {
  return Array.from({ length: AD_REPORT_DAYS }, (_, index) => utcDay(new Date(now.getTime() - (AD_REPORT_DAYS - 1 - index) * DAY_MS)));
}

/** `clicks / impressions`, derived and never stored; `0` when there are no impressions. */
export const clickThroughRate = (impressions: number, clicks: number): number => (impressions === 0 ? 0 : clicks / impressions);

/** The campaign/day report: every existing campaign, zero-filled over the window, aggregates only (no event id). */
export function buildAdReport(deps: Pick<AdminAdsDeps, 'repository' | 'clock'>) {
  const days = adReportDays(deps.clock.now());
  const from = `${days[0] as string}T00:00:00.000Z`;
  const to = new Date(Date.parse(`${days[days.length - 1] as string}T00:00:00.000Z`) + DAY_MS).toISOString();
  const counts = deps.repository.campaignDayCounts({ from, to });
  const byKey = new Map(counts.map((row) => [`${row.campaignId} ${row.day}`, row]));
  return {
    days,
    campaigns: deps.repository.listCampaigns().map((campaign) => {
      const series = days.map((day) => {
        const found = byKey.get(`${campaign.id} ${day}`);
        const impressions = found?.impressions ?? 0;
        const clicks = found?.clicks ?? 0;
        return { day, impressions, clicks, ctr: clickThroughRate(impressions, clicks) };
      });
      const impressions = series.reduce((sum, entry) => sum + entry.impressions, 0);
      const clicks = series.reduce((sum, entry) => sum + entry.clicks, 0);
      return { campaignId: campaign.id, impressions, clicks, ctr: clickThroughRate(impressions, clicks), days: series };
    }),
  };
}

/* ------------------------------------------------------------------------------------------------------------------ */
/* Responses                                                                                                           */
/* ------------------------------------------------------------------------------------------------------------------ */

type FieldCode =
  | 'REQUIRED'
  | 'INVALID_TYPE'
  | 'INVALID_FORMAT'
  | 'INVALID_ENUM'
  | 'INVALID_RANGE'
  | 'INVALID_REFERENCE'
  | 'ALREADY_EXISTS'
  | 'CONFLICTING_FIELDS'
  | 'TOO_SHORT'
  | 'TOO_LONG'
  | 'UNKNOWN_FIELD';
interface FieldIssue {
  readonly path: string;
  readonly code: FieldCode;
  readonly message: string;
}
const FIELD_MESSAGES: Record<FieldCode, string> = {
  REQUIRED: 'This field is required.',
  INVALID_TYPE: 'This field has the wrong type.',
  INVALID_FORMAT: 'This field has an invalid format.',
  INVALID_ENUM: 'This field has an invalid value.',
  INVALID_RANGE: 'This field is outside the allowed range.',
  INVALID_REFERENCE: 'This field does not refer to an existing record.',
  ALREADY_EXISTS: 'This value is already in use.',
  CONFLICTING_FIELDS: 'This field cannot be changed together with other fields.',
  TOO_SHORT: 'This field is too short.',
  TOO_LONG: 'This field is too long.',
  UNKNOWN_FIELD: 'This field is not allowed.',
};
const issue = (path: string, code: FieldCode): FieldIssue => ({ path, code, message: FIELD_MESSAGES[code] });

/** ARC-API-7: `400 VALIDATION_FAILED` with `details.fields`; the messages never contain a submitted value. */
function validationFailed(requestId: string, fields: readonly FieldIssue[]): Response {
  return adminJson({ error: { code: 'VALIDATION_FAILED', message: 'The request is invalid.', requestId, details: { fields: fields.slice(0, 20) } } }, 400, requestId);
}

/** ARC-API-6: `405` with `Allow`; the routes run it behind `requireAdmin`, so an unauthenticated caller gets `401` first. */
export function adminAdsMethodNotAllowed(allow: string, options: Pick<AdminAuthOptions, 'credentials' | 'requestId'> = {}): Response {
  const requestId = (options.requestId ?? newAdminRequestId)();
  if (adminCredentialsOf(options) === null) return adminApiError('NOT_FOUND', requestId);
  return adminApiError('METHOD_NOT_ALLOWED', requestId, { Allow: allow });
}

/* ------------------------------------------------------------------------------------------------------------------ */
/* Overview                                                                                                            */
/* ------------------------------------------------------------------------------------------------------------------ */

/**
 * `GET /api/admin/ads` (behind `requireAdmin`): `200 {"data":{settings,advertisers,slots,campaigns,creatives,report}}`. It takes no
 * query parameter (no range selector): any query string is `400`. It writes nothing, records no impression or
 * click and never reads the gate reference's value.
 */
export function handleAdminAdsOverview(request: Request, options: AdminAdsOptions = {}): Response {
  const requestId = (options.requestId ?? newAdminRequestId)();
  if (adminCredentialsOf(options) === null) return adminApiError('NOT_FOUND', requestId);
  const names = [...new Set(new URL(request.url).searchParams.keys())];
  if (names.length > 0) return validationFailed(requestId, names.map((name) => issue(name, 'UNKNOWN_FIELD')));
  try {
    const deps = options.deps ?? defaultDeps();
    return adminJson(
      {
        data: {
          settings: { adsEnabled: deps.adsEnabled(), gateReferencePresent: deps.gateReferencePresent() },
          advertisers: deps.repository.listAdvertisers().map(advertiserView),
          slots: deps.repository.listSlots().map(slotView),
          campaigns: deps.repository.listCampaigns().map(campaignView),
          creatives: deps.repository.listCreatives().map(creativeView),
          report: buildAdReport(deps),
        },
      },
      200,
      requestId,
      { 'Cache-Control': 'no-store' },
    );
  } catch (error) {
    return adminFailure(error, requestId, options);
  }
}

/* ------------------------------------------------------------------------------------------------------------------ */
/* Input parsing (allowlist first, then each value)                                                                    */
/* ------------------------------------------------------------------------------------------------------------------ */

type ParsedBody = { readonly ok: true; readonly body: Record<string, unknown> } | { readonly ok: false; readonly response: (requestId: string) => Response };

/** ARC-API-3/7: the body is one JSON object. */
function parseObject(text: string): ParsedBody {
  let value: unknown;
  try {
    value = JSON.parse(text) as unknown;
  } catch {
    return { ok: false, response: (id) => adminApiError('MALFORMED_JSON', id) };
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return { ok: false, response: (id) => validationFailed(id, [issue('', 'INVALID_TYPE')]) };
  }
  return { ok: true, body: value as Record<string, unknown> };
}

/** The keys outside the allowlist, as `UNKNOWN_FIELD` issues: a refused key is reported, never silently dropped. */
const unknownKeys = (body: Record<string, unknown>, allowed: readonly string[]): FieldIssue[] =>
  Object.keys(body).filter((key) => !allowed.includes(key)).map((key) => issue(key, 'UNKNOWN_FIELD'));

const codePoints = (text: string): number => [...text].length;

/** Reads a string field (trimmed); `undefined` when absent or invalid (the issue is recorded). */
function readText(body: Record<string, unknown>, key: string, fields: FieldIssue[], limits: { readonly required: boolean; readonly max?: number }): string | undefined {
  const value = body[key];
  if (value === undefined) {
    if (limits.required) fields.push(issue(key, 'REQUIRED'));
    return undefined;
  }
  if (typeof value !== 'string') {
    fields.push(issue(key, 'INVALID_TYPE'));
    return undefined;
  }
  const trimmed = value.trim();
  if (codePoints(trimmed) < 1) fields.push(issue(key, 'TOO_SHORT'));
  else if (limits.max !== undefined && codePoints(trimmed) > limits.max) fields.push(issue(key, 'TOO_LONG'));
  else return trimmed;
  return undefined;
}

function readBoolean(body: Record<string, unknown>, key: string, fields: FieldIssue[]): boolean | undefined {
  const value = body[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'boolean') {
    fields.push(issue(key, 'INVALID_TYPE'));
    return undefined;
  }
  return value;
}

function readEnum<T extends string>(body: Record<string, unknown>, key: string, allowed: readonly T[], fields: FieldIssue[], required: boolean): T | undefined {
  const value = body[key];
  if (value === undefined) {
    if (required) fields.push(issue(key, 'REQUIRED'));
    return undefined;
  }
  if (typeof value !== 'string') fields.push(issue(key, 'INVALID_TYPE'));
  else if (!(allowed as readonly string[]).includes(value)) fields.push(issue(key, 'INVALID_ENUM'));
  else return value as T;
  return undefined;
}

function readId(body: Record<string, unknown>, key: string, fields: FieldIssue[]): string | undefined {
  const value = body[key];
  if (value === undefined) fields.push(issue(key, 'REQUIRED'));
  else if (typeof value !== 'string') fields.push(issue(key, 'INVALID_TYPE'));
  else if (!UUID.test(value)) fields.push(issue(key, 'INVALID_FORMAT'));
  else return value;
  return undefined;
}

/** A UTC ISO-8601 instant with `Z` (ARC-DB-5), stored as its canonical millisecond form. */
function readTimestamp(body: Record<string, unknown>, key: string, fields: FieldIssue[], limits: { readonly required: boolean; readonly nullable: boolean }): string | null | undefined {
  const value = body[key];
  if (value === undefined) {
    if (limits.required) fields.push(issue(key, 'REQUIRED'));
    return undefined;
  }
  if (value === null && limits.nullable) return null;
  if (typeof value !== 'string') fields.push(issue(key, 'INVALID_TYPE'));
  else if (!ISO_TIMESTAMP.test(value) || Number.isNaN(Date.parse(value))) fields.push(issue(key, 'INVALID_FORMAT'));
  else return new Date(value).toISOString();
  return undefined;
}

function readWeight(body: Record<string, unknown>, fields: FieldIssue[], required: boolean): number | undefined {
  const value = body['weight'];
  if (value === undefined) {
    if (required) fields.push(issue('weight', 'REQUIRED'));
    return undefined;
  }
  if (typeof value !== 'number' || !Number.isInteger(value)) fields.push(issue('weight', 'INVALID_TYPE'));
  else if (value < 1 || value > 100) fields.push(issue('weight', 'INVALID_RANGE'));
  else return value;
  return undefined;
}

/**
 * / C-2: an absolute URL the standard parser accepts, protocol exactly `https:`, a non-empty host and no username
 * or password. `http:`, `javascript:`, relative, hostless and malformed values are refused; nothing is rewritten to `https`.
 * The stored value is the parser's serialization (`URL.href`).
 */
export function normalizeHttpsUrl(value: string): string | null {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || url.hostname === '' || url.username !== '' || url.password !== '') return null;
  return url.href;
}

/** A required or nullable URL field. */
function readUrl(body: Record<string, unknown>, key: string, fields: FieldIssue[], limits: { readonly required: boolean; readonly nullable: boolean }): string | null | undefined {
  const value = body[key];
  if (value === undefined) {
    if (limits.required) fields.push(issue(key, 'REQUIRED'));
    return undefined;
  }
  if (value === null && limits.nullable) return null;
  if (typeof value !== 'string') fields.push(issue(key, 'INVALID_TYPE'));
  else {
    const href = normalizeHttpsUrl(value);
    if (href === null) fields.push(issue(key, 'INVALID_FORMAT'));
    else return href;
  }
  return undefined;
}

/** `body` is `string` (1–200) or `null`. */
function readBodyText(body: Record<string, unknown>, fields: FieldIssue[]): string | null | undefined {
  if (body['body'] === null) return null;
  return readText(body, 'body', fields, { required: false, max: 200 });
}

/* Create inputs ------------------------------------------------------------------------------------------------------ */

type CreateParsed =
  | { readonly ok: true; readonly entity: 'advertisers'; readonly value: { name: string; active: boolean } }
  | { readonly ok: true; readonly entity: 'slots'; readonly value: { key: string; name: string; active: boolean } }
  | { readonly ok: true; readonly entity: 'campaigns'; readonly value: { advertiserId: string; name: string; status: CampaignStatus; startsAt: string; endsAt: string | null; weight: number } }
  | {
      readonly ok: true;
      readonly entity: 'creatives';
      readonly value: { campaignId: string; kind: CreativeKind; headline: string; body: string | null; imageUrl: string | null; targetUrl: string; active: boolean };
    }
  | { readonly ok: false; readonly fields: FieldIssue[] };

function parseCreate(entity: Entity, body: Record<string, unknown>): CreateParsed {
  const fields = unknownKeys(body, CREATE_FIELDS[entity]);
  switch (entity) {
    case 'advertisers': {
      const name = readText(body, 'name', fields, { required: true, max: 120 });
      const active = readBoolean(body, 'active', fields) ?? true;
      return fields.length > 0 ? { ok: false, fields } : { ok: true, entity, value: { name: name as string, active } };
    }
    case 'slots': {
      const key = readText(body, 'key', fields, { required: true });
      if (key !== undefined && !SLOT_KEY.test(key)) fields.push(issue('key', 'INVALID_FORMAT'));
      const name = readText(body, 'name', fields, { required: true });
      const active = readBoolean(body, 'active', fields) ?? true;
      return fields.length > 0 ? { ok: false, fields } : { ok: true, entity, value: { key: key as string, name: name as string, active } };
    }
    case 'campaigns': {
      const advertiserId = readId(body, 'advertiserId', fields);
      const name = readText(body, 'name', fields, { required: true });
      const status = readEnum(body, 'status', CAMPAIGN_STATUSES, fields, false) ?? 'DRAFT';
      const startsAt = readTimestamp(body, 'startsAt', fields, { required: true, nullable: false });
      const endsAt = readTimestamp(body, 'endsAt', fields, { required: false, nullable: true }) ?? null;
      const weight = readWeight(body, fields, true);
      if (typeof startsAt === 'string' && endsAt !== null && endsAt <= startsAt) fields.push(issue('endsAt', 'INVALID_RANGE'));
      if (fields.length > 0) return { ok: false, fields };
      return { ok: true, entity, value: { advertiserId: advertiserId as string, name: name as string, status, startsAt: startsAt as string, endsAt, weight: weight as number } };
    }
    case 'creatives': {
      const campaignId = readId(body, 'campaignId', fields);
      const kind = readEnum(body, 'kind', CREATIVE_KINDS, fields, true);
      const headline = readText(body, 'headline', fields, { required: true, max: 80 });
      const text = readBodyText(body, fields) ?? null;
      const imageUrl = readUrl(body, 'imageUrl', fields, { required: false, nullable: true }) ?? null;
      const targetUrl = readUrl(body, 'targetUrl', fields, { required: true, nullable: false });
      const active = readBoolean(body, 'active', fields) ?? true;
      if (kind === 'IMAGE' && imageUrl === null && body['imageUrl'] === undefined) fields.push(issue('imageUrl', 'REQUIRED'));
      if (kind === 'IMAGE' && body['imageUrl'] === null) fields.push(issue('imageUrl', 'REQUIRED'));
      if (kind === 'TEXT' && imageUrl !== null) fields.push(issue('imageUrl', 'UNKNOWN_FIELD'));
      if (fields.length > 0) return { ok: false, fields };
      return {
        ok: true,
        entity,
        value: { campaignId: campaignId as string, kind: kind as CreativeKind, headline: headline as string, body: text, imageUrl, targetUrl: targetUrl as string, active },
      };
    }
  }
}

/* Update inputs ------------------------------------------------------------------------------------------------------ */

type UpdateChanges = AdSlotChanges | AdvertiserChanges | CampaignChanges | CreativeChanges;
type UpdateParsed = { readonly ok: true; readonly changes: UpdateChanges; readonly lifecycle: boolean } | { readonly ok: false; readonly fields: FieldIssue[] };

/**
 * The requested change, validated value by value. Only keys of `UPDATE_FIELDS[entity]` are read (the others are refused), at
 * least one must be present, and the lifecycle field (C-3) stands alone. The result holds only allowlisted keys with
 * validated values: it, never the request body, is what the repository receives.
 */
function parseUpdate(entity: Entity, body: Record<string, unknown>): UpdateParsed {
  const fields = unknownKeys(body, UPDATE_FIELDS[entity]);
  const present = Object.keys(body).filter((key) => UPDATE_FIELDS[entity].includes(key) && body[key] !== undefined);
  if (fields.length === 0 && present.length === 0) fields.push(issue('', 'REQUIRED'));
  const lifecycleKey = LIFECYCLE_FIELD[entity];
  const lifecycle = present.includes(lifecycleKey);
  if (lifecycle && present.length > 1) fields.push(issue(lifecycleKey, 'CONFLICTING_FIELDS'));
  const changes: Record<string, unknown> = {};
  const set = (key: string, value: unknown): void => {
    if (value !== undefined) changes[key] = value;
  };
  switch (entity) {
    case 'advertisers':
      set('name', readText(body, 'name', fields, { required: false, max: 120 }));
      set('active', readBoolean(body, 'active', fields));
      break;
    case 'slots':
      set('name', readText(body, 'name', fields, { required: false }));
      set('active', readBoolean(body, 'active', fields));
      break;
    case 'campaigns': {
      set('name', readText(body, 'name', fields, { required: false }));
      // DRAFT exists only at create (C-3): an update can only move a campaign to ACTIVE or PAUSED.
      const status = readEnum(body, 'status', CAMPAIGN_STATUSES, fields, false);
      if (status === 'DRAFT') fields.push(issue('status', 'INVALID_ENUM'));
      else set('status', status);
      set('startsAt', readTimestamp(body, 'startsAt', fields, { required: false, nullable: false }));
      set('endsAt', readTimestamp(body, 'endsAt', fields, { required: false, nullable: true }));
      set('weight', readWeight(body, fields, false));
      break;
    }
    case 'creatives':
      set('headline', readText(body, 'headline', fields, { required: false, max: 80 }));
      set('body', readBodyText(body, fields));
      set('imageUrl', readUrl(body, 'imageUrl', fields, { required: false, nullable: true }));
      set('targetUrl', readUrl(body, 'targetUrl', fields, { required: false, nullable: false }));
      set('active', readBoolean(body, 'active', fields));
      break;
  }
  if (fields.length > 0) return { ok: false, fields };
  return { ok: true, changes: changes as UpdateChanges, lifecycle };
}

/* ------------------------------------------------------------------------------------------------------------------ */
/* Mutations                                                                                                           */
/* ------------------------------------------------------------------------------------------------------------------ */

/** The URL-rule and unique-key store rejections that are validation problems, never a `500` (C-2). */
const URL_TRIGGER = /creatives: target_url and image_url must be valid https URLs/;
const SLOT_KEY_TAKEN = /UNIQUE constraint failed: ad_slots\.key/;

function storeRejection(error: unknown, entity: Entity, body: Record<string, unknown>, requestId: string): Response | null {
  const message = error instanceof Error ? error.message : '';
  if (entity === 'creatives' && URL_TRIGGER.test(message)) {
    const named = ['targetUrl', 'imageUrl'].filter((key) => body[key] !== undefined && body[key] !== null);
    return validationFailed(requestId, (named.length > 0 ? named : ['targetUrl']).map((key) => issue(key, 'INVALID_FORMAT')));
  }
  if (entity === 'slots' && SLOT_KEY_TAKEN.test(message)) return validationFailed(requestId, [issue('key', 'ALREADY_EXISTS')]);
  return null;
}

type Prelude = { readonly ok: true; readonly requestId: string; readonly body: Record<string, unknown> } | { readonly ok: false; readonly response: Response };

/** Disabled `404` → CSRF → body → one JSON object, in the order of the other admin mutations (ARC-SEC-8). */
async function mutationPrelude(request: Request, options: AdminAdsOptions): Promise<Prelude> {
  const requestId = (options.requestId ?? newAdminRequestId)();
  if (adminCredentialsOf(options) === null) return { ok: false, response: adminApiError('NOT_FOUND', requestId) };
  const csrf = adminCheckCsrf(request, { trustProxy: options.trustProxy ?? readTrustProxy() });
  if (!csrf.ok) return { ok: false, response: adminCsrfFailureResponse(csrf, { requestId: () => requestId }) };
  const body = await readAdminBody(request);
  if (!body.ok) return { ok: false, response: adminApiError(body.code, requestId) };
  const parsed = parseObject(body.text);
  if (!parsed.ok) return { ok: false, response: parsed.response(requestId) };
  return { ok: true, requestId, body: parsed.body };
}

/**
 * `POST /api/admin/ads/{entity}` (behind `requireAdmin`): create → the row AND its `<entity>_create` audit row in ONE transaction
 * → `201 {"data":{"<entity>":{…}}}`. An unknown entity is `404`; a rejected input is `400` on its field; a missing parent is
 * `400 INVALID_REFERENCE`.
 */
export async function handleAdminAdsCreate(request: Request, entityName: string, options: AdminAdsOptions = {}): Promise<Response> {
  const prelude = await mutationPrelude(request, options);
  if (!prelude.ok) return prelude.response;
  const { requestId, body } = prelude;
  if (!isEntity(entityName)) return adminApiError('NOT_FOUND', requestId);
  const entity = entityName;
  const input = parseCreate(entity, body);
  if (!input.ok) return validationFailed(requestId, input.fields);
  try {
    const deps = options.deps ?? defaultDeps();
    const now = deps.clock.now();
    const action = `${AUDIT_ENTITY[entity]}_create` as AdminAuditAction;
    const outcome = deps.unitOfWork.transaction((tx) => {
      let created: Row;
      switch (input.entity) {
        case 'advertisers':
          created = tx.ads.createAdvertiser(input.value);
          break;
        case 'slots':
          created = tx.ads.createSlot(input.value);
          break;
        case 'campaigns':
          if (tx.ads.getAdvertiser(input.value.advertiserId) === null) return { ok: false as const, fields: [issue('advertiserId', 'INVALID_REFERENCE')] };
          created = tx.ads.createCampaign(input.value);
          break;
        case 'creatives':
          if (tx.ads.getCampaign(input.value.campaignId) === null) return { ok: false as const, fields: [issue('campaignId', 'INVALID_REFERENCE')] };
          created = tx.ads.createCreative(input.value);
          break;
      }
      recordAudit(tx, adminAuditRecord(action, { id: deps.ids.newId(), at: now.toISOString(), requestId, target: created.id }));
      return { ok: true as const, row: created };
    });
    if (!outcome.ok) return validationFailed(requestId, outcome.fields);
    return adminJson({ data: { [VIEW_KEY[entity]]: viewOf(entity, outcome.row) } }, 201, requestId, { 'Cache-Control': 'no-store' });
  } catch (error) {
    return storeRejection(error, entity, body, requestId) ?? adminFailure(error, requestId, options);
  }
}

type Current = { readonly entity: 'advertisers'; readonly row: Advertiser } | { readonly entity: 'slots'; readonly row: AdSlot } | { readonly entity: 'campaigns'; readonly row: Campaign } | { readonly entity: 'creatives'; readonly row: Creative };
type UpdateOutcome =
  | { readonly kind: 'notFound' }
  | { readonly kind: 'invalid'; readonly fields: FieldIssue[] }
  | { readonly kind: 'unchanged'; readonly row: Row }
  | { readonly kind: 'changed'; readonly row: Row };

/** Keeps only the requested fields whose value differs from the stored row (a request that changes nothing writes nothing). */
function effectiveChanges(current: Current, changes: UpdateChanges): Record<string, unknown> {
  const stored = current.row as unknown as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(changes)) if (stored[key] !== value) out[key] = value;
  return out;
}

/** Cross-field rules that need the stored row; they mirror the schema CHECKs so a bad request is `400`, not a store error. */
function crossFieldIssues(current: Current, changes: Record<string, unknown>): FieldIssue[] {
  const found: FieldIssue[] = [];
  if (current.entity === 'campaigns') {
    const startsAt = (changes['startsAt'] as string | undefined) ?? current.row.startsAt;
    const endsAt = 'endsAt' in changes ? (changes['endsAt'] as string | null) : current.row.endsAt;
    if (endsAt !== null && endsAt <= startsAt) found.push(issue('endsAt', 'INVALID_RANGE'));
  }
  if (current.entity === 'creatives') {
    if (current.row.kind === 'TEXT' && changes['imageUrl'] !== undefined && changes['imageUrl'] !== null) found.push(issue('imageUrl', 'UNKNOWN_FIELD'));
    if (current.row.kind === 'IMAGE' && changes['imageUrl'] === null) found.push(issue('imageUrl', 'REQUIRED'));
  }
  return found;
}

/** C-3: the lifecycle direction of a lifecycle-only change; every other change is an update. */
function auditActionOf(entity: Entity, lifecycle: boolean, changes: Record<string, unknown>): AdminAuditAction {
  const base = AUDIT_ENTITY[entity];
  if (!lifecycle) return `${base}_update` as AdminAuditAction;
  const key = LIFECYCLE_FIELD[entity];
  const value = changes[key];
  const inactive = entity === 'campaigns' ? value === 'PAUSED' : value === false;
  return `${base}_${inactive ? 'deactivate' : 'reactivate'}` as AdminAuditAction;
}

/**
 * `PATCH /api/admin/ads/{entity}/{id}` (behind `requireAdmin`): the allowlisted change AND its audit row (`<entity>_update`,
 * `_deactivate` or `_reactivate`) in ONE transaction → `200 {"data":{"<entity>":{…}}}`. An unknown entity, malformed or unknown
 * id is `404`; an unlisted, immutable or invalid field is `400`; a change equal to the stored values writes no row and no audit
 * row (`200` with the row).
 */
export async function handleAdminAdsUpdate(request: Request, entityName: string, id: string, options: AdminAdsOptions = {}): Promise<Response> {
  const prelude = await mutationPrelude(request, options);
  if (!prelude.ok) return prelude.response;
  const { requestId, body } = prelude;
  if (!isEntity(entityName) || !UUID.test(id)) return adminApiError('NOT_FOUND', requestId);
  const entity = entityName;
  const input = parseUpdate(entity, body);
  if (!input.ok) return validationFailed(requestId, input.fields);
  try {
    const deps = options.deps ?? defaultDeps();
    const now = deps.clock.now();
    const outcome = deps.unitOfWork.transaction((tx): UpdateOutcome => {
      let current: Current | null;
      switch (entity) {
        case 'advertisers': {
          const row = tx.ads.getAdvertiser(id);
          current = row === null ? null : { entity, row };
          break;
        }
        case 'slots': {
          const row = tx.ads.getSlot(id);
          current = row === null ? null : { entity, row };
          break;
        }
        case 'campaigns': {
          const row = tx.ads.getCampaign(id);
          current = row === null ? null : { entity, row };
          break;
        }
        case 'creatives': {
          const row = tx.ads.getCreative(id);
          current = row === null ? null : { entity, row };
          break;
        }
      }
      if (current === null) return { kind: 'notFound' };
      const changes = effectiveChanges(current, input.changes);
      const problems = crossFieldIssues(current, changes);
      if (problems.length > 0) return { kind: 'invalid', fields: problems };
      if (Object.keys(changes).length === 0) return { kind: 'unchanged', row: current.row };
      const record = adminAuditRecord(auditActionOf(entity, input.lifecycle, changes), { id: deps.ids.newId(), at: now.toISOString(), requestId, target: id });
      const row = withAudit(tx, record, () => {
        switch (entity) {
          case 'advertisers':
            return tx.ads.updateAdvertiser(id, changes as AdvertiserChanges);
          case 'slots':
            return tx.ads.updateSlot(id, changes as AdSlotChanges);
          case 'campaigns':
            return tx.ads.updateCampaign(id, changes as CampaignChanges);
          case 'creatives':
            return tx.ads.updateCreative(id, changes as CreativeChanges);
        }
      });
      // The row was read in this very transaction, so a vanished row is an invariant violation: the transaction rolls back.
      if (row === null) throw new Error('ads update lost the row it had just read');
      return { kind: 'changed', row };
    });
    if (outcome.kind === 'notFound') return adminApiError('NOT_FOUND', requestId);
    if (outcome.kind === 'invalid') return validationFailed(requestId, outcome.fields);
    return adminJson({ data: { [VIEW_KEY[entity]]: viewOf(entity, outcome.row) } }, 200, requestId, { 'Cache-Control': 'no-store' });
  } catch (error) {
    return storeRejection(error, entity, body, requestId) ?? adminFailure(error, requestId, options);
  }
}
