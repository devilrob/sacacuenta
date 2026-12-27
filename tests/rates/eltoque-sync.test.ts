/** Author: Roberto Martin — www.getconnection.us */
import { afterEach, describe, expect, it } from 'vitest';
import { ProviderAuthFailed, ProviderInvalidResponse, ProviderRateLimited, ProviderTimeout, ProviderUnavailable } from '../../src/domain/rates/errors';
import { INTERVAL, T0, cleanUp, environment, instrument, iso } from './support';

afterEach(cleanUp);

/** Moves the clock in the 15 s steps of the real timer. */
async function run(env: ReturnType<typeof environment>, seconds: number): Promise<void> {
  for (let elapsed = 0; elapsed < seconds; elapsed += 15) {
    env.advance(15);
    await env.sync.tick();
  }
}

describe('automatic synchronization', () => {
  it('asks at start and then once per interval, however often it is woken up', async () => {
    const env = environment();
    await env.sync.tick();
    expect(env.provider.calls).toEqual([{ token: 'test-only-key-a', retries: 2 }]);
    expect(env.sync.status()).toMatchObject({ state: 'OK', lastSuccessAt: iso(T0), nextSyncAt: iso(T0 + INTERVAL * 1000) });
    await run(env, INTERVAL - 15);
    expect(env.provider.calls).toHaveLength(1);
    await run(env, 15);
    expect(env.provider.calls).toHaveLength(2);
    await run(env, 6 * INTERVAL);
    expect(env.provider.calls).toHaveLength(8);
  });

  it('a restart respects the interval after a success, and tries at once after a failure', async () => {
    const env = environment();
    await env.sync.tick();
    env.advance(60);
    const restarted = env.newSync();
    await restarted.tick();
    expect(env.provider.calls).toHaveLength(1);
    env.advance(INTERVAL);
    env.fail(new ProviderUnavailable());
    await restarted.tick();
    expect(env.provider.calls).toHaveLength(2);
    env.recover();
    await env.newSync().tick();
    expect(env.provider.calls).toHaveLength(3);
  });

  it('a server clock moved back does not stop it', async () => {
    const env = environment();
    await env.sync.tick();
    env.advance(-30 * 86_400);
    await run(env, INTERVAL * 1.1 + 15);
    expect(env.provider.calls).toHaveLength(2);
  });

  it('no key: nothing is sent, nothing is logged as a failure; adding one starts it without a restart', async () => {
    const env = environment();
    env.key.current = { status: 'MISSING', source: 'file' };
    await run(env, 60);
    expect(await env.sync.syncNow()).toMatchObject({ outcome: 'NOT_CONFIGURED' });
    expect(await env.sync.testConnection()).toMatchObject({ outcome: 'NOT_CONFIGURED' });
    expect(env.provider.calls).toEqual([]);
    expect(env.sync.status()).toMatchObject({ state: 'NOT_CONFIGURED', nextSyncAt: null, lastFailureAt: null });
    env.key.current = { status: 'CONFIGURED', token: 'test-only-key-b', source: 'file' };
    await run(env, 15);
    expect(env.provider.calls).toEqual([{ token: 'test-only-key-b', retries: 2 }]);
  });

  it('no answer: keeps trying every interval, keeps the stored rate, and recovers by itself', async () => {
    const env = environment();
    await env.sync.tick();
    env.fail(new ProviderTimeout());
    await run(env, 2 * INTERVAL);
    expect(env.provider.calls).toHaveLength(3);
    expect(env.sync.status().state).toBe('NO_CONNECTION');
    // The rule of 1.0.2: after a failure the stored value is the last known one, a fallback, never FRESH.
    expect(env.rate('USD')).toMatchObject({ status: 'STALE', cupPerUnit: '500', isFallback: true, ageSeconds: 2 * INTERVAL });
    env.recover();
    await run(env, INTERVAL);
    expect(env.sync.status().state).toBe('OK');
    expect(env.rate('USD')).toMatchObject({ status: 'FRESH', isFallback: false, ageSeconds: 0 });
    expect(env.health.recentFailures('eltoque-v2', 5).map((entry) => entry.errorCategory)).toEqual(['ProviderTimeout', 'ProviderTimeout']);
  });

  it('a failure of our own is reported and does not stop the next cycles', async () => {
    const env = environment();
    env.provider.published = [instrument('USD', 'not a number')]; // the database refuses it
    await env.sync.tick();
    expect(env.errors).toHaveLength(1);
    env.provider.published = [instrument('USD', '500')];
    await run(env, INTERVAL);
    expect(env.rate('USD').status).toBe('FRESH');
  });
});

