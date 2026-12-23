/** Author: Roberto Martin — www.getconnection.us */

/**
 * Opt-in gate of the live smoke. The live smoke runs only when the environment says exactly
 * `ELTOQUE_LIVE_TEST=1` AND the runtime token variable `ELTOQUE_API_TOKEN` is set (non-empty). Anything else is a safe
 * outcome without any request: `skip` (the default) or `missing-token` (an explicit refusal, never a silent pass).
 */

export const LIVE_FLAG = 'ELTOQUE_LIVE_TEST';
export const TOKEN_ENV = 'ELTOQUE_API_TOKEN';

export type LiveGate = { readonly mode: 'skip' } | { readonly mode: 'missing-token' } | { readonly mode: 'run' };

export function liveGate(env: Readonly<Record<string, string | undefined>>): LiveGate {
  if (env[LIVE_FLAG] !== '1') return { mode: 'skip' };
  const token = env[TOKEN_ENV];
  if (token === undefined || token === '') return { mode: 'missing-token' };
  return { mode: 'run' };
}
