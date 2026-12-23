/** Author: Roberto Martin — www.getconnection.us */
import { randomInt, randomUUID } from 'node:crypto';
import type { AdClock, SlotCandidate } from '../../domain/ads/repository';
import { selectCandidate, type AdRandom } from '../../domain/ads/selection';
import { readRuntimeConfig } from '../config';
import { openDatabase } from '../db';
import { createAdRepository } from '../db/ad-repository';
import { logLegacyLine } from '../log';
import { adsEnabled, runtimeAdsConfig, type AdsFlagConfig } from './flag';
import { issueTrackingTokens } from './tracking';

/**
 * Ad slot content for server-rendered pages (ARC-ADS-1/2/3/6). The startup-fixed `ADS_ENABLED` snapshot gates
 * everything: while it is off this returns `{ enabled: false, creative: null }` before any candidate lookup, so no ad
 * query runs. While it is on, it reads the slot's candidates (read-only), lets the pure domain selection choose one, and
 * returns only the fields a first-party creative renders with. It records nothing, sets no client state, calls no third
 * party and never feeds a calculation. Advertising is never required: any failure of the lookup renders nothing (one
 * redacted log line) instead of breaking the page.
 *
 * for the selected creative only, it also obtains the two per-render tracking tokens from `./tracking`
 * (the first-party click href and the impression token). Current eligibility decides selection and therefore issuance: an
 * ineligible creative is never selected, so it gets no new token. While ads are off, or with no selected creative, no token
 * is issued. The stored target stays server-side: the rendered link is the click href, never the target itself.
 */

/** What the slot renders: first-party text or image, linking to the first-party click route. */
export interface AdCreativeView {
  readonly headline: string;
  readonly body: string | null;
  /** https; present only for an IMAGE creative. */
  readonly imageUrl: string | null;
  /** `/api/ads/click?token=…`; the click route redirects to the stored https target. */
  readonly href: string;
  /** The impression token the post-render trigger sends once. */
  readonly impressionToken: string;
}

export interface AdSlotContent {
  readonly enabled: boolean;
  readonly creative: AdCreativeView | null;
}

export interface AdSlotOptions {
  /** Defaults to the startup-captured runtime configuration. */
  readonly config?: AdsFlagConfig;
  /** Reads the slot's candidates; defaults to the SQLite ad repository on the managed database. */
  readonly candidates?: (slotKey: string) => readonly SlotCandidate[];
  readonly clock?: AdClock;
  readonly random?: AdRandom;
  readonly log?: (line: string) => void;
}

const OFF: AdSlotContent = Object.freeze({ enabled: false, creative: null });
const systemClock: AdClock = { now: () => new Date() };
/** CSPRNG-backed uniform value in [0, 1) with 47 bits of resolution. */
const cryptoRandom: AdRandom = { next: () => randomInt(0, 2 ** 47) / 2 ** 47 };
const defaultLog = (line: string): void => logLegacyLine(line);

function defaultCandidates(slotKey: string): readonly SlotCandidate[] {
  const db = openDatabase({ dataDir: readRuntimeConfig().dataDir });
  return createAdRepository(db, { ids: { newId: () => randomUUID() }, clock: systemClock }).listSlotCandidates(slotKey);
}

/** An https URL without credentials, or `null` (the stored rule, checked again before rendering). */
function safeHttps(value: string | null): string | null {
  if (value === null) return null;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && url.username === '' && url.password === '' ? value : null;
  } catch {
    return null;
  }
}

function toView(candidate: SlotCandidate, clock: AdClock): AdCreativeView | null {
  const { creative } = candidate;
  const targetUrl = safeHttps(creative.targetUrl);
  const imageUrl = creative.kind === 'IMAGE' ? safeHttps(creative.imageUrl) : null;
  if (targetUrl === null || (creative.kind === 'IMAGE' && imageUrl === null)) return null;
  const tracking = issueTrackingTokens({ creativeId: creative.id, slotId: candidate.slot.id }, { clock });
  return Object.freeze({ headline: creative.headline, body: creative.body, imageUrl, href: tracking.clickHref, impressionToken: tracking.impressionToken });
}

export function loadAdSlot(slotKey: string, options: AdSlotOptions = {}): AdSlotContent {
  if (!adsEnabled(options.config ?? runtimeAdsConfig())) return OFF;
  try {
    const candidates = (options.candidates ?? defaultCandidates)(slotKey);
    const clock = options.clock ?? systemClock;
    const chosen = selectCandidate(candidates, { slotKey, clock, random: options.random ?? cryptoRandom });
    return Object.freeze({ enabled: true, creative: chosen === null ? null : toView(chosen, clock) });
  } catch {
    (options.log ?? defaultLog)(JSON.stringify({ level: 'error', msg: 'ad slot content unavailable' }));
    return Object.freeze({ enabled: true, creative: null });
  }
}
