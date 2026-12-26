/** Author: Roberto Martin — www.getconnection.us */
import { describe, expect, it } from 'vitest';
import { readEltoqueConfig } from '../../../../src/server/config/eltoque';
import { EltoqueClient } from '../../../../src/server/providers/eltoque';
import { liveGate, LIVE_FLAG, TOKEN_ENV } from '../live-gate';

/**
 * OPT-IN live smoke: ONE request to the configured elTOQUE endpoint (API v2) through the production client.
 * Run only by an operator, with `npm run test:live:eltoque`, `ELTOQUE_LIVE_TEST=1` and the runtime token variable set. It is
 * NOT part of `npm test` (the default Vitest configuration includes only `*.test.ts`; this file is `*.live.ts`).
 *
 * Safety: the token is read only by `readEltoqueConfig` and handed to the provider; nothing here prints, logs or asserts on
 * it. The output is a one-line summary (how many quotes and which currency codes, never a value or the payload) and nothing
 * is written to disk. A failure is reported by its category only. One attempt, no retries: no quota is spent beyond a call.
 */

const gate = liveGate(process.env);

describe.skipIf(gate.mode === 'skip')('Live smoke (opt-in)', () => {
  it('refuses to run without the runtime token variable', () => {
    if (gate.mode === 'missing-token') throw new Error(`${TOKEN_ENV} is required when ${LIVE_FLAG}=1 (no request was made)`);
    expect(gate.mode).toBe('run');
  });

  it.skipIf(gate.mode !== 'run')('one live request returns valid rates (summary only; nothing stored)', async () => {
    const { apiToken, baseUrl } = readEltoqueConfig(process.env);
    const client = new EltoqueClient({ fetch: globalThis.fetch, baseUrl });
    let codes: string[];
    try {
      const answer = await client.fetchCurrent({ token: apiToken ?? '', retries: 0, signal: AbortSignal.timeout(30_000) });
      codes = answer.instruments.map((instrument) => instrument.code).sort();
    } catch (error) {
      // Category only: provider errors carry no detail by design; never rethrow the original (it could grow detail later).
      throw new Error(`live smoke failed: ${error instanceof Error ? error.name : 'unknown'}`);
    }
    expect(codes.length).toBeGreaterThan(0);
    console.log(`LIVE_SMOKE ok quotes=${codes.length} codes=${codes.join(',')}`);
  });
});
