/** Author: Roberto Martin — www.getconnection.us */
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ProviderAnswer, ProviderQuota, PublishedInstrument } from '../../src/domain/rates/catalog';
import { createManualRateService } from '../../src/domain/rates/manual';
import type { EltoqueCredential } from '../../src/server/config';
import { closeDatabase, openDatabase } from '../../src/server/db';
import { createInstrumentRepository } from '../../src/server/db/instrument-repository';
import { createManualRateRepository } from '../../src/server/db/manual-rate-repository';
import { runMigrations } from '../../src/server/db/migrate';
import { createProviderHealthRepository } from '../../src/server/db/provider-health-repository';
import { createRateSnapshotRepository } from '../../src/server/db/rate-repository';
import { quotableCodes } from '../../src/server/rates/currencies';
import { createStoredRateService } from '../../src/server/rates/stored-service';
import { createProviderSync, type ProviderSync } from '../../src/server/rates/sync';

/** A real database with the real repositories and services, a scripted provider and a clock the test moves. Nothing uses the network. */

export const T0 = Date.UTC(2030, 0, 15, 12, 0, 0);
export const INTERVAL = 600;
export const iso = (ms: number): string => new Date(ms).toISOString();

export const instrument = (code: string, cupPerUnit: string | null, extra: Partial<PublishedInstrument> = {}): PublishedInstrument => ({
  code,
  name: `Nombre ${code}`,
  kind: cupPerUnit === null ? 'CRYPTO' : 'CURRENCY',
  calculation: 'MEDIAN',
  cupPerUnit,
  ...extra,
});

const dirs: string[] = [];
export function cleanUp(): void {
  closeDatabase();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
}

export function environment() {
  const dataDir = mkdtempSync(join(tmpdir(), 'sacacuenta-sync-'));
  dirs.push(dataDir);
  const db = openDatabase({ dataDir });
  runMigrations(db);
  let current = T0;
  /** Time that has really passed: moving the server's clock back does not undo it. */
  let elapsed = 0;
  const clock = { now: () => new Date(current) };
  const ids = { newId: () => randomUUID() };
  const instruments = createInstrumentRepository(db);
  const snapshots = createRateSnapshotRepository(db);
  const health = createProviderHealthRepository(db);
  const manualRepository = createManualRateRepository(db);
  const manual = createManualRateService({ repository: manualRepository, clock, ids, isKnownCode: (code) => (quotableCodes(instruments) as readonly string[]).includes(code) });

  const provider = {
    id: 'eltoque-v2',
    apiVersion: 'v2',
    calls: [] as { token: string; retries: number }[],
    limits: null as ProviderQuota | null,
    published: [instrument('USD', '500')] as PublishedInstrument[],
    extra: {} as Partial<ProviderAnswer>,
    /** Replaces the answer: throw to fail, or wait. */
    next: null as (() => Promise<void>) | null,
    async fetchCurrent({ token, retries }: { token: string; retries: number }): Promise<ProviderAnswer> {
      provider.calls.push({ token, retries });
      await provider.next?.();
      return { observedAt: iso(current), receivedAt: iso(current), instruments: provider.published, rejectedCodes: [], unidentified: 0, ...provider.extra };
    },
    quota: () => provider.limits,
  };
  const key = { current: { status: 'CONFIGURED', token: 'test-only-key-a', source: 'file' } as EltoqueCredential };
  const errors: unknown[] = [];
  const syncs: ProviderSync[] = [];
  const createSync = () => createProviderSync({ provider, credential: () => key.current, instruments, health, clock, newId: ids.newId, intervalSeconds: INTERVAL, monotonic: () => elapsed, random: () => 0, onError: (error) => errors.push(error) });
  const newSync = () => {
    const sync = createSync();
    syncs.push(sync);
    return sync;
  };
  const rates = createStoredRateService({ providerId: provider.id, instruments, snapshots, manualRates: manual, health, config: { freshMaxAgeSeconds: 21_600, staleMaxAgeSeconds: 172_800 }, clock, syncIntervalSeconds: INTERVAL, isRunning: (id) => syncs.some((sync) => sync.isRunning(id)) });
  return {
    dataDir, db, clock, ids, instruments, snapshots, health, manual, manualRepository, provider, key, errors, newSync, rates,
    sync: newSync(),
    advance: (seconds: number) => {
      current += seconds * 1000;
      if (seconds > 0) elapsed += seconds * 1000;
    },
    /** The server's clock is corrected; no time passes. */
    adjustClock: (seconds: number) => void (current += seconds * 1000),
    fail: (error: Error) => void (provider.next = () => Promise.reject(error)),
    recover: () => void (provider.next = null),
    rate: (code: string) => {
      const found = rates.snapshotRates().find((rate) => rate.code === code);
      if (found === undefined) throw new Error(`no rate for ${code}`);
      return found;
    },
    manualRate: (code: string, cupPerUnit: string, mode: 'OVERRIDE' | 'FALLBACK') => manual.create({ code: code as 'USD', cupPerUnit, mode, reason: 'prueba', createdBy: 'admin:prueba' }),
  };
}
