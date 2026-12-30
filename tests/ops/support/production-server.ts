/** Author: Roberto Martin — www.getconnection.us */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createHash, randomBytes, scryptSync } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer, connect as tcpConnect } from 'node:net';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { connect as tlsConnect } from 'node:tls';

/**
 * Production-mode harness. It runs the REAL production build of this repository (`next build` ->
 * `.next/standalone/server.js`, the image CMD), never `next dev`, and talks to it with RAW sockets so that no HTTP client normalizes a
 * path, a header or a status line on the way (the pre-Proxy 308 class is only observable when the exact bytes are sent).
 *
 * The build is made in an ISOLATED copy of the tracked sources (Turbopack refuses a symlinked `node_modules`, and the shared
 * `<root>/.next` belongs to other suites that build concurrently), cached under `os.tmpdir()` by a content hash, and guarded by an atomic
 * `mkdir` lock so that the several test files of one run build once. The server is started exactly like the e2e harness starts it
 * (`node server.js` with an explicit environment; `RATE_PROVIDER=mock` is the narrow test-harness ruling; nothing else is
 * inherited), with a throw-away `DATA_DIR`.
 */

const ROOT = process.cwd();
const BUILD_INPUTS = ['src', 'migrations', 'fixtures', 'next.config.ts', 'package.json', 'package-lock.json', 'tsconfig.json'];
const BUILD_TIMEOUT_MS = 600_000;

const walkFiles = (path: string): string[] => {
  const info = statSync(path);
  if (!info.isDirectory()) return [path];
  return readdirSync(path, { withFileTypes: true })
    .sort((a, b) => a.name.localeCompare(b.name))
    .flatMap((entry) => walkFiles(join(path, entry.name)));
};

/** SHA-256 over the relative path and the bytes of every build input: the cache key of the isolated build. */
function sourceKey(): string {
  const hash = createHash('sha256');
  for (const input of BUILD_INPUTS) {
    for (const file of walkFiles(join(ROOT, input))) {
      hash.update(file.slice(ROOT.length + 1).split(sep).join('/')).update('\0').update(readFileSync(file)).update('\0');
    }
  }
  return hash.digest('hex').slice(0, 16);
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** The directory of the isolated production build of the current sources (built once per source hash and `os.tmpdir()`). */
export async function productionBuildDir(): Promise<string> {
  const dir = join(tmpdir(), `sacacuenta-p10t05-prod-${sourceKey()}`);
  const ready = join(dir, '.ready');
  const deadline = Date.now() + BUILD_TIMEOUT_MS;
  for (;;) {
    if (existsSync(ready)) return dir;
    try {
      mkdirSync(dir); // atomic: the one process that creates it builds
    } catch {
      // someone else is building (or built): wait for the marker; a lock older than the build timeout is considered dead
      if (Date.now() > deadline) {
        rmSync(dir, { recursive: true, force: true });
        throw new Error(`the isolated production build in ${dir} did not finish in time`);
      }
      await sleep(1000);
      continue;
    }
    const project = join(dir, 'project');
    mkdirSync(project);
    for (const input of BUILD_INPUTS) cpSync(join(ROOT, input), join(project, input), { recursive: true });
    // Turbopack refuses a symlinked node_modules, so the build gets a real directory. Hard links keep it cheap (the suite shares one machine with
    // many timing-sensitive tests); across file systems `cp -al` fails and a full copy is made. `next build` only reads these files.
    const linked = spawnSync('cp', ['-al', join(ROOT, 'node_modules'), join(project, 'node_modules')], { stdio: 'ignore' });
    if (linked.status !== 0) {
      rmSync(join(project, 'node_modules'), { recursive: true, force: true });
      cpSync(join(ROOT, 'node_modules'), join(project, 'node_modules'), { recursive: true });
    }
    const buildEnv: Record<string, string> = { PATH: process.env['PATH'] ?? '', HOME: process.env['HOME'] ?? project, NEXT_TELEMETRY_DISABLED: '1' };
    // lowest CPU priority where `nice` exists: a build must not starve the other suites' hooks and timers
    const hasNice = spawnSync('nice', ['-n', '19', 'true'], { stdio: 'ignore' }).status === 0;
    const nextBin = join(project, 'node_modules', 'next', 'dist', 'bin', 'next');
    const build = spawnSync(hasNice ? 'nice' : process.execPath, hasNice ? ['-n', '19', process.execPath, nextBin, 'build'] : [nextBin, 'build'], {
      cwd: project,
      env: buildEnv as NodeJS.ProcessEnv,
      encoding: 'utf8',
      timeout: BUILD_TIMEOUT_MS,
      maxBuffer: 64 << 20,
    });
    if (build.status !== 0 || !existsSync(join(project, '.next', 'standalone', 'server.js'))) {
      rmSync(dir, { recursive: true, force: true });
      throw new Error(`isolated production build failed (status ${String(build.status)}):\n${build.stdout}\n${build.stderr}`);
    }
    rmSync(join(project, 'node_modules'), { recursive: true, force: true }); // the standalone output carries what it needs
    // The runnable application directory: exactly what the Docker image assembles (standalone output + static assets), plus the development
    // mock-rate fixture that RATE_PROVIDER=mock reads from the working directory. Every server of this run starts from it, read-only.
    const runnable = join(project, '.next', 'standalone');
    cpSync(join(project, '.next', 'static'), join(runnable, '.next', 'static'), { recursive: true });
    mkdirSync(join(runnable, 'fixtures', 'rates'), { recursive: true });
    cpSync(join(ROOT, 'fixtures', 'rates', 'mock-rates.dev.json'), join(runnable, 'fixtures', 'rates', 'mock-rates.dev.json'));
    writeFileSync(ready, `${new Date().toISOString()}\n`);
    return dir;
  }
}

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      server.close(() => (typeof address === 'object' && address !== null ? resolve(address.port) : reject(new Error('no port'))));
    });
  });
}

