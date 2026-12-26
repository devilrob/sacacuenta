/** Author: Roberto Martin — www.getconnection.us */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { Socket } from 'node:net';

/**
 * Local stub of the elTOQUE endpoint (default tests use recorded fixtures or a local stub server).
 *
 * A real `node:http` server listens on 127.0.0.1 with an ephemeral port, so the production client performs a real HTTP
 * exchange: a real socket, real headers, a real abort signal and a real body stream. The provider insists on an `https://`
 * base URL (ARC-CFG, `ELTOQUE_BASE_URL`), and that requirement is NOT weakened: the provider is configured with the
 * non-resolvable public name `eltoque-stub.invalid` and receives `loopbackFetch`, an injected transport (the provider's
 * documented `fetch` option) that rewrites that one name to the loopback stub and refuses every other host. No DNS lookup,
 * no TLS key, no proxy, no external network and no real credential is involved.
 */

export const STUB_PUBLIC_HOST = 'eltoque-stub.invalid';
export const STUB_BASE_URL = `https://${STUB_PUBLIC_HOST}`;

export interface StubRequest {
  readonly method: string;
  readonly path: string;
  /** Whether `Authorization` was exactly `Bearer <the fake test token>`; the header value itself is never kept. */
  readonly authorized: boolean;
  readonly accept: string | undefined;
}

export type StubHandler = (request: IncomingMessage, response: ServerResponse, call: number) => void;

export interface Stub {
  readonly origin: string;
  readonly requests: StubRequest[];
  /** Hostnames the transport was asked to reach (always the stub's public name when the test is correct). */
  readonly targets: string[];
  close(): Promise<void>;
}

/** Starts a stub whose `handler` receives each request with its 1-based call number. */
export async function startStub(token: string, handler: StubHandler): Promise<Stub> {
  const requests: StubRequest[] = [];
  const sockets = new Set<Socket>();
  const server: Server = createServer((request, response) => {
    requests.push({
      method: request.method ?? '',
      path: request.url ?? '',
      authorized: request.headers.authorization === `Bearer ${token}`,
      accept: request.headers.accept,
    });
    handler(request, response, requests.length);
  });
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('stub did not bind a TCP port');
  return {
    origin: `http://127.0.0.1:${address.port}`,
    requests,
    targets: [],
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

/**
 * The injected transport: the provider's `https://eltoque-stub.invalid/...` request becomes the same path on the loopback
 * stub, sent with the process `fetch` (a real network stack call to 127.0.0.1). Any other host throws, so a test that
 * ever tried to leave the machine would fail instead of reaching it.
 */
export function loopbackFetch(stub: Stub): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const wanted = new URL(String(input));
    stub.targets.push(wanted.hostname);
    if (wanted.protocol !== 'https:' || wanted.hostname !== STUB_PUBLIC_HOST) throw new Error('blocked: the P09-T06 stub transport only reaches its own loopback stub');
    return fetch(new URL(`${wanted.pathname}${wanted.search}`, stub.origin), init);
  }) as typeof fetch;
}

/** A minimal invented answer in the documented v2 shape. */
export function syntheticBody(usd = 111): string {
  const rate = (moneda: string, tipo: string, valor: number) => ({ moneda, nombre: moneda, tipo, valor, calculo: 'mediana' });
  const tasas = [rate('USD', 'divisa', usd), rate('ZELLE', 'metodo_pago', 109), rate('BTC', 'cripto', 1)];
  return JSON.stringify({ fecha: '2026-07-20', hora: '16:12:34', zona_horaria: 'America/Havana', ventana: { desde: '2026-07-19 16:12:00', hasta: '2026-07-20 16:12:00' }, tasas });
}

export const json = (response: ServerResponse, status: number, body: string, headers: Record<string, string> = {}): void => {
  response.writeHead(status, { 'content-type': 'application/json', ...headers });
  response.end(body);
};
