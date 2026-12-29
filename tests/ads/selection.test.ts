/** Author: Roberto Martin — www.getconnection.us */
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import RatesPage from '../../src/app/rates/page';
import type { AdClock, AdRepository, SlotCandidate } from '../../src/domain/ads/repository';
import { eligibleCandidates, isEligible, selectCandidate, type AdRandom } from '../../src/domain/ads/selection';
import { loadAdSlot } from '../../src/server/ads/service';
import { closeDatabase, openDatabase } from '../../src/server/db';
import { createAdRepository } from '../../src/server/db/ad-repository';
import { AdSlot } from '../../src/ui/ads';
import { getDictionary } from '../../src/i18n';
import { installMigratedTemplate, newMigratedDataDir } from '../identity/support';

/**
 * Ad selection service and slot rendering (ARC-ADS-2/3/6, ARC-ENT-12). Rules:
 * exactly one slot, key `home_rate_summary_bottom`, on the
 * home page directly below the rate summary; the `/api/ads` stub is unchanged. Real-route/page tests that need the
 * startup-fixed flag run in fresh processes started by the runner at the bottom (`P07T03_SCENARIO` is set only there).
 */

installMigratedTemplate();

const root = join(__dirname, '../..');
const code = (file: string) => readFileSync(join(root, file), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
const specifiers = (file: string) => [...code(file).matchAll(/from\s+['"]([^'"]+)['"]/g)].map((m) => m[1]).sort();
const walk = (dir: string): string[] =>
  readdirSync(dir).flatMap((name) => (statSync(join(dir, name)).isDirectory() ? walk(join(dir, name)) : [join(dir, name)]));

const HOME_SLOT = 'home_rate_summary_bottom';
const LABEL = getDictionary().ads.label;
const SCENARIO = process.env['P07T03_SCENARIO'];
const FRESH = 'P07T03 fresh-process home scenario';
const T0 = '2027-01-01T00:00:00.000Z';
const at = (iso: string): AdClock => ({ now: () => new Date(iso) });

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

/** A random source returning the given values in order, recording each draw. */
function fixedRandom(...values: number[]): AdRandom & { draws: number } {
  const queue = [...values];
  const source = {
    draws: 0,
    next(): number {
      source.draws += 1;
      const value = queue.shift();
      if (value === undefined) throw new Error('test random exhausted');
      return value;
    },
  };
  return source;
}

type CandidateSpec = Partial<{
  slotKey: string;
  slotActive: boolean;
  advertiserActive: boolean;
  campaignId: string;
  status: 'DRAFT' | 'ACTIVE' | 'PAUSED';
  startsAt: string;
  endsAt: string | null;
  weight: number;
  creativeId: string;
  creativeActive: boolean;
  imageUrl: string | null;
  targetUrl: string;
  headline: string;
  body: string | null;
}>;

function candidate(spec: CandidateSpec = {}): SlotCandidate {
  const campaignId = spec.campaignId ?? 'campaign-a';
  const imageUrl = spec.imageUrl ?? null;
  return {
    slot: { id: 'slot-1', key: spec.slotKey ?? HOME_SLOT, name: 'Inicio', active: spec.slotActive ?? true, createdAt: T0 },
    advertiserActive: spec.advertiserActive ?? true,
    campaign: {
      id: campaignId,
      advertiserId: 'advertiser-1',
      name: 'C',
      status: spec.status ?? 'ACTIVE',
      startsAt: spec.startsAt ?? '2026-12-01T00:00:00.000Z',
      endsAt: spec.endsAt === undefined ? null : spec.endsAt,
      weight: spec.weight ?? 1,
      createdAt: T0,
    },
    creative: {
      id: spec.creativeId ?? `${campaignId}-creative`,
      campaignId,
      kind: imageUrl === null ? 'TEXT' : 'IMAGE',
      headline: spec.headline ?? 'Oferta',
      body: spec.body === undefined ? null : spec.body,
      imageUrl,
      targetUrl: spec.targetUrl ?? 'https://example.com/oferta',
      active: spec.creativeActive ?? true,
      createdAt: T0,
    },
  };
}

const pick = (candidates: readonly SlotCandidate[], r: number, clock = at(T0), slotKey = HOME_SLOT) =>
  selectCandidate(candidates, { slotKey, clock, random: fixedRandom(r) })?.creative.id ?? null;

/** Every SQL statement of this process goes through these driver methods. */
function spyOnSql() {
  const prepare = vi.spyOn(DatabaseSync.prototype, 'prepare');
  const exec = vi.spyOn(DatabaseSync.prototype, 'exec');
  return () => [...prepare.mock.calls, ...exec.mock.calls].map((call) => String(call[0]));
}
const AD_TABLES = /\b(ad_slots|advertisers|campaigns|campaign_slots|creatives|ad_impressions|ad_clicks)\b/;

/** Seeds one slot, one advertiser and one ACTIVE campaign targeting it; returns the repository and ids. */
function seedSlot(repo: AdRepository, slotKey: string, campaign: Partial<{ weight: number; status: 'DRAFT' | 'ACTIVE' | 'PAUSED'; endsAt: string | null }> = {}) {
  const slot = repo.createSlot({ key: slotKey, name: slotKey, active: true });
  const advertiser = repo.createAdvertiser({ name: 'Anunciante', active: true });
  const created = repo.createCampaign({
    advertiserId: advertiser.id,
    name: 'Campaña',
    status: campaign.status ?? 'ACTIVE',
    startsAt: '2020-01-01T00:00:00.000Z',
    endsAt: campaign.endsAt ?? null,
    weight: campaign.weight ?? 1,
  });
  repo.addCampaignSlot(created.id, slot.id);
  return { slot, advertiser, campaign: created };
}

const repoOn = (dataDir: string) => createAdRepository(openDatabase({ dataDir }), { ids: { newId: () => randomUUID() }, clock: at(T0) });

describe('Selection: eligibility (ARC-ENT-12; injected clock)', () => {
  it('no candidate → null, and no random value is drawn', () => {
    const random = fixedRandom(0.5);
    expect(selectCandidate([], { slotKey: HOME_SLOT, clock: at(T0), random })).toBeNull();
    expect(selectCandidate([candidate({ slotKey: 'other_slot' })], { slotKey: HOME_SLOT, clock: at(T0), random })).toBeNull();
    expect(random.draws).toBe(0);
  });

  it('one eligible candidate is chosen for every random value', () => {
    for (const r of [0, 0.25, 0.5, 0.999999]) expect(pick([candidate()], r)).toBe('campaign-a-creative');
  });

  it('slot match: another slot key, or an inactive slot, is excluded', () => {
    expect(pick([candidate({ slotKey: 'home_top' })], 0)).toBeNull();
    expect(pick([candidate({ slotActive: false })], 0)).toBeNull();
    expect(pick([candidate({ slotKey: 'home_top' })], 0, at(T0), 'home_top')).toBe('campaign-a-creative');
  });

  it('an inactive advertiser, a DRAFT or PAUSED campaign, or an inactive creative is excluded', () => {
    expect(pick([candidate({ advertiserActive: false })], 0)).toBeNull();
    expect(pick([candidate({ status: 'DRAFT' })], 0)).toBeNull();
    expect(pick([candidate({ status: 'PAUSED' })], 0)).toBeNull();
    expect(pick([candidate({ creativeActive: false })], 0)).toBeNull();
  });

  it('active window: start inclusive, end exclusive, open end never expires (millisecond edges)', () => {
    const windowed = candidate({ startsAt: '2027-01-01T00:00:00.000Z', endsAt: '2027-02-01T00:00:00.000Z' });
    expect(pick([windowed], 0, at('2026-12-31T23:59:59.999Z'))).toBeNull(); // not yet active
    expect(pick([windowed], 0, at('2027-01-01T00:00:00.000Z'))).toBe('campaign-a-creative'); // starts now
    expect(pick([windowed], 0, at('2027-01-31T23:59:59.999Z'))).toBe('campaign-a-creative');
    expect(pick([windowed], 0, at('2027-02-01T00:00:00.000Z'))).toBeNull(); // expired at endsAt
    const open = candidate({ startsAt: '2027-01-01T00:00:00.000Z', endsAt: null });
    expect(pick([open], 0, at('2099-12-31T23:59:59.999Z'))).toBe('campaign-a-creative');
    expect(isEligible(windowed, HOME_SLOT, '2027-02-01T00:00:00.000Z')).toBe(false);
  });

  it('a candidate whose creative belongs to another campaign or whose weight is outside 1–100 is never eligible', () => {
    const mismatched = candidate();
    const broken = { ...mismatched, creative: { ...mismatched.creative, campaignId: 'someone-else' } };
    expect(pick([broken], 0)).toBeNull();
    expect(pick([candidate({ weight: 0 })], 0)).toBeNull();
  });

  it('eligibleCandidates orders by campaign id, then creative id, whatever the input order', () => {
    const list = [candidate({ campaignId: 'b', creativeId: 'b2' }), candidate({ campaignId: 'a', creativeId: 'a1' }), candidate({ campaignId: 'b', creativeId: 'b1' })];
    const ids = (c: SlotCandidate[]) => c.map((x) => x.creative.id);
    expect(ids(eligibleCandidates(list, HOME_SLOT, at(T0)))).toEqual(['a1', 'b1', 'b2']);
    expect(ids(eligibleCandidates([...list].reverse(), HOME_SLOT, at(T0)))).toEqual(['a1', 'b1', 'b2']);
  });
});

describe('Selection: weight and injected random (deterministic boundaries)', () => {
  const a = candidate({ campaignId: 'a', creativeId: 'a1', weight: 1 });
  const b = candidate({ campaignId: 'b', creativeId: 'b1', weight: 3 });

  it('a campaign is chosen in proportion to its weight: weights 1 and 3 split [0, 1) at 0.25', () => {
    expect(pick([a, b], 0)).toBe('a1');
    expect(pick([a, b], 0.2499999)).toBe('a1');
    expect(pick([a, b], 0.25)).toBe('b1');
    expect(pick([a, b], 0.999999)).toBe('b1');
    expect(pick([b, a], 0.2499999)).toBe('a1'); // input order does not matter
  });

  it("a campaign's eligible creatives share its weight equally", () => {
    const c1 = candidate({ campaignId: 'c', creativeId: 'c1', weight: 2 });
    const c2 = candidate({ campaignId: 'c', creativeId: 'c2', weight: 2 });
    expect(pick([c1, c2], 0)).toBe('c1');
    expect(pick([c1, c2], 0.4999999)).toBe('c1');
    expect(pick([c1, c2], 0.5)).toBe('c2');
    expect(pick([c2, c1], 0.999999)).toBe('c2');
  });

  it('ineligible candidates carry no weight', () => {
    const paused = candidate({ campaignId: 'z', creativeId: 'z1', weight: 100, status: 'PAUSED' });
    for (const r of [0, 0.5, 0.999999]) expect(pick([a, paused], r)).toBe('a1');
  });

  it('draws exactly one value from the injected source per selection, and rejects values outside [0, 1)', () => {
    const random = fixedRandom(0.3);
    expect(selectCandidate([a, b], { slotKey: HOME_SLOT, clock: at(T0), random })?.creative.id).toBe('b1');
    expect(random.draws).toBe(1);
    for (const bad of [1, -0.1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => selectCandidate([a], { slotKey: HOME_SLOT, clock: at(T0), random: fixedRandom(bad) }), String(bad)).toThrow(RangeError);
    }
  });

  it('the domain reads no clock, no random and no storage of its own (ARC-LAYER-1, ARC-ADS-6)', () => {
    const text = code('src/domain/ads/selection.ts');
    expect(specifiers('src/domain/ads/selection.ts')).toEqual(['./repository']);
    expect(text).not.toMatch(/Date\.now|new Date\(|Math\.random|crypto|process\.|require\(|domain\/calc|fetch\(/);
  });
});

describe('Read-only slot candidates (AdRepository.listSlotCandidates on the real SQLite schema)', () => {
  it('returns every campaign/creative pair targeting the key, unfiltered, ordered by campaign id then creative id; nothing else', () => {
    const dataDir = newMigratedDataDir();
    const repo = repoOn(dataDir);
    const home = seedSlot(repo, HOME_SLOT);
    const paused = seedSlot(repo, 'home_paused_slot', { status: 'PAUSED' });
    repo.addCampaignSlot(paused.campaign.id, home.slot.id);
    const other = seedSlot(repo, 'other_slot');
    const text = repo.createCreative({ campaignId: home.campaign.id, kind: 'TEXT', headline: 'Texto', body: 'Cuerpo', imageUrl: null, targetUrl: 'https://example.com/t', active: true });
    const image = repo.createCreative({ campaignId: home.campaign.id, kind: 'IMAGE', headline: 'Imagen', body: null, imageUrl: 'https://cdn.example.com/i.png', targetUrl: 'https://example.com/i', active: false });
    const pausedCreative = repo.createCreative({ campaignId: paused.campaign.id, kind: 'TEXT', headline: 'Pausa', body: null, imageUrl: null, targetUrl: 'https://example.com/p', active: true });
    repo.createCreative({ campaignId: other.campaign.id, kind: 'TEXT', headline: 'Otro', body: null, imageUrl: null, targetUrl: 'https://example.com/o', active: true });

    const rows = repo.listSlotCandidates(HOME_SLOT);
    const expected = [
      { campaign: home.campaign, creative: text },
      { campaign: home.campaign, creative: image },
      { campaign: paused.campaign, creative: pausedCreative },
    ].sort((x, y) => (x.campaign.id < y.campaign.id ? -1 : x.campaign.id > y.campaign.id ? 1 : x.creative.id < y.creative.id ? -1 : 1));
    expect(rows.map((r) => [r.campaign.id, r.creative.id])).toEqual(expected.map((e) => [e.campaign.id, e.creative.id]));
    for (const row of rows) {
      expect(row.slot).toEqual(home.slot);
      expect(row.advertiserActive).toBe(true);
    }
    expect(rows.find((r) => r.creative.id === image.id)?.creative).toEqual(image);
    expect(rows.find((r) => r.campaign.id === paused.campaign.id)?.campaign).toEqual({ ...paused.campaign });
    expect(repo.listSlotCandidates('no_such_slot')).toEqual([]);
  });

  it('is read-only: only SELECT statements run, and no ad row or event changes (append-only events)', () => {
    const dataDir = newMigratedDataDir();
    const repo = repoOn(dataDir);
    const home = seedSlot(repo, HOME_SLOT);
    repo.createCreative({ campaignId: home.campaign.id, kind: 'TEXT', headline: 'Texto', body: null, imageUrl: null, targetUrl: 'https://example.com/t', active: true });
    const counts = () => {
      const db = new DatabaseSync(join(dataDir, 'sacacuenta.sqlite'), { readOnly: true });
      try {
        return ['ad_slots', 'advertisers', 'campaigns', 'campaign_slots', 'creatives', 'ad_impressions', 'ad_clicks'].map((t) => (db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get() as { n: number }).n);
      } finally {
        db.close();
      }
    };
    const before = counts();
    const statements = spyOnSql();
    expect(repo.listSlotCandidates(HOME_SLOT)).toHaveLength(1);
    const seen = statements();
    vi.restoreAllMocks();
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatch(/^SELECT\b/);
    expect(seen[0]).not.toMatch(/\b(INSERT|UPDATE|DELETE|REPLACE|CREATE|DROP|ALTER)\b/i);
    expect(counts()).toEqual(before);
    expect(before.slice(5)).toEqual([0, 0]);
  });
});

describe('Service: loadAdSlot (ADS_ENABLED gate, first-party creatives only)', () => {
  const text = candidate({ headline: 'Texto', body: 'Cuerpo', targetUrl: 'https://example.com/t' });
  /** Shape of the per-render tracking fields; their content is proven in tests/ads/tracking.test.ts. */
  const TOKEN = expect.stringMatching(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/);
  const CLICK_HREF = expect.stringMatching(/^\/api\/ads\/click\?token=[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/);

  it('OFF: nothing is looked up — the candidate reader is never called and no SQL runs (positive control counts a real query)', () => {
    const dataDir = newMigratedDataDir();
    const statements = spyOnSql();
    openDatabase({ dataDir }).ping(); // positive control
    expect(statements().length).toBeGreaterThan(0);
    const before = statements().length;
    const reader = vi.fn(() => [text]);
    expect(loadAdSlot(HOME_SLOT, { config: { adsEnabled: false }, candidates: reader })).toEqual({ enabled: false, creative: null });
    vi.stubEnv('DATA_DIR', dataDir);
    expect(loadAdSlot(HOME_SLOT)).toEqual({ enabled: false, creative: null }); // no startup capture in this process: fail-closed OFF
    expect(reader).not.toHaveBeenCalled();
    expect(statements().length).toBe(before);
  });

  it('ON: returns only the renderable fields of the chosen creative, using the injected clock and random', () => {
    const b = candidate({ campaignId: 'b', creativeId: 'b1', weight: 3, headline: 'B', imageUrl: 'https://cdn.example.com/b.png' });
    const a = candidate({ campaignId: 'a', creativeId: 'a1', weight: 1, headline: 'A' });
    const random = fixedRandom(0.5);
    expect(loadAdSlot(HOME_SLOT, { config: { adsEnabled: true }, candidates: () => [a, b], clock: at(T0), random })).toEqual({
      enabled: true,
      // The stored target stays server-side; the view carries the per-render click href and impression token.
      creative: { headline: 'B', body: null, imageUrl: 'https://cdn.example.com/b.png', href: CLICK_HREF, impressionToken: TOKEN },
    });
    expect(random.draws).toBe(1);
    const reader = vi.fn(() => [text]);
    expect(loadAdSlot(HOME_SLOT, { config: { adsEnabled: true }, candidates: reader, clock: at(T0), random: fixedRandom(0) }).creative).toEqual({
      headline: 'Texto',
      body: 'Cuerpo',
      imageUrl: null,
      href: CLICK_HREF,
      impressionToken: TOKEN,
    });
    expect(reader).toHaveBeenCalledWith(HOME_SLOT);
  });

  it('ON with no eligible creative: enabled, creative null', () => {
    const expired = candidate({ endsAt: '2026-12-31T00:00:00.000Z' });
    expect(loadAdSlot(HOME_SLOT, { config: { adsEnabled: true }, candidates: () => [expired], clock: at(T0), random: fixedRandom(0) })).toEqual({ enabled: true, creative: null });
  });

  it('renders only https targets and images without credentials (the stored rule is re-checked)', () => {
    for (const bad of [{ targetUrl: 'http://example.com/' }, { targetUrl: 'javascript:alert(1)' }, { targetUrl: 'https://user:pw@example.com/' }, { imageUrl: 'http://cdn.example.com/x.png' }, { imageUrl: 'data:image/png;base64,AA' }]) {
      const view = loadAdSlot(HOME_SLOT, { config: { adsEnabled: true }, candidates: () => [candidate(bad)], clock: at(T0), random: fixedRandom(0) });
      expect(view, JSON.stringify(bad)).toEqual({ enabled: true, creative: null });
    }
  });

  it('a failing lookup never breaks the page: creative null, one redacted log line without details', () => {
    const log = vi.fn();
    const view = loadAdSlot(HOME_SLOT, { config: { adsEnabled: true }, candidates: () => { throw new Error('CANARY-db-detail /data/x'); }, log });
    expect(view).toEqual({ enabled: true, creative: null });
    expect(log).toHaveBeenCalledTimes(1);
    expect(String(log.mock.calls[0]![0])).not.toMatch(/CANARY|\/data/);
  });

  it('default wiring ON over the real database: SELECT only, events untouched', () => {
    const dataDir = newMigratedDataDir();
    const repo = repoOn(dataDir);
    const home = seedSlot(repo, HOME_SLOT);
    repo.createCreative({ campaignId: home.campaign.id, kind: 'TEXT', headline: 'Real', body: null, imageUrl: null, targetUrl: 'https://example.com/r', active: true });
    vi.stubEnv('DATA_DIR', dataDir);
    const statements = spyOnSql();
    const view = loadAdSlot(HOME_SLOT, { config: { adsEnabled: true }, clock: at(T0), random: fixedRandom(0) });
    const adSql = statements().filter((s) => AD_TABLES.test(s));
    expect(view.creative?.headline).toBe('Real');
    expect(adSql.length).toBeGreaterThan(0);
    for (const s of adSql) expect(s).toMatch(/^SELECT\b/);
  });

  it('the service and the domain record nothing and reach no third party (ARC-ADS-3)', () => {
    for (const file of ['src/server/ads/service.ts', 'src/domain/ads/selection.ts']) {
      expect(code(file), file).not.toMatch(/recordImpression|recordClick|INSERT|UPDATE\s|DELETE\s|fetch\(|cookie|localStorage|sessionStorage|<script|http:\/\//i);
    }
    expect(specifiers('src/server/ads/service.ts')).toEqual(['../../domain/ads/repository', '../../domain/ads/selection', '../config', '../db', '../db/ad-repository', '../log', './flag', './tracking', 'node:crypto']); // ./tracking is token issuance only; ../log is the logger
  });
});

describe('AdSlot rendering (ARC-ADS-2/3): visible "Publicidad", sanitized text or <img>, sponsored link', () => {
  const textCreative = { headline: 'Texto', body: 'Cuerpo', imageUrl: null, href: '/api/ads/click?token=t1' }; // Server-provided click href
  const render = (props: Parameters<typeof AdSlot>[0]) => renderToStaticMarkup(createElement(AdSlot, props));

  it('text creative: labelled region, label first, one link with rel="sponsored noopener"', () => {
    expect(LABEL).toBe('Publicidad');
    expect(render({ slot: HOME_SLOT, enabled: true, label: LABEL, creative: textCreative })).toBe(
      `<aside class="ad-slot" data-ad-slot="${HOME_SLOT}" aria-label="Publicidad"><p class="ad-slot__label">Publicidad</p>` +
        '<a class="ad-slot__link" href="/api/ads/click?token=t1" rel="sponsored noopener"><span class="ad-slot__headline">Texto</span><span class="ad-slot__body">Cuerpo</span></a></aside>',
    );
  });

  it('image creative: an <img> with the headline as alt text, inside the same sponsored link (React adds only its own preload hint for that image)', () => {
    const html = render({ slot: HOME_SLOT, enabled: true, label: LABEL, creative: { headline: 'Imagen', body: null, imageUrl: 'https://cdn.example.com/i.png', href: '/api/ads/click?token=i1' } });
    expect(html).toBe(
      '<link rel="preload" as="image" href="https://cdn.example.com/i.png"/>' +
        `<aside class="ad-slot" data-ad-slot="${HOME_SLOT}" aria-label="Publicidad"><p class="ad-slot__label">Publicidad</p>` +
        '<a class="ad-slot__link" href="/api/ads/click?token=i1" rel="sponsored noopener"><img class="ad-slot__image" src="https://cdn.example.com/i.png" alt="Imagen"/></a></aside>',
    );
  });

  it('creative text is escaped, never markup; no script, handler, frame or target attribute', () => {
    const html = render({ slot: HOME_SLOT, enabled: true, label: LABEL, creative: { headline: '<script>alert(1)</script>', body: '<b onclick="x">b</b>', imageUrl: null, href: '/api/ads/click?q="><x' } });
    const tags = html.match(/<[^>]*>/g) ?? [];
    expect(tags.map((t) => t.match(/^<\/?([a-z]+)/)?.[1])).toEqual(['aside', 'p', 'p', 'a', 'span', 'span', 'span', 'span', 'a', 'aside']);
    for (const tag of tags) expect(tag).not.toMatch(/\son[a-z]+=|\starget=/i);
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).toContain('&lt;b onclick=&quot;x&quot;&gt;b&lt;/b&gt;');
    expect(html).toContain('href="/api/ads/click?q=&quot;&gt;&lt;x"');
  });

  it('renders nothing — no label alone, no empty frame — when off, without a creative or without the label', () => {
    expect(render({ slot: HOME_SLOT, enabled: false, label: LABEL, creative: textCreative })).toBe('');
    expect(render({ slot: HOME_SLOT, enabled: true, label: LABEL, creative: null })).toBe('');
    expect(render({ slot: HOME_SLOT, enabled: true, label: '', creative: textCreative })).toBe('');
  });
});

describe('Placement: exactly one slot, home_rate_summary_bottom, directly below the rate summary (project decision)', () => {
  it('the home page declares the project-decided key once and renders one AdSlot right after RatesLanding', () => {
    const page = code('src/app/rates/page.tsx');
    expect(page.match(/const HOME_AD_SLOT = '([^']+)';/)?.[1]).toBe('home_rate_summary_bottom');
    expect(page.match(/<AdSlot\b/g)).toHaveLength(1);
    expect(page).toMatch(/loadAdSlot\(HOME_AD_SLOT\)/);
    expect(page).toMatch(/<RatesLanding [^>]*\/>\s*<AdSlot slot=\{HOME_AD_SLOT\}/);
    expect(page.match(/'[a-z][a-z0-9_]{2,31}_(bottom|top|slot)'/g)).toEqual(["'home_rate_summary_bottom'"]);
  });

  it('no source file uses the superseded agent-chosen key', () => {
    const superseded = ['home', 'below', 'rates'].join('_');
    for (const file of walk(join(root, 'src'))) expect(readFileSync(file, 'utf8'), relative(root, file)).not.toContain(superseded);
  });

  it('ARC-ADS-6: no calculation or price code knows about ads, and the ad code imports nothing from them', () => {
    const calcish = ['src/domain/calc', 'src/app/calculator', 'src/ui/calculator', 'src/app/products', 'src/ui/products', 'src/ui/rates', 'src/server/rates'].flatMap((d) => walk(join(root, d)));
    for (const file of calcish) expect(code(relative(root, file)), relative(root, file)).not.toMatch(/\bads\b|AdSlot|loadAdSlot|ad_slots|creative/i);
    for (const file of ['src/domain/ads/selection.ts', 'src/server/ads/service.ts', 'src/ui/ads/AdSlot.tsx']) {
      expect(specifiers(file).filter((s) => /calc|rates|calculator|products|inventory/.test(s)), file).toEqual([]);
    }
  });

  it('without the startup capture (fail-closed OFF) the real page shows no slot and runs no ad SQL, even with an eligible creative and ADS_ENABLED=true', async () => {
    const dataDir = newMigratedDataDir();
    const repo = repoOn(dataDir);
    const home = seedSlot(repo, HOME_SLOT);
    repo.createCreative({ campaignId: home.campaign.id, kind: 'TEXT', headline: 'Visible si ON', body: null, imageUrl: null, targetUrl: 'https://example.com/v', active: true });
    vi.stubEnv('DATA_DIR', dataDir);
    vi.stubEnv('RATE_PROVIDER', 'mock');
    vi.stubEnv('ADS_ENABLED', 'true');
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const statements = spyOnSql();
    const markup = renderToStaticMarkup(await RatesPage());
    expect(markup).not.toMatch(/ad-slot|data-ad-|Publicidad|Visible si ON/);
    expect(statements().some((s) => /rate_snapshots/.test(s))).toBe(true); // positive control: the page did query
    expect(statements().filter((s) => AD_TABLES.test(s))).toEqual([]);
    expect(markup.endsWith('</section>')).toBe(true);
  });
});

describe.skipIf(SCENARIO !== undefined)('The real home page after the real startup hook (fresh process per ADS_ENABLED)', () => {
  it.each(['false', 'true'] as const)('startup ADS_ENABLED %s: slot absent when off; below the rate summary with the chosen creative when on', (scenario) => {
    const dataDir = mkdtempSync(join(tmpdir(), 'sacacuenta-ads-home-'));
    try {
      const env: NodeJS.ProcessEnv = { ...process.env, P07T03_SCENARIO: scenario, ADS_ENABLED: scenario, NEXT_RUNTIME: 'nodejs', DATA_DIR: dataDir, RATE_PROVIDER: 'mock', NO_COLOR: '1', FORCE_COLOR: '0' };
      for (const key of Object.keys(env)) if (/^(VITEST|__VITEST|TINYPOOL)/.test(key)) delete env[key];
      const run = spawnSync(process.execPath, [join(root, 'node_modules/vitest/vitest.mjs'), 'run', 'tests/ads/selection.test.ts', '-t', FRESH], { cwd: root, env, encoding: 'utf8', timeout: 120_000 });
      const output = `${run.stdout}${run.stderr}`;
      expect(run.status, output).toBe(0);
      expect(output, output).toMatch(/Tests\s+3 passed/);
      expect(output, output).not.toMatch(/\d+ failed/);
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  }, 150_000);
});

if (SCENARIO !== undefined) describe(FRESH, () => {
  const on = SCENARIO === 'true';
  const dataDir = process.env['DATA_DIR']!;
  const renderHome = async () => renderToStaticMarkup(await RatesPage());
  const main = (markup: string) => markup;
  const cards = (markup: string) => (markup.match(/class="rate-card" data-code=/g) ?? []).length;
  const events = () => {
    const db = new DatabaseSync(join(dataDir, 'sacacuenta.sqlite'), { readOnly: true });
    try {
      return ['ad_impressions', 'ad_clicks'].map((t) => (db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get() as { n: number }).n);
    } finally {
      db.close();
    }
  };

  it('startup captures the flag and migrates; with no eligible creative the page is the rate summary alone', async () => {
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const { register } = await import('../../src/instrumentation');
    await register();
    const markup = await renderHome();
    expect(cards(markup)).toBe(7);
    expect(main(markup).startsWith('<section class="rates">')).toBe(true);
    expect(markup.endsWith('</section>')).toBe(true);
    expect(markup).not.toMatch(/ad-slot|data-ad-|Publicidad/);
  });

  it('with an eligible text creative: ON renders it directly below the rate summary; OFF renders nothing and runs no ad SQL', async () => {
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const repo = createAdRepository(openDatabase({ dataDir }), { ids: { newId: () => randomUUID() }, clock: { now: () => new Date() } });
    const home = seedSlot(repo, HOME_SLOT);
    repo.createCreative({ campaignId: home.campaign.id, kind: 'TEXT', headline: 'Anuncio <b>propio</b>', body: 'Texto', imageUrl: null, targetUrl: 'https://example.com/propio', active: true });
    const decoy = seedSlot(repo, 'other_slot');
    repo.createCreative({ campaignId: decoy.campaign.id, kind: 'TEXT', headline: 'Otro espacio', body: null, imageUrl: null, targetUrl: 'https://example.com/otro', active: true });
    closeDatabase();
    process.env['ADS_ENABLED'] = on ? 'false' : 'true'; // a post-startup change must not matter
    const statements = spyOnSql();
    const markup = await renderHome();
    const adSql = statements().filter((s) => AD_TABLES.test(s));
    expect(cards(markup)).toBe(7);
    if (on) {
      const at = markup.indexOf('<aside class="ad-slot"');
      expect(markup.slice(0, at).endsWith('</section>')).toBe(true); // immediately after the rate summary, not inside it
      // the link is the first-party click route with this render's click token; the impression trigger renders nothing.
      expect(markup.slice(at)).toMatch(
        /^<aside class="ad-slot" data-ad-slot="home_rate_summary_bottom" aria-label="Publicidad"><p class="ad-slot__label">Publicidad<\/p><a class="ad-slot__link" href="\/api\/ads\/click\?token=[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}" rel="sponsored noopener"><span class="ad-slot__headline">Anuncio &lt;b&gt;propio&lt;\/b&gt;<\/span><span class="ad-slot__body">Texto<\/span><\/a><\/aside>$/,
      );
      expect(markup).not.toContain('https://example.com/propio'); // the stored target is never rendered
      expect(markup).not.toContain('Otro espacio');
      expect(adSql.length).toBeGreaterThan(0);
      for (const s of adSql) expect(s).toMatch(/^SELECT\b/);
    } else {
      expect(markup).not.toMatch(/ad-slot|data-ad-|Publicidad|Anuncio/);
      expect(markup.endsWith('</section>')).toBe(true);
      expect(adSql).toEqual([]);
    }
    expect(events()).toEqual([0, 0]);
  });

  it('with an eligible image creative instead: ON renders the <img> in the sponsored link; OFF still nothing', async () => {
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const repo = createAdRepository(openDatabase({ dataDir }), { ids: { newId: () => randomUUID() }, clock: { now: () => new Date() } });
    for (const row of repo.listSlotCandidates(HOME_SLOT)) repo.setCreativeActive(row.creative.id, false);
    const campaign = repo.listSlotCandidates(HOME_SLOT)[0]!.campaign;
    repo.createCreative({ campaignId: campaign.id, kind: 'IMAGE', headline: 'Imagen propia', body: null, imageUrl: 'https://cdn.example.com/propia.png', targetUrl: 'https://example.com/imagen', active: true });
    closeDatabase();
    const markup = await renderHome();
    if (on) {
      expect(markup).toMatch(
        /<a class="ad-slot__link" href="\/api\/ads\/click\?token=[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}" rel="sponsored noopener"><img class="ad-slot__image" src="https:\/\/cdn\.example\.com\/propia\.png" alt="Imagen propia"\/><\/a><\/aside>/,
      );
      expect(markup).not.toContain('https://example.com/imagen');
      expect(markup.match(/<aside class="ad-slot"/g)).toHaveLength(1);
    } else {
      expect(markup).not.toMatch(/ad-slot|<img|Publicidad/);
    }
    expect(events()).toEqual([0, 0]);
  });
});
