/** Author: Roberto Martin — www.getconnection.us */
import { randomUUID } from 'node:crypto';
import { unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { readRuntimeConfig } from '../config';
import { isDatabaseReachable } from '../db';
import { areMigrationsCurrent } from '../db/migrate';
import { jsonResponse } from './http';

/**
 * DATA_DIR is writable iff a probe file can be written in it and deleted again. The directory is never
 * created (a missing DATA_DIR is not ready) and a successful probe leaves nothing behind.
 */
export async function probeDataDir(dataDir: string): Promise<boolean> {
  const probe = join(dataDir, `.ready-probe-${randomUUID()}`);
  try {
    await writeFile(probe, 'ok', { flag: 'wx' });
  } catch {
    await unlink(probe).catch(() => undefined);
    return false;
  }
  try {
    await unlink(probe);
    return true;
  } catch {
    return false;
  }
}

export interface Readiness {
  readonly status: 'ready' | 'not_ready';
  readonly checks: { readonly config: boolean; readonly dataDir: boolean; readonly database: boolean; readonly migrations: boolean };
}

/**
 * ARC-OBS-3: `config`, `dataDir`, `database` and `migrations`, per-check booleans, no provider or values.
 *
 * `config` is the startup-established state (ARC-CFG-1): the supported start commands validate the
 * environment once in `preflight.mts` and exit non-zero before serving when it is invalid, so a server
 * that answers has passed that validation. It is deliberately not a per-request re-validation.
 *
 * `database` is "reachable": the connection manager can open `${DATA_DIR}/sacacuenta.sqlite`
 * with its required configuration and answer a trivial query. `migrations` is "migrated": the database
 * records exactly the migration set, unchanged. Both queries live in `src/server/db` (ARC-DB-4); this file only
 * asks the DB layer for booleans. A failing check makes the endpoint answer 503 while the process keeps serving.
 */
export async function getReadiness(dataDir: string = readRuntimeConfig().dataDir): Promise<Readiness> {
  const config = true;
  const dataDirOk = await probeDataDir(dataDir);
  const database = isDatabaseReachable(dataDir);
  const migrations = areMigrationsCurrent(dataDir);
  return {
    status: config && dataDirOk && database && migrations ? 'ready' : 'not_ready',
    checks: { config, dataDir: dataDirOk, database, migrations },
  };
}

export async function ready(): Promise<Response> {
  const readiness = await getReadiness();
  return jsonResponse(readiness, readiness.status === 'ready' ? 200 : 503);
}
