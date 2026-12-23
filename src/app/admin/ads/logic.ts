/** Author: Roberto Martin — www.getconnection.us */

/** The admin ads API (all guarded server-side; the page itself carries no data). */
export const OVERVIEW_URL = '/api/admin/ads';
export type EntityKey = 'advertisers' | 'slots' | 'campaigns' | 'creatives';
export const ENTITY_KEYS: readonly EntityKey[] = ['advertisers', 'slots', 'campaigns', 'creatives'];
export const createUrl = (entity: EntityKey): string => `/api/admin/ads/${entity}`;
export const updateUrl = (entity: EntityKey, id: string): string => `/api/admin/ads/${entity}/${encodeURIComponent(id)}`;

export interface AdvertiserView { readonly id: string; readonly name: string; readonly active: boolean; readonly createdAt: string }
export interface SlotView { readonly id: string; readonly key: string; readonly name: string; readonly active: boolean; readonly createdAt: string }
export interface CampaignView {
  readonly id: string;
  readonly advertiserId: string;
  readonly name: string;
  readonly status: 'DRAFT' | 'ACTIVE' | 'PAUSED';
  readonly startsAt: string;
  readonly endsAt: string | null;
  readonly weight: number;
  readonly createdAt: string;
}
export interface CreativeView {
  readonly id: string;
  readonly campaignId: string;
  readonly kind: 'TEXT' | 'IMAGE';
  readonly headline: string;
  readonly body: string | null;
  readonly imageUrl: string | null;
  readonly targetUrl: string;
  readonly active: boolean;
  readonly createdAt: string;
}
export interface ReportDay { readonly day: string; readonly impressions: number; readonly clicks: number; readonly ctr: number }
export interface OverviewView {
  readonly settings: { readonly adsEnabled: boolean; readonly gateReferencePresent: boolean };
  readonly advertisers: readonly AdvertiserView[];
  readonly slots: readonly SlotView[];
  readonly campaigns: readonly CampaignView[];
  readonly creatives: readonly CreativeView[];
  readonly report: {
    readonly days: readonly string[];
    readonly campaigns: readonly { readonly campaignId: string; readonly impressions: number; readonly clicks: number; readonly ctr: number; readonly days: readonly ReportDay[] }[];
  };
}

export type AdsOutcome = 'ok' | 'unauthenticated' | 'invalid' | 'notFound' | 'error';

/** Maps an HTTP status to the message key shown to the operator; a failed call never renders a body as data. */
export function outcomeOf(status: number): AdsOutcome {
  if (status >= 200 && status < 300) return 'ok';
  if (status === 401) return 'unauthenticated';
  if (status === 400) return 'invalid';
  if (status === 404) return 'notFound';
  return 'error';
}

/** `clicks / impressions` as a percentage with two decimals (the source value is the ratio; this is display only). */
export const formatCtr = (ctr: number): string => `${(ctr * 100).toFixed(2)} %`;

/** A form field: only fields of the entity's MUTABLE allowlist (and, at create, its create-time fields) ever appear. */
export interface FieldSpec {
  readonly name: string;
  readonly label: string;
  readonly type: 'text' | 'number' | 'datetime' | 'url' | 'select' | 'checkbox';
  readonly required: boolean;
  readonly options?: readonly string[];
  /** On edit, an empty value means `null` (the stored field is nullable). */
  readonly nullable?: boolean;
}

export const CREATE_FIELDS: Record<EntityKey, readonly FieldSpec[]> = {
  advertisers: [
    { name: 'name', label: 'Nombre', type: 'text', required: true },
    { name: 'active', label: 'Activo', type: 'checkbox', required: false },
  ],
  slots: [
    { name: 'key', label: 'Clave (a-z, 0-9, _; 3–32)', type: 'text', required: true },
    { name: 'name', label: 'Nombre', type: 'text', required: true },
    { name: 'active', label: 'Activo', type: 'checkbox', required: false },
  ],
  campaigns: [
    { name: 'advertiserId', label: 'Anunciante', type: 'select', required: true },
    { name: 'name', label: 'Nombre', type: 'text', required: true },
    { name: 'status', label: 'Estado', type: 'select', required: false, options: ['DRAFT', 'ACTIVE', 'PAUSED'] },
    { name: 'startsAt', label: 'Inicio', type: 'datetime', required: true },
    { name: 'endsAt', label: 'Fin (opcional)', type: 'datetime', required: false, nullable: true },
    { name: 'weight', label: 'Peso (1–100)', type: 'number', required: true },
  ],
  creatives: [
    { name: 'campaignId', label: 'Campaña', type: 'select', required: true },
    { name: 'kind', label: 'Tipo', type: 'select', required: true, options: ['TEXT', 'IMAGE'] },
    { name: 'headline', label: 'Titular (máx. 80)', type: 'text', required: true },
    { name: 'body', label: 'Texto (opcional, máx. 200)', type: 'text', required: false, nullable: true },
    { name: 'imageUrl', label: 'URL de imagen (https, solo IMAGE)', type: 'url', required: false, nullable: true },
    { name: 'targetUrl', label: 'URL de destino (https)', type: 'url', required: true },
    { name: 'active', label: 'Activo', type: 'checkbox', required: false },
  ],
};

