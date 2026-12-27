/** Author: Roberto Martin — www.getconnection.us */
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
  type StoredInstrument,
} from '../../domain/rates/catalog';
import { migrationExecutor, type Database, type SqlRow } from './connection';

/**
 * SQLite adapter of the `InstrumentRepository` port over `migrations/0011_provider_instruments.sql` and `0012`, on the one managed connection. A
 * history row goes to `rate_snapshots` only when a value changes or its last row is a day old, so asking every few minutes does not grow
 * the database; how recent the current value is comes from `provider_instruments.observed_at`.
 */

const PROVIDER = 'eltoque';
const DAY_MS = 86_400_000;

export function createInstrumentRepository(db: Database): InstrumentRepository {
  const sql = migrationExecutor(db);
  const list = (): StoredInstrument[] => sql.all('SELECT * FROM provider_instruments WHERE provider = ? ORDER BY code', PROVIDER).map(toInstrument);

  return {
    list,

    applyAnswer(answer: ProviderAnswer, newId: () => string, within?: () => void): AppliedAnswer {
      return sql.transaction(() => {
        const before = new Map(list().map((instrument) => [instrument.code, instrument]));
        const setId = newId();
        const changes: { code: string; from: string; to: string }[] = [];
        const discovered: string[] = [];
        const unpublished: string[] = [];
        const isMock = answer.isMock === true ? 1 : 0;

        for (const { code, name, kind, calculation, cupPerUnit } of answer.instruments) {
          const previous = before.get(code);
          if (previous === undefined) discovered.push(code);
          else if (previous.cupPerUnit !== null && cupPerUnit !== null && previous.cupPerUnit !== cupPerUnit) changes.push({ code, from: previous.cupPerUnit, to: cupPerUnit });
          // The administrator's decision is a column of its own that no answer writes: it holds through any change of type.
          const wanted = isWantedVisible({ code, ownerVisible: previous?.ownerVisible ?? null });
          sql.run(
            `INSERT INTO provider_instruments (provider, code, name, kind, calculation, cup_per_unit, published, visible, first_seen_at, observed_at, fetched_at, unpublished_at, is_mock)
             VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, NULL, ?)
             ON CONFLICT (provider, code) DO UPDATE SET name = excluded.name, kind = excluded.kind, calculation = excluded.calculation, cup_per_unit = excluded.cup_per_unit,
               published = 1, visible = excluded.visible, observed_at = excluded.observed_at, fetched_at = excluded.fetched_at, unpublished_at = NULL, is_mock = excluded.is_mock`,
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

        // Absence means "no longer published", except for an entry that came malformed, or when one could not even be identified.
        if (answer.unidentified === 0) {
          const present = new Set([...answer.instruments.map((instrument) => instrument.code), ...answer.rejectedCodes]);
          for (const { code, published } of before.values()) {
            if (!published || present.has(code)) continue;
            sql.run('UPDATE provider_instruments SET published = 0, unpublished_at = ? WHERE provider = ? AND code = ?', answer.receivedAt, PROVIDER, code);
            unpublished.push(code);
          }
        }
        within?.();
        return { changes, discovered, unpublished };
      });
    },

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
    activatedAt: optional('activated_at'),
    firstSeenAt: text('first_seen_at'),
    observedAt: text('observed_at'),
    fetchedAt: text('fetched_at'),
    unpublishedAt: optional('unpublished_at'),
  };
}
