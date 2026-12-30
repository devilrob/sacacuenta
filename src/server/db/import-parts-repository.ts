/** Author: Roberto Martin — www.getconnection.us */
import type { EntityId } from '../../domain/inventory/model';
import type { CopyPart } from '../../domain/inventory/portable';
import { migrationExecutor, type Database } from './connection';
import type { InventoryRepositoryDeps } from './inventory-repository';

/** The checked parts of a large copy, waiting for the rest and for the visitor's decision (migration 0019). One copy for each visitor. */
export interface ImportPartsRepository {
  /** Keeps a part, the first one (`uploadId: null`) in place of any copy that was waiting. `null` when it is not the next one of that copy. */
  add(userId: EntityId, uploadId: EntityId | null, position: number, part: CopyPart): EntityId | null;
  /** The parts of a copy in order; none when it is not there. */
  parts(userId: EntityId, uploadId: EntityId): readonly CopyPart[];
  discard(userId: EntityId): void;
}

/** A visitor decides in minutes; this only keeps abandoned copies from staying for ever. */
const KEPT_MS = 86_400_000;

export function createImportPartsRepository(db: Database, { ids, clock }: InventoryRepositoryDeps): ImportPartsRepository {
  const sql = migrationExecutor(db);
  const discard = (userId: EntityId): void => sql.run('DELETE FROM import_parts WHERE user_id = ?', userId);
  return {
    discard,
    add: (userId, uploadId, position, part) =>
      sql.transaction(() => {
        const now = clock.now();
        if (uploadId === null) {
          if (position !== 0) return null;
          discard(userId);
          sql.run('DELETE FROM import_parts WHERE created_at < ?', new Date(now.getTime() - KEPT_MS).toISOString());
        } else {
          const [last] = sql.all('SELECT position FROM import_parts WHERE user_id = ? AND upload_id = ? ORDER BY position DESC LIMIT 1', userId, uploadId);
          if (last === undefined || Number(last['position']) + 1 !== position) return null;
        }
        const id = uploadId ?? ids.newId();
        sql.run('INSERT INTO import_parts (user_id, position, upload_id, content, created_at) VALUES (?, ?, ?, ?, ?)', userId, position, id, JSON.stringify(part), now.toISOString());
        return id;
      }),
    parts: (userId, uploadId) =>
      sql.all('SELECT content FROM import_parts WHERE user_id = ? AND upload_id = ? ORDER BY position', userId, uploadId).map((row) => JSON.parse(String(row['content'])) as CopyPart),
  };
}
