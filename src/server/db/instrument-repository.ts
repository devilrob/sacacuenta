/** Author: Roberto Martin — www.getconnection.us */
import { isQuotableCurrency } from '../../domain/rates/currencies';
import {
  INSTRUMENT_KINDS,
  RATE_CALCULATIONS,
  isUsableInstrument,
  isVisibleOnDiscovery,
  isWantedVisible,
  type AppliedAnswer,
  type InstrumentKind,
  type InstrumentRepository,
  type ProviderAnswer,
  type RateCalculation,
  type Rejection,
  type StoredInstrument,
  type SyncAttempt,
  type SyncState,
} from '../../domain/rates/catalog';
import { PROVIDER_HEALTH_CATEGORIES, type ProviderHealthCategory } from '../../domain/rates/provider-health';
import { migrationExecutor, type Database, type SqlRow } from './connection';
import { markOf, originOf } from './origin';

/**
 * SQLite adapter of the `InstrumentRepository` port over `migrations/0011_provider_instruments.sql`, `0012` to `0015`, on the one managed connection. A
 * history row goes to `rate_snapshots` only when a value changes or its last row is a day old, so asking every few minutes does not grow
 * the database; how recent the current value is comes from `provider_instruments.observed_at`.
 * Whether a value belongs to the last answer comes from `provider_instruments.sync_id` and `provider_sync_state`, written in one transaction.
 */

const PROVIDER = 'eltoque';
const DAY_MS = 86_400_000;

