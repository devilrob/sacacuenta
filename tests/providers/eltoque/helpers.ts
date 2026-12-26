/** Author: Roberto Martin — www.getconnection.us */
import { readFileSync } from 'node:fs';
import { EltoqueClient, type EltoqueClientOptions } from '../../../src/server/providers/eltoque';

/** A visibly fake credential that doubles as the leak canary. It is not a real token. */
export const CANARY_TOKEN = 'test-only-not-a-secret-eltoque-canary-7c1d9e';
export const NOW = new Date('2026-07-20T20:12:40.000Z');

export const fixtureText = (name: string): string => readFileSync(new URL(`../../../fixtures/eltoque/${name}`, import.meta.url), 'utf8');
export const fixtureJson = <T = unknown>(name: string): T => JSON.parse(fixtureText(name)) as T;

export const jsonResponse = (body: unknown, init: ResponseInit = {}): Response => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status: 200, ...init });

export const rate = (moneda: string, valor: unknown, extra: Record<string, unknown> = {}) => ({ moneda, nombre: `Nombre ${moneda}`, tipo: 'divisa', valor, calculo: 'mediana', ...extra });
export const answer = (tasas: unknown = [rate('USD', 111)], extra: Record<string, unknown> = {}) => ({
  fecha: '2026-07-20',
  hora: '16:12:34',
  zona_horaria: 'America/Havana',
  ventana: { desde: '2026-07-19 16:12:00', hasta: '2026-07-20 16:12:00' },
  tasas,
  ...extra,
});

export interface RecordedCall {
  readonly url: string;
  readonly init: RequestInit;
}

/** Scripted transport: each call consumes the next step (a Response, an Error to reject with, or a function); the last one repeats. */
export function scriptedFetch(...steps: Array<Response | Error | ((call: RecordedCall) => Promise<Response>)>) {
  const calls: RecordedCall[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const call = { url: String(input), init: init ?? {} };
    calls.push(call);
    const step = steps[Math.min(calls.length - 1, steps.length - 1)];
    if (step === undefined) throw new Error('no scripted step');
    if (step instanceof Error) throw step;
    return typeof step === 'function' ? step(call) : step.clone();
  }) as typeof fetch;
  return { fetchImpl, calls };
}

export function makeClient(fetchImpl: typeof fetch, options: Partial<EltoqueClientOptions> = {}) {
  const sleeps: number[] = [];
  const client = new EltoqueClient({ fetch: fetchImpl, random: () => 0.5, sleep: async (ms) => void sleeps.push(ms), clock: () => NOW, ...options });
  const get = (retries = 0, token = CANARY_TOKEN, signal = new AbortController().signal) => client.fetchCurrent({ token, retries, signal });
  return { client, sleeps, get };
}

/** Everything observable about a thrown value, to prove the canary never appears in it. */
export function describeError(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  return JSON.stringify({ name: error.name, message: error.message, stack: error.stack, own: Object.fromEntries(Object.entries(error)), cause: String((error as { cause?: unknown }).cause) });
}
