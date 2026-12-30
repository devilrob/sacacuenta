/** Author: Roberto Martin — www.getconnection.us */
import { createHash } from 'node:crypto';
import type { EntityId } from '../../domain/inventory/model';
import type { CopyPart } from '../../domain/inventory/portable';
import { migrationExecutor, type Database } from './connection';
import type { InventoryRepositoryDeps } from './inventory-repository';

/** What the visitor's browser says, before sending it, that the complete copy is. `sha256` is the digest of the digests of its parts, in order. */
export interface TransferManifest {
  readonly parts: number;
  readonly products: number;
  readonly bytes: number;
  readonly sha256: string;
}

/** A part already checked, with the size and the digest of what arrived. */
export interface ReceivedPart {
  readonly bytes: number;
  readonly sha256: string;
  readonly content: CopyPart;
}

/** A complete copy, `USED` when it was already imported, or `null`: missing a part, not what was announced, expired, or of somebody else. */
export type CompleteTransfer = { readonly parts: readonly CopyPart[]; readonly manifest: TransferManifest } | 'USED' | null;

/**
 * Large copies on their way (migration 0020), one for each visitor. A transfer is there whole or not at all: it has one date, and its parts are deleted
 * with it. `expire` comes before any other use, so what is found afterwards has not expired.
 */
export interface ImportTransferRepository {
  expire(): void;
  /** Starts a transfer with its first part, in place of any other of this visitor. */
  start(userId: EntityId, manifest: TransferManifest, first: ReceivedPart): EntityId;
  /** Keeps the next part; `false` for any other, or when there is no such transfer. */
  add(userId: EntityId, id: EntityId, position: number, part: ReceivedPart): boolean;
  complete(userId: EntityId, id: EntityId): CompleteTransfer;
  /** It was imported. Its parts are deleted, and it stays until it expires to say so. */
  finish(userId: EntityId, id: EntityId): void;
}

/** From the first part to the confirmation. A visitor needs minutes. */
const LIFETIME_MS = 86_400_000;

export const digestOfParts = (digests: readonly string[]): string => createHash('sha256').update(digests.join('')).digest('hex');

export function createImportTransferRepository(db: Database, { ids, clock }: InventoryRepositoryDeps): ImportTransferRepository {
  const sql = migrationExecutor(db);
  const find = (userId: EntityId, id: EntityId) => sql.all('SELECT * FROM import_transfers WHERE id = ? AND user_id = ?', id, userId)[0];
  const insert = (id: EntityId, position: number, { bytes, sha256, content }: ReceivedPart): void =>
    sql.run('INSERT INTO import_parts (transfer_id, position, bytes, sha256, content) VALUES (?, ?, ?, ?, ?)', id, position, bytes, sha256, JSON.stringify(content));
  return {
    expire: () => sql.run('DELETE FROM import_transfers WHERE created_at <= ?', new Date(clock.now().getTime() - LIFETIME_MS).toISOString()),
    start: (userId, { parts, products, bytes, sha256 }, first) =>
      sql.transaction(() => {
        const id = ids.newId();
        sql.run('DELETE FROM import_transfers WHERE user_id = ?', userId);
        sql.run('INSERT INTO import_transfers (id, user_id, parts, products, bytes, sha256, created_at, imported_at) VALUES (?, ?, ?, ?, ?, ?, ?, NULL)', id, userId, parts, products, bytes, sha256, clock.now().toISOString());
        insert(id, 0, first);
        return id;
      }),
    add: (userId, id, position, part) =>
      sql.transaction(() => {
        const transfer = find(userId, id);
        if (transfer === undefined || transfer['imported_at'] !== null || position >= Number(transfer['parts'])) return false;
        const received = Number(sql.all('SELECT count(*) AS n FROM import_parts WHERE transfer_id = ?', id)[0]?.['n']);
        if (position !== received) return false;
        insert(id, position, part);
        return true;
      }),
    complete: (userId, id) => {
      const transfer = find(userId, id);
      if (transfer === undefined) return null;
      if (transfer['imported_at'] !== null) return 'USED';
      const manifest = { parts: Number(transfer['parts']), products: Number(transfer['products']), bytes: Number(transfer['bytes']), sha256: String(transfer['sha256']) };
      const rows = sql.all('SELECT position, bytes, sha256, content FROM import_parts WHERE transfer_id = ? ORDER BY position', id);
      if (rows.length !== manifest.parts || rows.some((row, index) => row['position'] !== index)) return null;
      if (rows.reduce((sum, row) => sum + Number(row['bytes']), 0) !== manifest.bytes || digestOfParts(rows.map((row) => String(row['sha256']))) !== manifest.sha256) return null;
      const parts = rows.map((row) => JSON.parse(String(row['content'])) as CopyPart);
      return parts.reduce((sum, { products }) => sum + products.length, 0) === manifest.products ? { parts, manifest } : null;
    },
    finish: (userId, id) => {
      sql.run('UPDATE import_transfers SET imported_at = ? WHERE id = ? AND user_id = ?', clock.now().toISOString(), id, userId);
      sql.run('DELETE FROM import_parts WHERE transfer_id = ?', id);
    },
  };
}
