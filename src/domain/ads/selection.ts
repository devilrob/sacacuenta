/** Author: Roberto Martin — www.getconnection.us */
import type { AdClock, SlotCandidate } from './repository';

/**
 * Deterministic ad selection (ARC-ENT-12, ARC-ADS-3/6). Pure: time comes from the injected clock and chance
 * from the injected random source, so the same candidates, time and random value always choose the same creative. It
 * never reads the system clock, never draws its own random numbers, never touches storage and never feeds or reads
 * any calculation.
 *
 * Eligibility (every condition must hold), from the ARC-ENT-12 model:
 * - slot match: the candidate's slot has the requested key, and the slot is active;
 * - the campaign's advertiser is active (advertisers are soft-deactivated, never deleted);
 * - the campaign is `ACTIVE` (not `DRAFT` or `PAUSED`);
 * - active window: `startsAt <= now` and, when `endsAt` is set, `now < endsAt` (start inclusive, end exclusive);
 * - the creative is active.
 *
 * Weight is a campaign attribute (ARC-ENT-12, 1–100). A campaign is chosen with probability proportional to its weight
 * among the campaigns that have at least one eligible creative; its eligible creatives share that weight equally. One
 * random value `r` in `[0, 1)` decides both: `r × total weight` falls into exactly one campaign's interval, and the
 * position inside that interval picks the creative. Candidates are ordered by campaign id, then creative id, so input
 * order never changes the result.
 */

/** Injected random source: every call returns a number in `[0, 1)`. */
export interface AdRandom {
  next(): number;
}

export interface SelectionInput {
  readonly slotKey: string;
  readonly clock: AdClock;
  readonly random: AdRandom;
}

const byId = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** Is this candidate eligible for `slotKey` at `now` (an ISO-8601 UTC millisecond timestamp, ARC-DB-5)? */
export function isEligible(candidate: SlotCandidate, slotKey: string, now: string): boolean {
  const { slot, campaign, creative } = candidate;
  return (
    slot.key === slotKey &&
    slot.active &&
    candidate.advertiserActive &&
    campaign.status === 'ACTIVE' &&
    campaign.startsAt <= now &&
    (campaign.endsAt === null || now < campaign.endsAt) &&
    Number.isInteger(campaign.weight) &&
    campaign.weight >= 1 &&
    creative.campaignId === campaign.id &&
    creative.active
  );
}

/** The eligible candidates, in the deterministic order (campaign id, then creative id). */
export function eligibleCandidates(candidates: readonly SlotCandidate[], slotKey: string, clock: AdClock): SlotCandidate[] {
  const now = clock.now().toISOString();
  return candidates
    .filter((candidate) => isEligible(candidate, slotKey, now))
    .sort((a, b) => byId(a.campaign.id, b.campaign.id) || byId(a.creative.id, b.creative.id));
}

/** The chosen candidate, or `null` when none is eligible (then no random value is drawn). */
export function selectCandidate(candidates: readonly SlotCandidate[], input: SelectionInput): SlotCandidate | null {
  const eligible = eligibleCandidates(candidates, input.slotKey, input.clock);
  if (eligible.length === 0) return null;

  const groups: { weight: number; members: SlotCandidate[] }[] = [];
  for (const candidate of eligible) {
    const last = groups[groups.length - 1];
    if (last !== undefined && last.members[0]!.campaign.id === candidate.campaign.id) last.members.push(candidate);
    else groups.push({ weight: candidate.campaign.weight, members: [candidate] });
  }

  const r = input.random.next();
  if (!(Number.isFinite(r) && r >= 0 && r < 1)) throw new RangeError('ad random source must return a number in [0, 1)');

  const total = groups.reduce((sum, group) => sum + group.weight, 0);
  const point = r * total;
  let start = 0;
  for (const group of groups) {
    if (point < start + group.weight) {
      const within = (point - start) / group.weight;
      return group.members[Math.min(group.members.length - 1, Math.floor(within * group.members.length))]!;
    }
    start += group.weight;
  }
  const lastGroup = groups[groups.length - 1]!;
  return lastGroup.members[lastGroup.members.length - 1]!;
}