/** The fields an edit form may show: the MUTABLE fields except the lifecycle one (changed through its own button). */
export const EDIT_FIELDS: Record<EntityKey, readonly FieldSpec[]> = {
  advertisers: [{ name: 'name', label: 'Nombre', type: 'text', required: true }],
  slots: [{ name: 'name', label: 'Nombre', type: 'text', required: true }],
  campaigns: [
    { name: 'name', label: 'Nombre', type: 'text', required: true },
    { name: 'startsAt', label: 'Inicio', type: 'datetime', required: true },
    { name: 'endsAt', label: 'Fin (vacío = sin fin)', type: 'datetime', required: false, nullable: true },
    { name: 'weight', label: 'Peso (1–100)', type: 'number', required: true },
  ],
  creatives: [
    { name: 'headline', label: 'Titular (máx. 80)', type: 'text', required: true },
    { name: 'body', label: 'Texto (vacío = sin texto)', type: 'text', required: false, nullable: true },
    { name: 'imageUrl', label: 'URL de imagen (https)', type: 'url', required: false, nullable: true },
    { name: 'targetUrl', label: 'URL de destino (https)', type: 'url', required: true },
  ],
};

const JSON_HEADERS = { 'Content-Type': 'application/json' } as const;
const init = (method: 'POST' | 'PATCH', body: Record<string, unknown>): RequestInit => ({ method, headers: JSON_HEADERS, credentials: 'same-origin', body: JSON.stringify(body) });

/** `datetime-local` text → UTC ISO (the browser reads it as local time). */
export const toIso = (local: string): string => new Date(local).toISOString();

/** UTC ISO → the local `YYYY-MM-DDTHH:mm` a `datetime-local` input shows. */
export function toLocalInput(iso: string): string {
  const date = new Date(iso);
  const pad = (value: number): string => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** Form values (strings; `true`/`false` for checkboxes) → the JSON body: only the listed specs, empty optional values omitted or `null`. */
export function bodyOf(specs: readonly FieldSpec[], values: Readonly<Record<string, string | boolean>>, mode: 'create' | 'edit'): Record<string, unknown> {
  const body: Record<string, unknown> = {};
  for (const spec of specs) {
    const value = values[spec.name];
    if (spec.type === 'checkbox') {
      body[spec.name] = value === true;
      continue;
    }
    const text = typeof value === 'string' ? value.trim() : '';
    if (text === '') {
      if (mode === 'edit' && spec.nullable === true) body[spec.name] = null;
      continue;
    }
    body[spec.name] = spec.type === 'number' ? Number(text) : spec.type === 'datetime' ? toIso(text) : text;
  }
  return body;
}

export const createRequest = (entity: EntityKey, values: Readonly<Record<string, string | boolean>>): RequestInit => init('POST', bodyOf(CREATE_FIELDS[entity], values, 'create'));
export const editRequest = (entity: EntityKey, values: Readonly<Record<string, string | boolean>>): RequestInit => init('PATCH', bodyOf(EDIT_FIELDS[entity], values, 'edit'));
/** Deactivate / reactivate: the lifecycle field alone (`active`; a campaign's `status` PAUSED / ACTIVE). */
export const lifecycleRequest = (entity: EntityKey, on: boolean): RequestInit =>
  init('PATCH', entity === 'campaigns' ? { status: on ? 'ACTIVE' : 'PAUSED' } : { active: on });
