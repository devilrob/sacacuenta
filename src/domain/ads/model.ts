/** Author: Roberto Martin — www.getconnection.us */

/**
 * Advertising domain model (ARC-ENT-12, ARC-ADS-3/6). Read-model shapes of the internal, first-party ad
 * tables created by `migrations/0005_ads.sql`, in the API's camelCase (ARC-API-9). This is data only: whether ads are
 * enabled, which creative a slot shows, how events are counted and the activation gate
 *  are later tasks. Advertising never feeds the calculation engine (ARC-ADS-6).
 *
 * Privacy: an impression or click is only its id, the creative, the slot, when it occurred and when it was
 * stored. It carries no user identifier of any kind — no `anon_ref`, raw or hashed user id, IP address, user agent,
 * cookie value, fingerprint, local-storage identifier or token.
 *
 * Ids are lowercase UUIDv4 from the injected id generator and timestamps UTC ISO-8601 with milliseconds and `Z` from
 * the injected clock (ARC-ENT-1, ARC-LAYER-1); this module reads neither. Booleans are `true`/`false` here and INTEGER
 * 0|1 in storage (ARC-ENT-1(d)).
 */

/** A lowercase UUIDv4 (ARC-ENT-1(a)). */
export type AdEntityId = string;
/** UTC ISO-8601 with milliseconds and `Z` (ARC-DB-5). */
export type AdTimestamp = string;

/** Campaign lifecycle (ARC-ENT-12); the only MUTABLE campaign column. */
export const CAMPAIGN_STATUSES = Object.freeze(['DRAFT', 'ACTIVE', 'PAUSED'] as const);
export type CampaignStatus = (typeof CAMPAIGN_STATUSES)[number];

/** Creative kinds (ARC-ENT-12): an IMAGE creative has an `imageUrl`, a TEXT creative has none. */
export const CREATIVE_KINDS = Object.freeze(['TEXT', 'IMAGE'] as const);
export type CreativeKind = (typeof CREATIVE_KINDS)[number];

/** ARC-ENT-12 limits, mirrored by the CHECK constraints of `0005_ads.sql`. */
export const AD_LIMITS = Object.freeze({
  /** `^[a-z][a-z0-9_]{2,31}$` */
  slotKeyMinLength: 3,
  slotKeyMaxLength: 32,
  advertiserNameMaxLength: 120,
  campaignWeightMin: 1,
  campaignWeightMax: 100,
  headlineMaxLength: 80,
  bodyMaxLength: 200,
});

/** `ad_slots`: a declared place where an ad may appear; `active` is MUTABLE. */
export interface AdSlot {
  readonly id: AdEntityId;
  readonly key: string;
  readonly name: string;
  readonly active: boolean;
  readonly createdAt: AdTimestamp;
}

/** `advertisers`: soft-deactivated through `active`, never deleted. */
export interface Advertiser {
  readonly id: AdEntityId;
  readonly name: string;
  readonly active: boolean;
  readonly createdAt: AdTimestamp;
}

/** `campaigns`: `status` is MUTABLE; `endsAt` `null` = open-ended, otherwise later than `startsAt`. */
export interface Campaign {
  readonly id: AdEntityId;
  readonly advertiserId: AdEntityId;
  readonly name: string;
  readonly status: CampaignStatus;
  readonly startsAt: AdTimestamp;
  readonly endsAt: AdTimestamp | null;
  /** 1–100. */
  readonly weight: number;
  readonly createdAt: AdTimestamp;
}

/** `campaign_slots`: one slot target of a campaign (the pair is unique). */
export interface CampaignSlot {
  readonly id: AdEntityId;
  readonly campaignId: AdEntityId;
  readonly slotId: AdEntityId;
  readonly createdAt: AdTimestamp;
}

/** `creatives`: https-only URLs; `active` is MUTABLE. */
export interface Creative {
  readonly id: AdEntityId;
  readonly campaignId: AdEntityId;
  readonly kind: CreativeKind;
  /** 1–80 characters. */
  readonly headline: string;
  /** 1–200 characters, or `null`. */
  readonly body: string | null;
  /** https; present iff `kind` is IMAGE. */
  readonly imageUrl: string | null;
  /** https. */
  readonly targetUrl: string;
  readonly active: boolean;
  readonly createdAt: AdTimestamp;
}

/** One `ad_impressions` or `ad_clicks` row: APPEND-ONLY, and no user identifier of any kind. */
export interface AdEvent {
  readonly id: AdEntityId;
  readonly creativeId: AdEntityId;
  readonly slotId: AdEntityId;
  readonly occurredAt: AdTimestamp;
  readonly createdAt: AdTimestamp;
}
