/** Author: Roberto Martin — www.getconnection.us */
import type { AdEntityId, AdEvent, AdSlot, AdTimestamp, Advertiser, Campaign, CampaignSlot, CampaignStatus, Creative, CreativeKind } from './model';

/**
 * Persistence port for the internal ad tables (ARC-ENT-12, ARC-ADS-3, ARC-LAYER-2).
 * `src/server/db/ad-repository.ts` implements it. It only stores and reads rows: it does not decide whether ads are
 * enabled, choose a creative, issue or check tokens or limit rates, or enforce the
 * activation gate, and it knows nothing about HTTP, sessions or users.
 *
 * The only changes to a stored row are the columns ARC-ENT-12 marks MUTABLE (as classified): a
 * slot's or advertiser's `name` and `active`; a campaign's `name`, `status`, `starts_at`, `ends_at` and `weight`; a
 * creative's `headline`, `body`, `image_url`, `target_url` and `active`. Every other column is IMMUTABLE and no method here
 * can write it. Nothing is ever deleted through this port; impression and click events are
 * only appended and carry no user identifier. Ids and `createdAt` come from the injected id generator and
 * clock (ARC-ENT-1(a)/(b), ARC-LAYER-1). Invalid values are rejected by the schema's CHECK and foreign-key
 * constraints (the store is the backstop; input validation belongs to whichever later task accepts input). A lookup of
 * a missing id returns `null`.
 */

/** Injected id source (ARC-ENT-1(a)): every call returns a new lowercase UUIDv4. */
export interface AdIdGenerator {
  newId(): string;
}

/** Injected time (ARC-LAYER-1: the domain never reads the system clock). */
export interface AdClock {
  now(): Date;
}

export interface NewAdSlot {
  readonly key: string;
  readonly name: string;
  readonly active: boolean;
}

export interface NewAdvertiser {
  readonly name: string;
  readonly active: boolean;
}

export interface NewCampaign {
  readonly advertiserId: AdEntityId;
  readonly name: string;
  readonly status: CampaignStatus;
  readonly startsAt: AdTimestamp;
  readonly endsAt: AdTimestamp | null;
  readonly weight: number;
}

export interface NewCreative {
  readonly campaignId: AdEntityId;
  readonly kind: CreativeKind;
  readonly headline: string;
  readonly body: string | null;
  readonly imageUrl: string | null;
  readonly targetUrl: string;
  readonly active: boolean;
}

/**
 * One creative a slot could show (read-only): the slot with the requested key, one campaign that targets it,
 * whether that campaign's advertiser is active, and one creative of that campaign. Rows are returned unfiltered;
 * eligibility and the choice among them belong to `src/domain/ads/selection.ts`.
 */
export interface SlotCandidate {
  readonly slot: AdSlot;
  readonly advertiserActive: boolean;
  readonly campaign: Campaign;
  readonly creative: Creative;
}

/** An impression or click to append: which creative, in which slot, when (no user identifier). */
export interface NewAdEvent {
  readonly creativeId: AdEntityId;
  readonly slotId: AdEntityId;
  readonly occurredAt: AdTimestamp;
}

/**
 * One impression or click whose first use must be recorded exactly once. `useId` is the
 * 64-lowercase-hex keyed digest of the single-use id (never the raw value); `expiresAt` is that use's validity end.
 */
export interface SingleUseAdEvent {
  readonly kind: 'IMPRESSION' | 'CLICK';
  readonly useId: string;
  readonly expiresAt: AdTimestamp;
  readonly event: NewAdEvent;
}

/** `RECORDED`: this call made the one use and appended its event. `ALREADY_USED`: an earlier use exists; nothing was written. */
export type SingleUseOutcome = 'RECORDED' | 'ALREADY_USED';

/**
 * The post-create changes the admin layer may ask for, one allowlist per entity (ARC-ENT-12
 * MUTABLE columns only). A key that is not listed here does not exist in the type and is refused by the adapter; ids, the
 * slot key, parent foreign keys, `kind` and creation times cannot be changed. A field that is left out is left as it is.
 */
export interface AdSlotChanges {
  readonly name?: string;
  readonly active?: boolean;
}

export interface AdvertiserChanges {
  readonly name?: string;
  readonly active?: boolean;
}