describe('request limits', () => {
  it('after a 429 nobody asks before the time the provider gave', async () => {
    const env = environment();
    env.fail(new ProviderRateLimited(1500));
    await env.sync.tick();
    expect(env.sync.status()).toMatchObject({ state: 'RATE_LIMITED', nextSyncAt: iso(T0 + 1_500_000) });
    env.recover();
    await run(env, 1485);
    expect(await env.sync.syncNow()).toMatchObject({ outcome: 'RATE_LIMITED', retryInSeconds: 15 });
    expect(await env.sync.testConnection()).toMatchObject({ outcome: 'RATE_LIMITED', retryInSeconds: 15 });
    expect(env.provider.calls).toHaveLength(1);
    await run(env, 15);
    expect(env.provider.calls).toHaveLength(2);
    expect(env.sync.status().state).toBe('OK');
  });

  it('a wait shorter than the interval does not make it ask more often', async () => {
    const env = environment();
    env.fail(new ProviderRateLimited(30));
    await env.sync.tick();
    env.recover();
    await run(env, INTERVAL - 15);
    expect(env.provider.calls).toHaveLength(1);
  });

  it('without a usable time it waits 1 minute, doubling up to 30, and a success resets it', async () => {
    const env = environment();
    env.fail(new ProviderRateLimited());
    const waits: (number | null)[] = [];
    for (let attempt = 0; attempt < 7; attempt += 1) {
      const { retryInSeconds } = await env.sync.testConnection();
      waits.push(retryInSeconds);
      env.advance(retryInSeconds ?? 0);
    }
    expect(waits).toEqual([60, 120, 240, 480, 960, 1800, 1800]);
    env.recover();
    expect(await env.sync.testConnection()).toMatchObject({ outcome: 'OK' });
    env.advance(60);
    env.fail(new ProviderRateLimited());
    expect(await env.sync.testConnection()).toMatchObject({ retryInSeconds: 60 });
  });
});

describe('a rejected key', () => {
  it('stops the automatic calls until the key changes', async () => {
    const env = environment();
    env.fail(new ProviderAuthFailed());
    await env.sync.tick();
    await run(env, 5 * INTERVAL);
    expect(env.provider.calls).toHaveLength(1);
    expect(env.sync.status()).toMatchObject({ state: 'AUTH_REJECTED', nextSyncAt: null });
    env.recover();
    env.key.current = { status: 'CONFIGURED', token: 'test-only-key-b', source: 'file' };
    await run(env, 15);
    expect(env.provider.calls.map((call) => call.token)).toEqual(['test-only-key-a', 'test-only-key-b']);
    expect(env.sync.status().state).toBe('OK');
  });

  it('or until a test works; then the rates follow at once', async () => {
    const env = environment();
    env.fail(new ProviderAuthFailed());
    await env.sync.tick();
    env.recover();
    expect(await env.sync.testConnection()).toMatchObject({ outcome: 'OK' });
    await run(env, 15);
    expect(env.provider.calls).toHaveLength(3);
    expect(env.rate('USD').status).toBe('FRESH');
  });

  it('a new key that finds the provider down is retried at the normal pace, not on every wake-up', async () => {
    const env = environment();
    env.fail(new ProviderAuthFailed());
    await env.sync.tick();
    env.key.current = { status: 'CONFIGURED', token: 'test-only-key-b', source: 'file' };
    env.fail(new ProviderUnavailable());
    await run(env, INTERVAL);
    expect(env.provider.calls).toHaveLength(2);
    expect(env.sync.status().state).toBe('NO_CONNECTION');
  });
});

