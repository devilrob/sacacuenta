/** Author: Roberto Martin — www.getconnection.us */
import { readFileSync } from 'node:fs';
import { ElToqueRateProvider, type EltoqueProviderOptions } from '../../../src/server/providers/eltoque';

/** E-SEC-3 / E-SEC-4: a visibly fake credential that doubles as the leak canary. It is not a real token. */
export const CANARY_TOKEN = 'test-only-not-a-secret-eltoque-canary-7c1d9e';

export const NOW = new Date('2026-07-20T21:00:00.000Z');

export function fixtureText(name: string): string {
  return readFileSync(new URL(`../../../fixtures/eltoque/${name}`, import.meta.url), 'utf8');
}

export function fixtureJson<T = unknown>(name: string): T {
  return JSON.parse(fixtureText(name)) as T;
}

export function context(signal: AbortSignal = new AbortController().signal) {
  return { now: NOW, signal };
}

export function jsonResponse(body: unknown, init: ResponseInit = {}): Response {
  return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status: 200, ...init });
}

export interface RecordedCall {
  readonly url: string;
  readonly init: RequestInit;
}

/** Scripted transport: each call consumes the next step (a Response, an Error to reject with, or a function). */
export function scriptedFetch(...steps: Array<Response | Error | ((call: RecordedCall) => Promise<Response>)>) {
  const calls: RecordedCall[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const call = { url: String(input), init: init ?? {} };
    calls.push(call);
    const step = steps[Math.min(calls.length - 1, steps.length - 1)];
    if (step === undefined) throw new Error('no scripted step');
    if (step instanceof Error) throw step;
    if (typeof step === 'function') return step(call);
    return step.clone();
  }) as typeof fetch;
  return { fetchImpl, calls };
}

export function makeProvider(options: Partial<EltoqueProviderOptions> & Pick<EltoqueProviderOptions, 'fetch'>) {
  const sleeps: number[] = [];
  const provider = new ElToqueRateProvider({
    apiToken: CANARY_TOKEN,
    random: () => 0.5,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    ...options,
  });
  return { provider, sleeps };
}

/** Everything observable about a thrown value, to prove the canary never appears in it. */
export function describeError(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  return JSON.stringify({ name: error.name, message: error.message, stack: error.stack, own: Object.fromEntries(Object.entries(error)), cause: String((error as { cause?: unknown }).cause) });
}