/** The admin login used by the harness: a visibly fake test password and its scrypt PHC string (never a real secret). */
export const TEST_ADMIN_USERNAME = 'p10t05-admin';
export const TEST_ADMIN_PASSWORD = 'test-only-not-a-secret-p10t05-admin';
export function testAdminHash(password = TEST_ADMIN_PASSWORD): string {
  const salt = randomBytes(16);
  const hash = scryptSync(password.normalize('NFC'), salt, 32, { N: 2 ** 17, r: 8, p: 1, maxmem: 268435456 });
  const b64 = (buffer: Buffer): string => buffer.toString('base64').replace(/=+$/, '');
  return `$scrypt$ln=17,r=8,p=1$${b64(salt)}$${b64(hash)}`;
}

export interface ServerOptions {
  readonly trustProxy: boolean;
  /** Host to bind: `127.0.0.1` for the direct tests, `0.0.0.0` inside a container that nginx must reach. */
  readonly hostname?: string;
  readonly port?: number;
  readonly admin?: { readonly username: string; readonly hash: string };
}

/** One running production server in a throw-away directory. */
export class ProductionServer {
  readonly dir: string;
  readonly appDir: string;
  readonly dataDir: string;
  readonly secret = `test-only-not-a-secret-${randomBytes(24).toString('base64url')}`;
  port = 0;
  #child: ChildProcess | null = null;
  #log: string[] = [];

  private constructor(buildDir: string) {
    this.dir = mkdtempSync(join(tmpdir(), 'sacacuenta-p10t05-run-'));
    this.appDir = join(buildDir, 'project', '.next', 'standalone'); // shared, never written by the servers (their state is in dataDir)
    this.dataDir = join(this.dir, 'data');
    mkdirSync(this.dataDir);
  }

  /** The run directory and the secret only (no process): used when the server runs in a container. */
  static async prepare(): Promise<ProductionServer> {
    return new ProductionServer(await productionBuildDir());
  }