describe('the buttons of the administrator', () => {
  it('20 clicks are one request with one answer', async () => {
    const env = environment();
    let release = (): void => undefined;
    env.provider.next = () => new Promise<void>((resolve) => (release = resolve));
    const clicks = Array.from({ length: 20 }, () => env.sync.syncNow());
    await new Promise((resolve) => setTimeout(resolve, 0));
    release();
    const results = await Promise.all(clicks);
    expect(env.provider.calls).toEqual([{ token: 'test-only-key-a', retries: 0 }]);
    expect(new Set(results).size).toBe(1);
    expect(results[0]).toMatchObject({ outcome: 'OK', rates: 1 });
  });

  it('each one once a minute, unless the key has changed', async () => {
    const env = environment();
    await env.sync.syncNow();
    env.advance(20);
    expect(await env.sync.syncNow()).toMatchObject({ outcome: 'WAIT', retryInSeconds: 40 });
    expect(await env.sync.testConnection()).toMatchObject({ outcome: 'OK' });
    env.key.current = { status: 'CONFIGURED', token: 'test-only-key-b', source: 'file' };
    expect(await env.sync.testConnection()).toMatchObject({ outcome: 'OK' });
    env.advance(40);
    expect(await env.sync.syncNow()).toMatchObject({ outcome: 'OK' });
    expect(env.provider.calls).toHaveLength(4);
  });

  it('a test changes no rate, no catalog and no history', async () => {
    const env = environment();
    expect(await env.sync.testConnection()).toMatchObject({ outcome: 'OK', rates: 1, applied: null });
    expect(env.instruments.list()).toEqual([]);
    expect(env.health.summary('eltoque-v2')).toEqual({ lastSuccess: null, lastFailure: null });
    expect(env.rate('USD').status).toBe('UNAVAILABLE');
  });

  it('a test and a synchronization never run at the same time', async () => {
    const env = environment();
    let active = 0;
    let most = 0;
    env.provider.next = async () => {
      most = Math.max(most, (active += 1));
      await new Promise((resolve) => setTimeout(resolve, 5));
      active -= 1;
    };
    await Promise.all([env.sync.testConnection(), env.sync.syncNow(), env.sync.tick()]);
    expect(most).toBe(1);
    expect(env.provider.calls).toHaveLength(2);
  });

  it('says what changed', async () => {
    const env = environment();
    env.provider.published = [instrument('USD', '500'), instrument('CAD', '350')];
    await env.sync.syncNow();
    env.advance(60);
    env.provider.published = [instrument('USD', '512.5'), instrument('GBP', '640')];
    expect((await env.sync.syncNow()).applied).toEqual({ changes: [{ code: 'USD', from: '500', to: '512.5' }], discovered: ['GBP'], unpublished: ['CAD'] });
  });

  it.each([
    [new ProviderAuthFailed(), 'AUTH_REJECTED'], [new ProviderUnavailable(), 'NO_CONNECTION'], [new ProviderTimeout(), 'NO_CONNECTION'],
    [new ProviderInvalidResponse(), 'INVALID_RESPONSE'], [new ProviderInvalidResponse('x', 'CLOCK'), 'CLOCK_SKEW'], [new ProviderRateLimited(90), 'RATE_LIMITED'],
  ])('%s is reported as %s, in the answer and in the state', async (error, outcome) => {
    const env = environment();
    env.fail(error);
    expect(await env.sync.syncNow()).toMatchObject({ outcome, applied: null });
    expect(env.sync.status().state).toBe(outcome);
    expect(env.instruments.list()).toEqual([]);
  });

  it('a failure while storing leaves everything as it was', async () => {
    const env = environment();
    await env.sync.syncNow();
    env.advance(60);
    env.provider.published = [instrument('USD', '600')];
    await expect(env.sync.syncNow(() => { throw new Error('audit failed'); })).rejects.toThrow('audit failed');
    expect(env.rate('USD').cupPerUnit).toBe('500');
    expect(env.snapshots.latest('USD')?.cupPerUnit).toBe('500');
  });
});