export interface CampaignChanges {
  readonly name?: string;
  readonly status?: CampaignStatus;
  readonly startsAt?: AdTimestamp;
  readonly endsAt?: AdTimestamp | null;
  readonly weight?: number;
}

export interface CreativeChanges {
  readonly headline?: string;
  readonly body?: string | null;
  readonly imageUrl?: string | null;
  readonly targetUrl?: string;
  readonly active?: boolean;
}

/** Half-open UTC window `[from, to)` of observation times (ARC-DB-5 timestamps). */
export interface CampaignDayRange {
  readonly from: AdTimestamp;
  readonly to: AdTimestamp;
}

/**
 * Read aggregate: the impressions and clicks of one campaign on one UTC day (`YYYY-MM-DD` of
 * `occurred_at`). Counts only: no event id, creative or slot. A day without events has no row.
 */
export interface CampaignDayCounts {
  readonly campaignId: AdEntityId;
  readonly day: string;
  readonly impressions: number;
  readonly clicks: number;
}

export interface AdRepository {
  createSlot(input: NewAdSlot): AdSlot;
  getSlot(id: AdEntityId): AdSlot | null;
  setSlotActive(id: AdEntityId, active: boolean): AdSlot | null;

  createAdvertiser(input: NewAdvertiser): Advertiser;
  getAdvertiser(id: AdEntityId): Advertiser | null;
  setAdvertiserActive(id: AdEntityId, active: boolean): Advertiser | null;

  createCampaign(input: NewCampaign): Campaign;
  getCampaign(id: AdEntityId): Campaign | null;
  setCampaignStatus(id: AdEntityId, status: CampaignStatus): Campaign | null;

  /** Adds one slot target to a campaign; the (campaign, slot) pair is unique. */
  addCampaignSlot(campaignId: AdEntityId, slotId: AdEntityId): CampaignSlot;
  /** The campaign's slot targets, oldest first. */
  listCampaignSlots(campaignId: AdEntityId): CampaignSlot[];

  createCreative(input: NewCreative): Creative;
  getCreative(id: AdEntityId): Creative | null;
  setCreativeActive(id: AdEntityId, active: boolean): Creative | null;

  /**
   * Read-only: every (campaign, creative) pair whose campaign targets the slot with this key, whatever the
   * slot's, advertiser's, campaign's or creative's state, ordered by campaign id then creative id. Writes nothing.
   */
  listSlotCandidates(slotKey: string): SlotCandidate[];

  /**
   * Admin reads: every row of the entity, soft-deactivated ones included, oldest first (`created_at`, then id).
   * Read-only.
   */
  listSlots(): AdSlot[];
  listAdvertisers(): Advertiser[];
  listCampaigns(): Campaign[];
  listCreatives(): Creative[];

  /**
   * Changes exactly the named MUTABLE columns of one row and returns the row; `null` (nothing written) when the id
   * is missing. An empty `changes` writes nothing. A key outside the allowlist of the entity throws before any write.
   */
  updateSlot(id: AdEntityId, changes: AdSlotChanges): AdSlot | null;
  updateAdvertiser(id: AdEntityId, changes: AdvertiserChanges): Advertiser | null;
  updateCampaign(id: AdEntityId, changes: CampaignChanges): Campaign | null;
  updateCreative(id: AdEntityId, changes: CreativeChanges): Creative | null;

  /**
   * Read-only: impressions and clicks per campaign and UTC day for observations in `[from, to)`, ordered by
   * campaign id then day. Counts the existing first-party events only; writes nothing.
   */
  campaignDayCounts(range: CampaignDayRange): CampaignDayCounts[];

  /** Appends one impression (APPEND-ONLY). */
  recordImpression(input: NewAdEvent): AdEvent;
  /** Appends one click (APPEND-ONLY). */
  recordClick(input: NewAdEvent): AdEvent;

  /**
   * Atomically claims the single use (`ad_tracking_uses`, primary key (purpose, use id)) and appends
   * the impression or click, both or neither. An existing use yields `ALREADY_USED` and writes nothing; any other failure
   * throws and writes nothing. Uses that expired at least 600 s before `event.occurredAt` may be purged in the same step.
   */
  recordEventOnce(input: SingleUseAdEvent): SingleUseOutcome;
}