export function createInstrumentRepository(db: Database): InstrumentRepository {
  const sql = migrationExecutor(db);
  const list = (): StoredInstrument[] => sql.all('SELECT * FROM provider_instruments WHERE provider = ? ORDER BY code', PROVIDER).map(toInstrument);

  const saveWait: InstrumentRepository['saveWait'] = (wait) => {
    sql.run(
      `INSERT INTO provider_sync_state (provider, wait_from, wait_until, unknown_waits, wait_is_mock) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (provider) DO UPDATE SET wait_from = excluded.wait_from, wait_until = excluded.wait_until, unknown_waits = excluded.unknown_waits, wait_is_mock = excluded.wait_is_mock`,
      PROVIDER,
      wait?.from ?? null,
      wait?.until ?? null,
      wait?.unknownWaits ?? 0,
      markOf(wait?.origin),
    );
  };

  const rejections = (): Rejection[] =>
    sql.all('SELECT code, is_mock, rejected_at FROM provider_rejections WHERE provider = ? ORDER BY code', PROVIDER).map((row) => ({ code: String(row['code']), at: String(row['rejected_at']), origin: originOf(row['is_mock']) }));
  const clearRejection = (code: string): void => void sql.run('DELETE FROM provider_rejections WHERE provider = ? AND code = ?', PROVIDER, code);

  return {
    list,

    applyAnswer(answer: ProviderAnswer, newId: () => string, within?: () => void, attempt?: SyncAttempt): AppliedAnswer {
      return sql.transaction(() => {
        const before = new Map(list().map((instrument) => [instrument.code, instrument]));
        // One identity for the synchronization, its values and its history rows.
        const setId = attempt?.id ?? newId();
        const changes: { code: string; from: string; to: string }[] = [];
        const discovered: string[] = [];
        const unpublished: string[] = [];
        const isMock = answer.isMock === true ? 1 : 0;
        const rejected = new Set(rejections().map((rejection) => rejection.code));

        for (const { code, name, kind, calculation, cupPerUnit } of answer.instruments) {
          const previous = before.get(code);
          if (rejected.has(code)) clearRejection(code);
          if (previous === undefined) discovered.push(code);
          else if (previous.cupPerUnit !== null && cupPerUnit !== null && previous.cupPerUnit !== cupPerUnit) changes.push({ code, from: previous.cupPerUnit, to: cupPerUnit });
          // The administrator's decision is a column of its own that no answer writes: it holds through any change of type.
          const wanted = isWantedVisible({ code, ownerVisible: previous?.ownerVisible ?? null });
          sql.run(
            `INSERT INTO provider_instruments (provider, code, name, kind, calculation, cup_per_unit, published, visible, first_seen_at, observed_at, fetched_at, unpublished_at, is_mock, sync_id)
             VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, NULL, ?, ?)
             ON CONFLICT (provider, code) DO UPDATE SET name = excluded.name, kind = excluded.kind, calculation = excluded.calculation, cup_per_unit = excluded.cup_per_unit,
               published = 1, visible = excluded.visible, observed_at = excluded.observed_at, fetched_at = excluded.fetched_at, unpublished_at = NULL, unpublished_is_mock = NULL, is_mock = excluded.is_mock, sync_id = excluded.sync_id`,
            PROVIDER,
            code,
            name,
            kind,
            calculation,
            cupPerUnit,
            cupPerUnit !== null && wanted ? 1 : 0,
            previous?.firstSeenAt ?? answer.receivedAt,
            answer.observedAt,
            answer.receivedAt,
            isMock,
            setId,
          );
          if (cupPerUnit === null) continue;
          const last = sql.all('SELECT cup_per_unit, created_at, is_mock FROM rate_snapshots WHERE code = ? AND source = ? ORDER BY observed_at DESC, fetched_at DESC LIMIT 1', code, PROVIDER)[0];
          if (last === undefined || last['cup_per_unit'] !== cupPerUnit || last['is_mock'] !== isMock || Date.parse(answer.receivedAt) - Date.parse(String(last['created_at'])) >= DAY_MS) {
            sql.run(
              `INSERT INTO rate_snapshots (id, set_id, code, cup_per_unit, observed_at, fetched_at, source, source_ref, is_mock, created_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
              newId(),
              setId,
              code,
              cupPerUnit,
              answer.observedAt,
              answer.receivedAt,
              PROVIDER,
              isMock,
              answer.receivedAt,
            );
          }
        }

        // A discarded entry is an observation of its own: the currency did come. Only for the ones this site knows.
        for (const code of answer.rejectedCodes) {
          if (!before.has(code) && !isQuotableCurrency(code)) continue;
          sql.run(
            `INSERT INTO provider_rejections (provider, code, is_mock, rejected_at) VALUES (?, ?, ?, ?)
             ON CONFLICT (provider, code) DO UPDATE SET is_mock = excluded.is_mock, rejected_at = excluded.rejected_at`,
            PROVIDER,
            code,
            isMock,
            answer.receivedAt,
          );
        }

        // Absence means "no longer published", except for an entry that came malformed, or when one could not even be identified.
        if (answer.unidentified === 0) {
          const present = new Set([...answer.instruments.map((instrument) => instrument.code), ...answer.rejectedCodes]);
          const origin = originOf(isMock);
          for (const { code, published, withdrawalOrigin } of before.values()) {
            // Already withdrawn by the same source: that observation, with its date, stands. By another one, by nobody knows whom, or when an entry came since: this is the one that counts.
            if (present.has(code) || (!published && withdrawalOrigin === origin && !rejected.has(code))) continue;
            sql.run('UPDATE provider_instruments SET published = 0, unpublished_at = ?, unpublished_is_mock = ? WHERE provider = ? AND code = ?', answer.receivedAt, isMock, PROVIDER, code);
            if (published) unpublished.push(code);
          }
          for (const code of rejected) if (!present.has(code)) clearRejection(code);
        }
        const at = attempt?.at ?? answer.receivedAt;
        sql.run(
          `INSERT INTO provider_sync_state (provider, attempt_id, attempt_at, outcome, current_id, current_at, answer_is_mock, absence_is_mock, attempt_is_mock) VALUES (?, ?, ?, 'SUCCESS', ?, ?, ?, ?, ?)
           ON CONFLICT (provider) DO UPDATE SET attempt_id = excluded.attempt_id, attempt_at = excluded.attempt_at, outcome = 'SUCCESS', error_category = NULL,
             current_id = excluded.current_id, current_at = excluded.current_at, wait_from = NULL, wait_until = NULL, unknown_waits = 0, wait_is_mock = NULL,
             answer_is_mock = excluded.answer_is_mock, absence_is_mock = coalesce(excluded.absence_is_mock, absence_is_mock), attempt_is_mock = excluded.attempt_is_mock`,
          PROVIDER,
          setId,
          at,
          setId,
          at,
          isMock,
          answer.unidentified === 0 ? isMock : null,
          isMock,
        );
        within?.();
        return { changes, discovered, unpublished };
      });
    },

    syncState() {
      const row = sql.all('SELECT * FROM provider_sync_state WHERE provider = ?', PROVIDER)[0];
      return row === undefined ? null : toSyncState(row, rejections());
    },

    beginSync({ id, at, origin }) {
      sql.run(
        `INSERT INTO provider_sync_state (provider, attempt_id, attempt_at, outcome, attempt_is_mock) VALUES (?, ?, ?, 'PENDING', ?)
         ON CONFLICT (provider) DO UPDATE SET attempt_id = excluded.attempt_id, attempt_at = excluded.attempt_at, outcome = 'PENDING', error_category = NULL, attempt_is_mock = excluded.attempt_is_mock,
           current_id = CASE WHEN outcome = 'PENDING' THEN NULL ELSE current_id END, current_at = CASE WHEN outcome = 'PENDING' THEN NULL ELSE current_at END`,
        PROVIDER,
        id,
        at,
        markOf(origin),
      );
    },

    failSync({ id, at, origin }, category, wait, within) {
      sql.transaction(() => {
        sql.run(
          `INSERT INTO provider_sync_state (provider, attempt_id, attempt_at, outcome, error_category, attempt_is_mock) VALUES (?, ?, ?, 'FAILURE', ?, ?)
           ON CONFLICT (provider) DO UPDATE SET attempt_id = excluded.attempt_id, attempt_at = excluded.attempt_at, outcome = 'FAILURE',
             error_category = excluded.error_category, attempt_is_mock = excluded.attempt_is_mock, current_id = NULL, current_at = NULL`,
          PROVIDER,
          id,
          at,
          category,
          markOf(origin),
        );
        if (wait !== null) saveWait(wait);
        within?.();
      });
    },

    saveWait,

    setVisible(code, visible, at, within) {
      return sql.transaction(() => {
        const instrument = list().find((candidate) => candidate.code === code);
        if (instrument === undefined || !isUsableInstrument(instrument.kind, code) || isWantedVisible(instrument) === visible) return false;
        const activatedAt = instrument.activatedAt ?? (visible && !isVisibleOnDiscovery(code) ? at : null);
        sql.run('UPDATE provider_instruments SET visible = ?, owner_visible = ?, activated_at = ? WHERE provider = ? AND code = ?', visible ? 1 : 0, visible ? 1 : 0, activatedAt, PROVIDER, code);
        within?.();
        return true;
      });
    },
  };
}

function toInstrument(row: SqlRow): StoredInstrument {
  const text = (key: string): string => {
    const value = row[key];
    if (typeof value !== 'string') throw new TypeError('provider_instruments returned an unexpected row shape');
    return value;
  };
  const optional = (key: string): string | null => (row[key] === null ? null : text(key));
  const kind = text('kind');
  const calculation = optional('calculation');
  if (!(INSTRUMENT_KINDS as readonly string[]).includes(kind) || (calculation !== null && !(RATE_CALCULATIONS as readonly string[]).includes(calculation))) {
    throw new TypeError('provider_instruments returned an unexpected row shape');
  }
  const syncId = optional('sync_id');
  return {
    code: text('code'),
    name: text('name'),
    kind: kind as InstrumentKind,
    calculation: calculation as RateCalculation | null,
    cupPerUnit: optional('cup_per_unit'),
    published: row['published'] === 1,
    visible: row['visible'] === 1,
    ownerVisible: row['owner_visible'] === null ? null : row['owner_visible'] === 1,
    isMock: row['is_mock'] === 1,
    // Without the identity of a synchronization, 0 may only be the default that 0012 gave to the rows it found: it proves nothing.
    origin: syncId === null && row['is_mock'] === 0 ? 'UNKNOWN' : originOf(row['is_mock']),
    withdrawalOrigin: row['published'] === 1 ? null : originOf(row['unpublished_is_mock']),
    activatedAt: optional('activated_at'),
    firstSeenAt: text('first_seen_at'),
    observedAt: text('observed_at'),
    fetchedAt: text('fetched_at'),
    unpublishedAt: optional('unpublished_at'),
    syncId,
  };
}

function toSyncState(row: SqlRow, rejections: readonly Rejection[]): SyncState {
  const text = (key: string): string | null => {
    const value = row[key];
    if (value !== null && typeof value !== 'string') throw new TypeError('provider_sync_state returned an unexpected row shape');
    return value;
  };
  const [id, at, outcome, category] = [text('attempt_id'), text('attempt_at'), text('outcome'), text('error_category')];
  const [currentId, currentAt, from, until] = [text('current_id'), text('current_at'), text('wait_from'), text('wait_until')];
  const unknownWaits = row['unknown_waits'];
  if (
    (outcome !== null && outcome !== 'PENDING' && outcome !== 'SUCCESS' && outcome !== 'FAILURE') ||
    (category !== null && !(PROVIDER_HEALTH_CATEGORIES as readonly string[]).includes(category)) ||
    typeof unknownWaits !== 'number'
  ) {
    throw new TypeError('provider_sync_state returned an unexpected row shape');
  }
  return {
    attempt: id === null || at === null || outcome === null ? null : { id, at, outcome, errorCategory: category as ProviderHealthCategory | null },
    current: currentId === null || currentAt === null ? null : { id: currentId, at: currentAt },
    wait: from === null || until === null ? null : { from, until, unknownWaits },
    answerOrigin: originOf(row['answer_is_mock']),
    absenceOrigin: originOf(row['absence_is_mock']),
    attemptOrigin: originOf(row['attempt_is_mock']),
    waitOrigin: originOf(row['wait_is_mock']),
    rejections,
  };
}
