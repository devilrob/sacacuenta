/** Author: Roberto Martin — www.getconnection.us */
import { jsonResponse } from './http';

/** ARC-OBS-3: `/health` = process alive, no dependencies (no config, no filesystem, no database). */
export function health(): Response {
  return jsonResponse({ status: 'ok' });
}