  static async start(options: ServerOptions): Promise<ProductionServer> {
    const server = new ProductionServer(await productionBuildDir());
    server.port = options.port ?? (await freePort());
    const env: Record<string, string> = {
      PATH: process.env['PATH'] ?? '',
      HOME: process.env['HOME'] ?? server.dir,
      PORT: String(server.port),
      HOSTNAME: options.hostname ?? '127.0.0.1',
      DATA_DIR: server.dataDir,
      RATE_PROVIDER: 'mock',
      COOKIE_SECRET: server.secret,
      TRUST_PROXY: options.trustProxy ? 'true' : 'false',
      LOG_LEVEL: 'info',
      ADS_ENABLED: 'false',
      NEXT_TELEMETRY_DISABLED: '1',
    };
    if (options.admin !== undefined) {
      env['ADMIN_USERNAME'] = options.admin.username;
      env['ADMIN_ACCESS'] = 'private';
      env['ADMIN_PASSWORD_HASH'] = options.admin.hash;
    }
    const child: ChildProcess = spawn(process.execPath, ['server.js'], { cwd: server.appDir, env: env as NodeJS.ProcessEnv, stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout?.on('data', (chunk: Buffer) => server.#log.push(chunk.toString()));
    child.stderr?.on('data', (chunk: Buffer) => server.#log.push(chunk.toString()));
    server.#child = child;
    const deadline = Date.now() + 60_000;
    while (Date.now() < deadline) {
      if (child.exitCode !== null) throw new Error(`server exited early (${String(child.exitCode)}):\n${server.#log.join('')}`);
      try {
        const ready = await rawRequest(server.port, 'GET /ready HTTP/1.1');
        if (ready.status === 200) return server;
      } catch {
        // not listening yet
      }
      await sleep(250);
    }
    throw new Error(`server did not become ready:\n${server.#log.join('')}`);
  }

  async stop(): Promise<void> {
    const child = this.#child;
    this.#child = null;
    if (child !== null && child.exitCode === null) {
      await new Promise<void>((resolve) => {
        child.once('exit', () => resolve());
        child.kill('SIGTERM');
        setTimeout(() => child.kill('SIGKILL'), 5000);
      });
    }
    rmSync(this.dir, { recursive: true, force: true });
  }

  logText(): string {
    return this.#log.join('');
  }
}

/* ------------------------------------------------------------------------------------------------------------------ */
/* Raw HTTP/1.1 over a plain or TLS socket                                                                              */
/* ------------------------------------------------------------------------------------------------------------------ */

export interface RawResponse {
  readonly status: number;
  readonly statusLine: string;
  /** Header lines in order, names lower-cased. */
  readonly headers: ReadonlyArray<readonly [string, string]>;
  readonly body: string;
}

export interface RawOptions {
  readonly host?: string;
  /** The `Host` header; `false` omits it. Default `<host>:<port>`. */
  readonly hostHeader?: string | false;
  readonly body?: string;
  /** TLS (certificate not verified: the harness certificate is self-signed). */
  readonly secure?: boolean;
  readonly servername?: string;
}

/** Decodes an HTTP/1.1 chunked body (chunk sizes in hex, trailers ignored); a malformed body is returned as received. */
function decodeChunked(body: string): string {
  let out = '';
  let rest = body;
  for (;;) {
    const lineEnd = rest.indexOf('\r\n');
    if (lineEnd === -1) return body;
    const size = Number.parseInt(rest.slice(0, lineEnd).split(';')[0] ?? '', 16);
    if (Number.isNaN(size)) return body;
    if (size === 0) return out;
    out += rest.slice(lineEnd + 2, lineEnd + 2 + size);
    rest = rest.slice(lineEnd + 2 + size + 2);
  }
}

/** Sends the request bytes verbatim (`requestLine` and `headers` are not normalized or validated) and parses the response. */
export function rawRequest(port: number, requestLine: string, headers: readonly string[] = [], options: RawOptions = {}): Promise<RawResponse> {
  const host = options.host ?? '127.0.0.1';
  return new Promise((resolve, reject) => {
    const lines = [requestLine, ...(options.hostHeader === false ? [] : [`Host: ${options.hostHeader ?? `${host}:${port}`}`]), ...headers, 'Connection: close'];
    if (options.body !== undefined) lines.push(`Content-Length: ${Buffer.byteLength(options.body)}`);
    const payload = `${lines.join('\r\n')}\r\n\r\n${options.body ?? ''}`;
    const socket = options.secure === true ? tlsConnect({ port, host, rejectUnauthorized: false, servername: options.servername ?? host }) : tcpConnect(port, host);
    const chunks: Buffer[] = [];
    const send = (): void => void socket.write(payload);
    if (options.secure === true) socket.once('secureConnect', send);
    else socket.once('connect', send);
    socket.on('data', (chunk: Buffer) => chunks.push(chunk));
    socket.once('error', reject);
    socket.once('close', () => {
      const text = Buffer.concat(chunks).toString('latin1');
      const split = text.indexOf('\r\n\r\n');
      const head = split === -1 ? text : text.slice(0, split);
      const [statusLine = '', ...headerLines] = head.split('\r\n');
      const parsed: Array<readonly [string, string]> = [];
      for (const line of headerLines) {
        const colon = line.indexOf(':');
        if (colon > 0) parsed.push([line.slice(0, colon).toLowerCase(), line.slice(colon + 1).trim()]);
      }
      const rawBody = split === -1 ? '' : text.slice(split + 4);
      const chunked = parsed.some(([name, value]) => name === 'transfer-encoding' && /chunked/i.test(value));
      resolve({ status: Number(statusLine.split(' ')[1]), statusLine, headers: parsed, body: chunked ? decodeChunked(rawBody) : rawBody });
    });
  });
}

/** Every value of a header (a header may legitimately appear more than once on the wire). */
export const headerValues = (response: RawResponse, name: string): string[] => response.headers.filter(([key]) => key === name).map(([, value]) => value);

/* ------------------------------------------------------------------------------------------------------------------ */
/* ARC-SEC-9, written out here (never imported from the implementation)                                                          */
/* ------------------------------------------------------------------------------------------------------------------ */

export const ARC_SEC_9_STATIC_HEADERS: ReadonlyArray<readonly [string, string]> = [
  ['x-content-type-options', 'nosniff'],
  ['referrer-policy', 'same-origin'],
  ['permissions-policy', 'camera=(), microphone=(), geolocation=(), payment=(), usb=(), interest-cohort=()'],
  ['cross-origin-opener-policy', 'same-origin'],
  ['cross-origin-resource-policy', 'same-origin'],
  ['x-frame-options', 'DENY'],
];
export const ARC_SEC_9_HEADER_NAMES: readonly string[] = [...ARC_SEC_9_STATIC_HEADERS.map(([name]) => name), 'content-security-policy'];

/** The ARC-SEC-9 CSP with the given nonce source, exactly as the architecture writes it. */
export const arcSec9Csp = (nonce: string): string =>
  `default-src 'self'; script-src 'self' 'nonce-${nonce}'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'`;

/** The nonce of a CSP header value, or `null` when it does not have the ARC-SEC-9 `script-src 'self' 'nonce-…'` shape. */
export const cspNonce = (csp: string): string | null => /script-src 'self' 'nonce-([^']+)';/.exec(csp)?.[1] ?? null;

/**
 * Asserts nothing: returns the list of problems with the ARC-SEC-9 set of a response (empty = compliant). Exactly one copy of each of the
 * seven headers, the exact static values, the exact CSP shape for the nonce it announces, no `unsafe-inline`/`unsafe-eval` in `script-src`.
 */
export function arcSec9Problems(response: RawResponse): string[] {
  const problems: string[] = [];
  for (const name of ARC_SEC_9_HEADER_NAMES) {
    const values = headerValues(response, name);
    if (values.length !== 1) problems.push(`${name}: ${values.length} copies`);
  }
  for (const [name, value] of ARC_SEC_9_STATIC_HEADERS) {
    const values = headerValues(response, name);
    if (values.length === 1 && values[0] !== value) problems.push(`${name}: ${String(values[0])}`);
  }
  const csp = headerValues(response, 'content-security-policy')[0];
  if (csp !== undefined) {
    const nonce = cspNonce(csp);
    if (nonce === null || csp !== arcSec9Csp(nonce)) problems.push(`content-security-policy: ${csp}`);
    const scriptSrc = /script-src ([^;]*);/.exec(csp)?.[1] ?? '';
    if (/unsafe-inline|unsafe-eval/.test(scriptSrc)) problems.push('script-src has unsafe-inline or unsafe-eval');
  }
  return problems;
}

/** Cookie name, `Secure` and the full attribute list of every `Set-Cookie` of a response. */
export function setCookies(response: RawResponse): Array<{ readonly name: string; readonly secure: boolean; readonly raw: string; readonly attributes: string[] }> {
  return headerValues(response, 'set-cookie').map((raw) => {
    const [pair = '', ...attributes] = raw.split(';').map((part) => part.trim());
    return { name: pair.slice(0, pair.indexOf('=')), secure: attributes.some((attribute) => attribute.toLowerCase() === 'secure'), raw, attributes };
  });
}

/* ------------------------------------------------------------------------------------------------------------------ */
/* The trusted topology: client -> HTTPS -> nginx -> internal HTTP -> application (Docker, opt-in)                        */
/* ------------------------------------------------------------------------------------------------------------------ */

/**
 * Set `SACACUENTA_NGINX_IMAGE` to a pinned nginx reference (the reference in docs/operations/PROXY_TLS.md, `nginx@sha256:<digest>`) to run
 * the ingress layer. It needs the `docker` CLI and a daemon that sees `TMPDIR` and the repository at the SAME absolute paths as the test
 * process (a bind-mount source is a path on the daemon host). Without it the ingress tests are skipped and say so; nothing is mocked.
 */
export const NGINX_IMAGE = process.env['SACACUENTA_NGINX_IMAGE'] ?? '';
export const INGRESS_ENABLED = NGINX_IMAGE !== '';
export const PUBLIC_HOST = 'sacacuenta.example.com';
export const NGINX_CONF = join(ROOT, 'docs', 'operations', 'nginx', 'sacacuenta.conf');

/** The application runtime image: the digest-pinned `FROM node:…@sha256:…` of the repository Dockerfile. */
export function pinnedNodeImage(): string {
  const from = /^FROM\s+(node:\S+@sha256:[0-9a-f]{64})/m.exec(readFileSync(join(ROOT, 'Dockerfile'), 'utf8'));
  if (from === null) throw new Error('no digest-pinned node image in the Dockerfile');
  return (from[1] as string).replace(/^node:[^@]+/, 'node');
}

export function docker(args: readonly string[], input?: string): { status: number; stdout: string; stderr: string } {
  const result = spawnSync('docker', [...args], { encoding: 'utf8', input, timeout: 180_000, maxBuffer: 16 << 20 });
  return { status: result.status ?? -1, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}

/** A throw-away self-signed certificate and key (`fullchain.pem`, `privkey.pem`) for the public test host, made inside the pinned nginx image. */
export function makeTestCertificate(parent: string): string {
  const tlsDir = join(parent, 'tls');
  mkdirSync(tlsDir);
  const cert = docker(['run', '--rm', '-v', `${tlsDir}:/tls`, NGINX_IMAGE, 'sh', '-c', `openssl req -x509 -newkey rsa:2048 -nodes -keyout /tls/privkey.pem -out /tls/fullchain.pem -days 2 -subj /CN=${PUBLIC_HOST} >/dev/null 2>&1 && chmod 0644 /tls/privkey.pem`]);
  if (cert.status !== 0) throw new Error(`test certificate failed: ${cert.stderr}`);
  return tlsDir;
}

export type UpstreamMode = 'app' | 'echo';

export interface TopologyOptions {
  readonly trustProxy: boolean;
  readonly mode?: UpstreamMode;
  readonly admin?: { readonly username: string; readonly hash: string };
}

const ECHO_SERVER =
  "require('http').createServer((q,s)=>{s.setHeader('content-type','application/json');s.end(JSON.stringify({method:q.method,url:q.url,headers:q.headers,remote:q.socket.remoteAddress}))}).listen(3000,'0.0.0.0')";

export class Topology {
  readonly id = `sacacuenta-p10t05-${process.pid}-${randomBytes(4).toString('hex')}`;
  readonly edge = `${this.id}-edge`;
  readonly internal = `${this.id}-int`;
  readonly appName = `${this.id}-app`;
  readonly nginxName = `${this.id}-nginx`;
  httpsPort = 0;
  httpPort = 0;
  private run: ProductionServer | null = null;
  private dir = '';

  static async start(options: TopologyOptions): Promise<Topology> {
    const topology = new Topology();
    try {
      await topology.up(options);
    } catch (error) {
      topology.down();
      throw error;
    }
    return topology;
  }

  private async up(options: TopologyOptions): Promise<void> {
    this.dir = mkdtempSync(join(tmpdir(), 'sacacuenta-p10t05-topo-'));
    const tlsDir = makeTestCertificate(this.dir);
    // The application port is NEVER published; the internal network has no route out and only nginx joins both networks.
    if (docker(['network', 'create', '--internal', this.internal]).status !== 0 || docker(['network', 'create', this.edge]).status !== 0) throw new Error('docker network create failed');
    const mode = options.mode ?? 'app';
    if (mode === 'app') {
      this.run = await ProductionServer.prepare();
      const started = docker([
        'run', '-d', '--name', this.appName, '--network', this.internal, '--network-alias', 'sacacuenta-app',
        '-v', `${this.run.appDir}:/srv/app:ro`, '-v', `${this.run.dataDir}:/data`, '-w', '/srv/app',
        '-e', 'PORT=3000', '-e', 'HOSTNAME=0.0.0.0', '-e', 'DATA_DIR=/data', '-e', 'RATE_PROVIDER=mock', '-e', `COOKIE_SECRET=${this.run.secret}`,
        '-e', `TRUST_PROXY=${options.trustProxy ? 'true' : 'false'}`, '-e', 'LOG_LEVEL=info', '-e', 'ADS_ENABLED=false', '-e', 'NEXT_TELEMETRY_DISABLED=1',
        ...(options.admin === undefined ? [] : ['-e', `ADMIN_USERNAME=${options.admin.username}`, '-e', `ADMIN_PASSWORD_HASH=${options.admin.hash}`, '-e', 'ADMIN_ACCESS=private']),
        pinnedNodeImage(), 'node', 'server.js',
      ]);
      if (started.status !== 0) throw new Error(`app container failed: ${started.stderr}`);
    } else {
      const started = docker(['run', '-d', '--name', this.appName, '--network', this.internal, '--network-alias', 'sacacuenta-app', pinnedNodeImage(), 'node', '-e', ECHO_SERVER]);
      if (started.status !== 0) throw new Error(`echo container failed: ${started.stderr}`);
    }
    // wait until the upstream answers on the internal network (a throw-away probe container joins it)
    for (let attempt = 0; attempt < 60; attempt += 1) {
      const probe = docker(['run', '--rm', '--network', this.internal, pinnedNodeImage(), 'node', '-e', "require('http').get('http://sacacuenta-app:3000/' + (process.argv[1] ?? ''),r=>process.exit(r.statusCode<500?0:1)).on('error',()=>process.exit(1))", mode === 'app' ? 'ready' : '']);
      if (probe.status === 0) break;
      if (attempt === 59) throw new Error(`upstream never answered: ${docker(['logs', this.appName]).stdout}${docker(['logs', this.appName]).stderr}`);
      await sleep(1000);
    }
    const conf = join(this.dir, 'sacacuenta.conf');
    cpSync(NGINX_CONF, conf); // the repository file, byte for byte
    const created = docker(['create', '--name', this.nginxName, '--network', this.edge, '-p', '127.0.0.1::443', '-p', '127.0.0.1::80', '-v', `${conf}:/etc/nginx/conf.d/default.conf:ro`, '-v', `${tlsDir}:/etc/nginx/tls:ro`, NGINX_IMAGE]);
    if (created.status !== 0) throw new Error(`nginx create failed: ${created.stderr}`);
    if (docker(['network', 'connect', this.internal, this.nginxName]).status !== 0) throw new Error('nginx network connect failed');
    if (docker(['start', this.nginxName]).status !== 0) throw new Error('nginx start failed');
    const portOf = (inner: string): number => Number(/:(\d+)\s*$/m.exec(docker(['port', this.nginxName, inner]).stdout)?.[1] ?? 0);
    this.httpsPort = portOf('443/tcp');
    this.httpPort = portOf('80/tcp');
    for (let attempt = 0; attempt < 40; attempt += 1) {
      try {
        const response = await this.https('GET /health HTTP/1.1');
        if (response.status > 0) return;
      } catch {
        // nginx is not accepting yet
      }
      await sleep(500);
    }
    throw new Error(`nginx never answered: ${docker(['logs', this.nginxName]).stderr}`);
  }

  /** A raw HTTPS request to the published nginx port, with the public `Host` header unless overridden. */
  https(requestLine: string, headers: readonly string[] = [], options: RawOptions = {}): Promise<RawResponse> {
    return rawRequest(this.httpsPort, requestLine, headers, { secure: true, servername: PUBLIC_HOST, hostHeader: PUBLIC_HOST, ...options });
  }

  /** A raw plain-HTTP request to the published nginx port 80. */
  http(requestLine: string, headers: readonly string[] = [], options: RawOptions = {}): Promise<RawResponse> {
    return rawRequest(this.httpPort, requestLine, headers, { hostHeader: PUBLIC_HOST, ...options });
  }

  stopApp(): void {
    docker(['stop', '-t', '1', this.appName]);
  }

  /** `docker port` of the application container: empty means nothing is published. */
  appPublishedPorts(): string {
    return docker(['port', this.appName]).stdout.trim();
  }

  isInternalNetwork(): boolean {
    return docker(['network', 'inspect', this.internal, '--format', '{{.Internal}}']).stdout.trim() === 'true';
  }

  /** Can a client on the EDGE network (where only nginx is published) reach the application by name or by container address? */
  edgeClientReachesApp(): boolean {
    const script = "const net=require('net');const s=net.connect({host:'sacacuenta-app',port:3000,timeout:3000},()=>process.exit(0));s.on('error',()=>process.exit(1));s.on('timeout',()=>process.exit(1))";
    return docker(['run', '--rm', '--network', this.edge, pinnedNodeImage(), 'node', '-e', script]).status === 0;
  }

  networksOf(container: 'app' | 'nginx'): string[] {
    const name = container === 'app' ? this.appName : this.nginxName;
    return docker(['inspect', name, '--format', '{{range $k, $v := .NetworkSettings.Networks}}{{$k}} {{end}}']).stdout.trim().split(/\s+/).filter(Boolean).sort();
  }

  appLog(): string {
    const logs = docker(['logs', this.appName]);
    return logs.stdout + logs.stderr;
  }

  down(): void {
    docker(['rm', '-f', this.nginxName, this.appName]);
    docker(['network', 'rm', this.edge, this.internal]);
    if (this.run !== null) void this.run.stop();
    if (this.dir !== '') rmSync(this.dir, { recursive: true, force: true });
  }
}
