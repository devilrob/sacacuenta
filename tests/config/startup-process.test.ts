/** Author: Roberto Martin — www.getconnection.us */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { closeDatabase } from '../../src/server/db';
import { migrateOnStartup } from '../../src/server/db/migrate';

/**
 * Black-box startup enforcement of ARC-CFG-1 through the repository-defined production start
 * path (`npm start`, built by `npm run build`): the ORIGINAL environment is validated by the
 * pre-Next launcher (`src/server/config/preflight.mts`), so invalid configuration terminates the
 * real process non-zero with one redacted line, never launches Next, and never answers HTTP. The
 * same file also holds the real-server HTTP evidence so that only one `next build` runs.
 */

const root = fileURLToPath(new URL('../..', import.meta.url));
const CANARY = 'canary-4d81c0aa-not-a-secret';

/** Host locations a test process must never resolve a data directory to. */
const FORBIDDEN_DATA_PATHS = ['/data', '/root/sacacuenta-forbidden', '/var/tmp/sacacuenta-forbidden'];

function isInside(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

/** The real path of `p` even when it (or its tail) does not exist yet: the deepest existing ancestor is resolved through symlinks. */
function resolveThroughSymlinks(p: string): string {
  let head = p;
  const tail: string[] = [];
  for (;;) {
    try {
      return join(realpathSync(head), ...tail.reverse());
    } catch {
      try {
        lstatSync(head);
        throw new Error(`DATA_DIR component ${head} exists but cannot be resolved (dangling symlink)`);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      }
      const parent = dirname(head);
      if (parent === head) throw new Error(`DATA_DIR ${p} cannot be resolved`);
      tail.push(basename(head));
      head = parent;
    }
  }
}

/**
 * One disposable root per test process, created lazily under the (real) temp directory. Every DATA_DIR handed to a child process
 * must resolve (symlinks included) inside it. The root itself must not be, or lie under, a forbidden host location.
 */
let disposableRootDir: string | undefined;
function disposableRoot(): string {
  if (disposableRootDir === undefined) {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'sacacuenta-startup-')));
    if (FORBIDDEN_DATA_PATHS.some((forbidden) => isInside(forbidden, dir) || isInside(dir, forbidden))) {
      rmSync(dir, { recursive: true, force: true });
      throw new Error(`the disposable test root ${dir} overlaps a forbidden host location`);
    }
    disposableRootDir = dir;
  }
  return disposableRootDir;
}

/** Throws unless `value` is an absolute path that, with symlinks resolved, lies inside `root` and outside every forbidden location. */
function assertDisposableDataDir(value: unknown, root: string): string {
  if (typeof value !== 'string' || value === '') throw new Error('DATA_DIR must be set to a non-empty string before a child process is spawned');
  if (value.includes('\0')) throw new Error('DATA_DIR contains a NUL byte');
  if (!isAbsolute(value)) throw new Error('DATA_DIR must be an absolute path');
  const resolved = resolveThroughSymlinks(value);
  if (FORBIDDEN_DATA_PATHS.some((forbidden) => isInside(forbidden, resolved))) throw new Error('DATA_DIR resolves to a forbidden host location');
  if (!isInside(root, resolved) || resolved === root) throw new Error('DATA_DIR resolves outside the disposable test root');
  return value;
}

/**
 * A minimal, explicit environment for a child process: nothing from the test runner (e.g. NODE_ENV=test or its DATA_DIR) leaks in. DATA_DIR is ALWAYS set explicitly: a caller-supplied value must pass
 * `assertDisposableDataDir` (or, for a deliberate relative-path configuration probe, be a non-empty RELATIVE path that the
 * launcher rejects under CFG-X7 before any directory or database is touched); otherwise a fresh disposable directory is used.
 * An unset, empty, absolute-but-outside, forbidden or symlink-escaping value throws BEFORE any process is spawned.
 */
function childEnv(extra: Record<string, string> = {}, options: { relativeDataDirProbe?: boolean } = {}): NodeJS.ProcessEnv {
  const env: Record<string, string> = {};
  for (const key of ['PATH', 'HOME', 'TMPDIR', 'LANG']) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  // Next augments ProcessEnv with a required NODE_ENV; the child intentionally gets none unless `extra` sets it.
  // / CFG-X1: production mode (`npm start`, `next start`) requires COOKIE_SECRET; a compliant fake value is supplied by
  // default, and a test that wants it missing or invalid passes its own value (an empty string counts as unset).
  const merged: Record<string, string> = { ...env, COOKIE_SECRET: 'test-only-not-a-secret-cookie-0123456789abcdef', RATE_PROVIDER: 'manual', ...extra };
  if ('DATA_DIR' in extra) {
    const supplied = extra['DATA_DIR'];
    if (options.relativeDataDirProbe === true) {
      if (supplied === '' || isAbsolute(supplied) || supplied.includes('\0')) throw new Error('a relative DATA_DIR probe must be a non-empty relative path');
    } else {
      assertDisposableDataDir(supplied, disposableRoot());
    }
  } else {
    merged['DATA_DIR'] = assertDisposableDataDir(tempDataDir(), disposableRoot());
  }
  return merged as NodeJS.ProcessEnv;
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as net.AddressInfo;
      server.close(() => resolve(port));
    });
  });
}

function httpGet(port: number, timeoutMs = 300): Promise<{ status: number; body: string } | null> {
  return new Promise((resolve) => {
    const request = http.get({ host: '127.0.0.1', port, path: '/', timeout: timeoutMs }, (response) => {
      let body = '';
      response.setEncoding('utf8');
      response.on('data', (chunk: string) => (body += chunk));
      response.on('end', () => resolve({ status: response.statusCode ?? 0, body }));
      response.on('error', () => resolve(null));
    });
    request.on('timeout', () => {
      request.destroy();
      resolve(null);
    });
    request.on('error', () => resolve(null));
  });
}

/** True when something accepts a TCP connection on the port (i.e. a server is listening). */
function tcpOpen(port: number, timeoutMs = 300): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port, timeout: timeoutMs });
    socket.once('connect', () => {
      socket.destroy();
      resolve(true);
    });
    socket.once('timeout', () => {
      socket.destroy();
      resolve(false);
    });
    socket.once('error', () => resolve(false));
  });
}

interface Started {
  readonly child: ChildProcess;
  readonly output: () => string;
  readonly exited: Promise<number | null>;
  readonly hasExited: () => boolean;
}

const running: ChildProcess[] = [];

function startApp(env: Record<string, string>, script: 'start' | 'dev' = 'start', options: { relativeDataDirProbe?: boolean } = {}): Started {
  const args = script === 'start' ? ['start'] : ['run', script];
  const child = spawn('npm', args, { cwd: root, env: childEnv(env, options), detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
  running.push(child);
  let out = '';
  let done = false;
  child.stdout?.on('data', (chunk: Buffer) => (out += chunk.toString()));
  child.stderr?.on('data', (chunk: Buffer) => (out += chunk.toString()));
  const exited = new Promise<number | null>((resolve) => {
    child.once('exit', (code) => {
      done = true;
      resolve(code);
    });
  });
  return { child, output: () => out, exited, hasExited: () => done };
}

function killGroup(child: ChildProcess): void {
  if (child.pid === undefined) return;
  try {
    process.kill(-child.pid, 'SIGTERM');
  } catch {
    /* already gone */
  }
}

/** Polls the port with real HTTP requests until the process exits (or answers, which ends the observation); returns what was seen. */
async function observeUntilExit(
  app: Started,
  port: number,
  budgetMs = 60_000,
): Promise<{ attempts: number; answers: number[]; tcpAccepts: number; code: number | null }> {
  const deadline = Date.now() + budgetMs;
  const answers: number[] = [];
  let attempts = 0;
  let tcpAccepts = 0;
  while (!app.hasExited()) {
    if (Date.now() > deadline) {
      killGroup(app.child);
      throw new Error('process did not exit within the time budget');
    }
    if (await tcpOpen(port)) tcpAccepts += 1;
    const response = await httpGet(port);
    attempts += 1;
    if (response !== null) {
      // The server is serving: that is already the failure being tested for, so stop it and report the status.
      answers.push(response.status);
      killGroup(app.child);
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  return { attempts, answers, tcpAccepts, code: await app.exited };
}

function startupLine(output: string): { level: string; msg: string; issues: Array<{ variable: string; rule: string }> } {
  const line = output.split('\n').find((l) => l.startsWith('{"level":"error"'));
  expect(line, `expected one redacted startup line in:\n${output}`).toBeDefined();
  return JSON.parse(line as string);
}

/** True once no process of the group (npm, launcher, Next) is left. */
async function groupGone(child: ChildProcess, budgetMs = 3000): Promise<boolean> {
  if (child.pid === undefined) return true;
  const deadline = Date.now() + budgetMs;
  for (;;) {
    try {
      process.kill(-child.pid, 0);
    } catch {
      return true;
    }
    if (Date.now() > deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

/** The launcher rejected the configuration: non-zero exit, Next never launched, nothing ever listened or answered. */
function expectRejectedBeforeNext(app: Started, seen: { attempts: number; answers: number[]; tcpAccepts: number; code: number | null }): void {
  expect(seen.code).toBe(1);
  expect(seen.attempts).toBeGreaterThan(0);
  expect(seen.answers).toEqual([]);
  expect(seen.tcpAccepts).toBe(0);
  expect(app.output()).not.toMatch(/Next\.js|Ready in|Local:/);
}

beforeAll(() => {
  const build = spawnSync('npm', ['run', 'build'], { cwd: root, env: childEnv(), encoding: 'utf8', timeout: 240_000 });
  expect(build.status, build.stdout + build.stderr).toBe(0);
}, 300_000);

const tempDirs: string[] = [];

/** An isolated, absolute DATA_DIR inside the disposable root (production start requires absolute, CFG-X7); removed after each test. */
function tempDataDir(): string {
  const dir = mkdtempSync(join(disposableRoot(), 'data-'));
  tempDirs.push(dir);
  return dir;
}

/** SIGTERM, wait for the whole process group (npm, launcher, Next) to end, then SIGKILL whatever ignored it. */
async function terminateGroup(child: ChildProcess): Promise<void> {
  killGroup(child);
  if (await groupGone(child, 5000)) return;
  if (child.pid !== undefined) {
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch {
      /* already gone */
    }
  }
  expect(await groupGone(child, 5000), `process group ${child.pid} survived SIGKILL`).toBe(true);
}

afterEach(async () => {
  // Every started server is terminated AND awaited before its data directory is deleted: a server still holding
  // the database open must never lose its directory under it, and no orphan may outlive the test that started it.
  const started = running.splice(0);
  try {
    await Promise.all(started.map(terminateGroup));
  } finally {
    for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  }
});

afterAll(() => {
  if (disposableRootDir !== undefined) rmSync(disposableRootDir, { recursive: true, force: true });
});

describe('DATA_DIR isolation of every child process: explicit, disposable, verified before anything is spawned', () => {
  it('childEnv always carries an explicit absolute DATA_DIR inside the disposable root, never inherited from the runner', () => {
    const previous = process.env['DATA_DIR'];
    process.env['DATA_DIR'] = '/data';
    try {
      const env = childEnv();
      const dir = env['DATA_DIR'];
      expect(typeof dir).toBe('string');
      expect(isAbsolute(dir as string)).toBe(true);
      expect(dir).not.toBe('/data');
      expect(isInside(disposableRoot(), realpathSync(dir as string))).toBe(true);
      expect(readdirSync(dir as string)).toEqual([]);
      const given = tempDataDir();
      expect(childEnv({ DATA_DIR: given })['DATA_DIR']).toBe(given);
      expect(childEnv({ PORT: '1' })['DATA_DIR']).toMatch(/sacacuenta-startup-[^/]+\/data-/);
    } finally {
      if (previous === undefined) delete process.env['DATA_DIR'];
      else process.env['DATA_DIR'] = previous;
    }
  });

  it('the effective environment of a real child process (not the application) contains exactly the explicit DATA_DIR', () => {
    const env = childEnv({ PORT: '4321' });
    const probe = spawnSync(process.execPath, ['-e', 'process.stdout.write(JSON.stringify({ dataDir: process.env.DATA_DIR ?? null, cookie: Boolean(process.env.COOKIE_SECRET) }))'], { env, encoding: 'utf8' });
    expect(probe.status).toBe(0);
    const seen = JSON.parse(probe.stdout) as { dataDir: string | null; cookie: boolean };
    expect(seen.dataDir).toBe(env['DATA_DIR']);
    expect(isInside(disposableRoot(), realpathSync(seen.dataDir as string))).toBe(true);
    expect(seen.cookie).toBe(true);
  });

  it('rejects, before anything is spawned, an empty, relative, NUL-containing, host or outside DATA_DIR', () => {
    expect(() => childEnv({ DATA_DIR: '' })).toThrow(/non-empty/);
    expect(() => childEnv({ DATA_DIR: 'relative/dir' })).toThrow(/absolute/);
    expect(() => childEnv({ DATA_DIR: `${disposableRoot()}/x\0y` })).toThrow(/NUL/);
    expect(() => childEnv({ DATA_DIR: '/data' })).toThrow(/forbidden host location/);
    expect(() => childEnv({ DATA_DIR: '/data/anything/below' })).toThrow(/forbidden host location/);
    expect(() => childEnv({ DATA_DIR: '/root/sacacuenta-forbidden' })).toThrow(/forbidden host location/);
    expect(() => childEnv({ DATA_DIR: '/var/tmp/sacacuenta-forbidden/copy' })).toThrow(/forbidden host location/);
    expect(() => childEnv({ DATA_DIR: tmpdir() })).toThrow(/outside the disposable test root/);
    expect(() => childEnv({ DATA_DIR: disposableRoot() })).toThrow(/outside the disposable test root/);
    expect(() => childEnv({ DATA_DIR: join(disposableRoot(), '..', 'escape') })).toThrow(/outside the disposable test root/);
  });

  it('rejects a symlink escape (live and dangling) and accepts a symlink that stays inside the root', () => {
    const outside = mkdtempSync(join(tmpdir(), 'sacacuenta-outside-'));
    tempDirs.push(outside);
    const inside = tempDataDir();
    const liveEscape = join(inside, 'live');
    symlinkSync(outside, liveEscape);
    expect(() => childEnv({ DATA_DIR: liveEscape })).toThrow(/outside the disposable test root/);
    expect(() => childEnv({ DATA_DIR: join(liveEscape, 'child-not-created') })).toThrow(/outside the disposable test root/);
    const dangling = join(inside, 'dangling');
    symlinkSync(join(outside, 'does-not-exist'), dangling);
    expect(() => childEnv({ DATA_DIR: dangling })).toThrow(/dangling symlink/);
    const stays = join(inside, 'stays');
    symlinkSync(inside, stays);
    expect(childEnv({ DATA_DIR: join(stays, 'sub') })['DATA_DIR']).toBe(join(stays, 'sub'));
  });

  it('a relative DATA_DIR is accepted only as an explicit CFG-X7 configuration probe, and still never empty or absolute', () => {
    expect(childEnv({ DATA_DIR: './relative-probe' }, { relativeDataDirProbe: true })['DATA_DIR']).toBe('./relative-probe');
    expect(() => childEnv({ DATA_DIR: './relative-probe' })).toThrow(/absolute/);
    expect(() => childEnv({ DATA_DIR: '' }, { relativeDataDirProbe: true })).toThrow(/relative/);
    expect(() => childEnv({ DATA_DIR: '/data' }, { relativeDataDirProbe: true })).toThrow(/relative/);
  });

  it('startApp refuses to spawn when DATA_DIR is not disposable (nothing is started)', () => {
    const before = running.length;
    expect(() => startApp({ PORT: '4322', DATA_DIR: '/data' })).toThrow(/forbidden host location/);
    expect(running.length).toBe(before);
  });
});

describe('startup enforcement of ARC-CFG-1 via `npm start`', () => {
  it('builds even when the RUNTIME configuration is invalid (validation is not a build-time requirement)', () => {
    const build = spawnSync('npm', ['run', 'build'], {
      cwd: root,
      env: childEnv({ ADS_ENABLED: 'TRUE' }),
      encoding: 'utf8',
      timeout: 240_000,
    });
    expect(build.status, build.stdout + build.stderr).toBe(0);
    expect(build.stdout + build.stderr).not.toContain('invalid configuration');
  }, 300_000);

  it('ADS_ENABLED=TRUE: exits non-zero with one redacted line and never answers HTTP', async () => {
    const port = await freePort();
    const app = startApp({ PORT: String(port), ADS_ENABLED: 'TRUE' });
    const seen = await observeUntilExit(app, port);
    expect(seen.code).toBe(1);
    expect(seen.attempts).toBeGreaterThan(0);
    expect(seen.answers).toEqual([]);
    const line = startupLine(app.output());
    expect(line).toEqual({
      level: 'error',
      msg: 'invalid configuration',
      issues: [{ variable: 'ADS_ENABLED', rule: 'ADS_ENABLED_BOOLEAN' }],
    });
    expect(JSON.stringify(line)).not.toContain('TRUE');
  }, 90_000);

  it('RATE_PROVIDER=mock is refused in production before Next starts', async () => {
    const port = await freePort();
    const app = startApp({ PORT: String(port), RATE_PROVIDER: 'mock' });
    const seen = await observeUntilExit(app, port);
    expectRejectedBeforeNext(app, seen);
    expect(startupLine(app.output())).toEqual({
      level: 'error',
      msg: 'invalid configuration',
      issues: [{ variable: 'RATE_PROVIDER', rule: 'CFG-X2' }],
    });
  }, 90_000);

  it('a distinctive invalid LOG_LEVEL canary is never echoed to stdout or stderr', async () => {
    const port = await freePort();
    const app = startApp({ PORT: String(port), LOG_LEVEL: CANARY });
    const seen = await observeUntilExit(app, port);
    expect(seen.code).toBe(1);
    expect(seen.answers).toEqual([]);
    expect(startupLine(app.output()).issues).toEqual([{ variable: 'LOG_LEVEL', rule: 'LOG_LEVEL_ENUM' }]);
    expect(app.output()).not.toContain(CANARY);
  }, 90_000);

  it('a distinctive invalid ADS_ENABLED canary is never echoed either', async () => {
    const port = await freePort();
    const app = startApp({ PORT: String(port), ADS_ENABLED: CANARY });
    const seen = await observeUntilExit(app, port);
    expect(seen.code).toBe(1);
    expect(seen.answers).toEqual([]);
    expect(app.output()).not.toContain(CANARY);
  }, 90_000);

  it('CFG-X7: NODE_ENV=production with a relative DATA_DIR fails before serving and names variable and rule only', async () => {
    const port = await freePort();
    const app = startApp({ PORT: String(port), NODE_ENV: 'production', DATA_DIR: `./relative-${CANARY}` }, 'start', { relativeDataDirProbe: true });
    const seen = await observeUntilExit(app, port);
    expect(seen.code).toBe(1);
    expect(seen.answers).toEqual([]);
    expect(startupLine(app.output()).issues).toEqual([{ variable: 'DATA_DIR', rule: 'CFG-X7' }]);
    expect(app.output()).not.toContain(CANARY);
  }, 90_000);

  it('NODE_ENV unset: `npm start` validates under production (next start defaults NODE_ENV=production), so a relative DATA_DIR fails', async () => {
    const port = await freePort();
    const app = startApp({ PORT: String(port), DATA_DIR: `./relative-${CANARY}` }, 'start', { relativeDataDirProbe: true });
    const seen = await observeUntilExit(app, port);
    expectRejectedBeforeNext(app, seen);
    expect(startupLine(app.output()).issues).toEqual([{ variable: 'DATA_DIR', rule: 'CFG-X7' }]);
    expect(app.output()).not.toContain(CANARY);
  }, 90_000);

  it('valid (default) configuration starts, serves the first page, the calculator, with HTTP 200, and stops cleanly', async () => {
    const port = await freePort();
    const app = startApp({ PORT: String(port) });
    const deadline = Date.now() + 60_000;
    let response: { status: number; body: string } | null = null;
    while (response === null || response.status !== 200) {
      if (app.hasExited()) throw new Error(`process exited early:\n${app.output()}`);
      if (Date.now() > deadline) throw new Error(`no HTTP 200 in time:\n${app.output()}`);
      response = await httpGet(port, 1000);
      if (response === null || response.status !== 200) await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(response.body).toContain('<html lang="es">');
    expect(response.body).toMatch(/<a class="app-header__brand" href="\/">.*?SacaCuenta<\/a>/);
    expect(response.body).toContain('<h1 class="page-title">¿A cuánto lo vendo?</h1>');
    expect(response.body).toContain('<form class="panel calc__form" aria-label="Datos de la cuenta"');
    expect(app.output()).not.toContain('invalid configuration');
    killGroup(app.child);
    await app.exited;
    expect(app.hasExited()).toBe(true);
  }, 120_000);
});

/** Each row: the value handed to `npm start` (built from a known-free port) and the accepted rule that rejects it. */
const invalidPorts: ReadonlyArray<{ name: string; value: (port: number) => string; rule: 'PORT_DIGITS' | 'PORT_RANGE' }> = [
  { name: '<port>x (P01T02R1-F-001)', value: (port) => `${port}x`, rule: 'PORT_DIGITS' },
  { name: 'x<port>', value: (port) => `x${port}`, rule: 'PORT_DIGITS' },
  { name: '<port>.0', value: (port) => `${port}.0`, rule: 'PORT_DIGITS' },
  { name: '+<port>', value: (port) => `+${port}`, rule: 'PORT_DIGITS' },
  { name: '-<port>', value: (port) => `-${port}`, rule: 'PORT_DIGITS' },
  { name: 'not-valid', value: () => 'not-valid', rule: 'PORT_DIGITS' },
  { name: '0', value: () => '0', rule: 'PORT_RANGE' },
  { name: '65536', value: () => '65536', rule: 'PORT_RANGE' },
  { name: '(empty)', value: () => '', rule: 'PORT_DIGITS' },
];

describe('strict PORT contract on the real `npm start` path', () => {
  it.each(invalidPorts)('PORT=$name: exits non-zero before Next is launched, never listens or answers, redacts the value', async ({ value, rule }) => {
    const port = await freePort();
    const raw = value(port);
    const app = startApp({ PORT: raw });
    const seen = await observeUntilExit(app, port);
    expectRejectedBeforeNext(app, seen);
    expect(startupLine(app.output())).toEqual({
      level: 'error',
      msg: 'invalid configuration',
      issues: [{ variable: 'PORT', rule }],
    });
    // The rejected value (which embeds the free port for most rows) never reaches stdout/stderr.
    if (raw.includes(String(port))) expect(app.output()).not.toContain(raw);
    expect(await groupGone(app.child)).toBe(true);
  }, 90_000);

  it('PORT=<free port>x is judged as the ORIGINAL string, not as the port Next would normalize it to (primary regression)', async () => {
    const port = await freePort();
    const app = startApp({ PORT: `${port}x` });
    const seen = await observeUntilExit(app, port);
    // Against the R1 startup path Next parsed `${port}x` to `${port}`, listened there and answered 200.
    expect(seen.answers).not.toContain(200);
    expectRejectedBeforeNext(app, seen);
    expect(startupLine(app.output()).issues).toEqual([{ variable: 'PORT', rule: 'PORT_DIGITS' }]);
    expect(await groupGone(app.child)).toBe(true);
  }, 90_000);

  it('the same free port as a plain numeric PORT is valid: validation passes and GET / answers 200 there', async () => {
    const port = await freePort();
    const app = startApp({ PORT: String(port) });
    const deadline = Date.now() + 60_000;
    let response: { status: number; body: string } | null = null;
    while (response === null || response.status !== 200) {
      if (app.hasExited()) throw new Error(`process exited early:\n${app.output()}`);
      if (Date.now() > deadline) throw new Error(`no HTTP 200 in time:\n${app.output()}`);
      response = await httpGet(port, 1000);
      if (response === null || response.status !== 200) await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(response.body).toContain('<h1 class="page-title">¿A cuánto lo vendo?</h1>');
    expect(app.output()).not.toContain('invalid configuration');
    killGroup(app.child);
    await app.exited;
    expect(await groupGone(app.child)).toBe(true);
  }, 120_000);
});

describe('startup enforcement via `npm run dev` (same pre-Next launcher)', () => {
  it('PORT=<free port>x: exits non-zero before `next dev` is launched', async () => {
    const port = await freePort();
    const app = startApp({ PORT: `${port}x` }, 'dev');
    const seen = await observeUntilExit(app, port);
    expectRejectedBeforeNext(app, seen);
    expect(startupLine(app.output()).issues).toEqual([{ variable: 'PORT', rule: 'PORT_DIGITS' }]);
    expect(await groupGone(app.child)).toBe(true);
  }, 90_000);

  it('ADS_ENABLED=TRUE: exits non-zero before `next dev` is launched, redacted', async () => {
    const port = await freePort();
    const app = startApp({ PORT: String(port), ADS_ENABLED: 'TRUE' }, 'dev');
    const seen = await observeUntilExit(app, port);
    expectRejectedBeforeNext(app, seen);
    expect(startupLine(app.output()).issues).toEqual([{ variable: 'ADS_ENABLED', rule: 'ADS_ENABLED_BOOLEAN' }]);
    expect(app.output()).not.toContain('TRUE');
    expect(await groupGone(app.child)).toBe(true);
  }, 90_000);
});

describe('Build metadata is validated by the same startup path (invalid -> exit before Next)', () => {
  const invalid: ReadonlyArray<{ name: string; value: string; rule: string }> = [
    { name: 'APP_VERSION', value: `bad version ${CANARY}!`, rule: 'APP_VERSION_FORMAT' },
    { name: 'BUILD_SHA', value: `NOT-HEX-${CANARY}`, rule: 'BUILD_SHA_FORMAT' },
    { name: 'BUILD_TIME', value: `yesterday-${CANARY}`, rule: 'BUILD_TIME_FORMAT' },
    { name: 'BUILD_TIME', value: '2026-02-30T00:00:00Z', rule: 'BUILD_TIME_FORMAT' },
  ];

  it.each(invalid)('$name=$value: exits non-zero before Next, never listens or answers, redacted', async ({ name, value, rule }) => {
    const port = await freePort();
    const app = startApp({ PORT: String(port), DATA_DIR: tempDataDir(), [name]: value });
    const seen = await observeUntilExit(app, port);
    expectRejectedBeforeNext(app, seen);
    expect(startupLine(app.output())).toEqual({
      level: 'error',
      msg: 'invalid configuration',
      issues: [{ variable: name, rule }],
    });
    expect(app.output()).not.toContain(value);
    expect(await groupGone(app.child)).toBe(true);
  }, 90_000);
});

interface Answer {
  readonly status: number;
  readonly headers: Headers;
  readonly text: string;
}

async function request(port: number, path: string, method = 'GET'): Promise<Answer> {
  const response = await fetch(`http://127.0.0.1:${port}${path}`, { method, redirect: 'manual', signal: AbortSignal.timeout(5000) });
  return { status: response.status, headers: response.headers, text: await response.text() };
}

/** Starts `npm start` with the given env and waits (bounded) until the home page answers 200. */
async function startServing(env: Record<string, string>): Promise<{ app: Started; port: number }> {
  const port = await freePort();
  const app = startApp({ PORT: String(port), ...env });
  const deadline = Date.now() + 60_000;
  for (;;) {
    if (app.hasExited()) throw new Error(`process exited early:\n${app.output()}`);
    if (Date.now() > deadline) throw new Error(`no HTTP 200 in time:\n${app.output()}`);
    const response = await httpGet(port, 1000);
    if (response?.status === 200) break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return { app, port };
}

async function stop(app: Started): Promise<void> {
  killGroup(app.child);
  await app.exited;
  expect(await groupGone(app.child)).toBe(true);
}

const UNKNOWN_VERSION = { name: 'sacacuenta', version: 'unknown', commit: 'unknown', buildTime: 'unknown' };

describe('operational endpoints over real HTTP (ARC-API-1, ARC-OBS-3)', () => {
  it('valid config: /health, /ready, /version answer with the contracted JSON, no-store, no cookie, no request id', async () => {
    const dataDir = tempDataDir();
    const { app, port } = await startServing({
      DATA_DIR: dataDir,
      APP_VERSION: '0.0.0-dev',
      BUILD_SHA: 'abc1234',
      BUILD_TIME: '2026-09-20T18:00:00Z',
    });
    const health = await request(port, '/health');
    const ready = await request(port, '/ready');
    const version = await request(port, '/version');
    expect([health.status, ready.status, version.status]).toEqual([200, 200, 200]);
    expect(JSON.parse(health.text)).toEqual({ status: 'ok' });
    expect(JSON.parse(ready.text)).toEqual({ status: 'ready', checks: { config: true, dataDir: true, database: true, migrations: true } });
    expect(JSON.parse(version.text)).toEqual({
      name: 'sacacuenta',
      version: '0.0.0-dev',
      commit: 'abc1234',
      buildTime: '2026-09-20T18:00:00Z',
    });
    for (const answer of [health, ready, version]) {
      expect(answer.headers.get('cache-control')).toBe('no-store');
      expect(answer.headers.get('content-type')).toBe('application/json');
      expect(answer.headers.get('set-cookie')).toBeNull();
      // Exactly one valid request id (a duplicate would be comma-joined and not match); was: none.
      expect(answer.headers.get('x-request-id')).toMatch(/^req_[0-9a-f]{32}$/);
      expect(answer.text).not.toContain(dataDir);
    }
    // The readiness probe left nothing behind, the database file is at its ARC-DB-1 path, and the
    // home page (the calculator) is served without a cookie.
    expect(readdirSync(dataDir).filter((name) => name.startsWith('.ready-probe'))).toEqual([]);
    expect(readdirSync(dataDir)).toContain('sacacuenta.sqlite');
    const home = await request(port, '/');
    expect(home.status).toBe(200);
    expect(home.text).toContain('<h1 class="page-title">¿A cuánto lo vendo?</h1>');
    expect(home.headers.get('set-cookie')).toBeNull();
    await stop(app);
  }, 120_000);

  it.each([
    ['unset', {}],
    ['empty (E≡U)', { APP_VERSION: '', BUILD_SHA: '', BUILD_TIME: '' }],
  ])('build metadata %s: startup succeeds and /version reports `unknown` for all three', async (_label, extra) => {
    const { app, port } = await startServing({ DATA_DIR: tempDataDir(), ...extra });
    const version = await request(port, '/version');
    expect(version.status).toBe(200);
    expect(JSON.parse(version.text)).toEqual(UNKNOWN_VERSION);
    await stop(app);
  }, 120_000);

  it('readiness failure: a missing DATA_DIR gives 503 not_ready with dataDir=false while /health stays 200', async () => {
    const missing = join(tempDataDir(), 'not-created');
    const { app, port } = await startServing({ DATA_DIR: missing });
    const ready = await request(port, '/ready');
    expect(ready.status).toBe(503);
    expect(JSON.parse(ready.text)).toEqual({ status: 'not_ready', checks: { config: true, dataDir: false, database: false, migrations: false } });
    expect(ready.headers.get('cache-control')).toBe('no-store');
    expect(ready.text).not.toContain(missing);
    expect((await request(port, '/health')).status).toBe(200);
    expect(readdirSync(join(missing, '..'))).toEqual([]);
    await stop(app);
  }, 120_000);

  it('readiness failure: DATA_DIR that is a regular file gives 503 and the file is untouched', async () => {
    const dir = tempDataDir();
    const file = join(dir, 'not-a-directory');
    writeFileSync(file, 'x');
    const { app, port } = await startServing({ DATA_DIR: file });
    const ready = await request(port, '/ready');
    expect(ready.status).toBe(503);
    expect(JSON.parse(ready.text)).toEqual({ status: 'not_ready', checks: { config: true, dataDir: false, database: false, migrations: false } });
    expect(readdirSync(dir)).toEqual(['not-a-directory']);
    await stop(app);
  }, 120_000);

  it('every other method is 405 with Allow: GET and no-store on all three routes (HEAD and OPTIONS included)', async () => {
    const { app, port } = await startServing({ DATA_DIR: tempDataDir() });
    for (const path of ['/health', '/ready', '/version']) {
      for (const method of ['HEAD', 'OPTIONS', 'POST', 'PUT', 'PATCH', 'DELETE']) {
        const answer = await request(port, path, method);
        expect(answer.status, `${method} ${path}`).toBe(405);
        expect(answer.headers.get('allow'), `${method} ${path}`).toBe('GET');
        expect(answer.headers.get('cache-control'), `${method} ${path}`).toBe('no-store');
        expect(answer.headers.get('set-cookie'), `${method} ${path}`).toBeNull();
        expect(answer.text, `${method} ${path}`).toBe('');
      }
      expect((await request(port, path)).status, `GET ${path} still answers`).toBe(200);
    }
    await stop(app);
  }, 120_000);
});

/**
 * The startup migration gate (`src/instrumentation.ts`) against the real production server. `next start` reads
 * `migrations/` from its working directory, so the failure and ordering cases run it from a throw-away application
 * directory that links the real build (`.next`, `node_modules`, `package.json`, `next.config.ts`) and holds a FIXTURE
 * `migrations/` directory: the repository's authoritative migration file is never touched. `npm start` and the
 * standalone `server.js` cover the real migration set.
 */
describe('startup migrations before serving (ARC-DB-2, ARC-OBS-3)', () => {
  const REAL_MIGRATIONS = join(root, 'migrations');
  const SLOW_ROWS = 3_000_000;
  const SLOW = `CREATE TABLE slow (x INTEGER NOT NULL) STRICT;\nWITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${SLOW_ROWS}) INSERT INTO slow (x) SELECT i FROM n;\n`;

  /** A working directory that runs the real production build against the given fixture migration files. */
  function fixtureApp(files: Record<string, string>): string {
    const cwd = mkdtempSync(join(tmpdir(), 'sacacuenta-app-'));
    tempDirs.push(cwd);
    for (const name of ['.next', 'node_modules', 'package.json', 'next.config.ts']) symlinkSync(join(root, name), join(cwd, name));
    mkdirSync(join(cwd, 'migrations'));
    for (const [name, sql] of Object.entries(files)) writeFileSync(join(cwd, 'migrations', name), sql);
    return cwd;
  }

  /** Production `next start` (no preflight: these tests are about the migration gate, not configuration) in `cwd`. */
  function startNextIn(cwd: string, env: Record<string, string>): Started {
    const child = spawn(process.execPath, [join(root, 'node_modules/next/dist/bin/next'), 'start', '-p', env['PORT'] as string], {
      cwd,
      env: childEnv({ NODE_ENV: 'production', NEXT_TELEMETRY_DISABLED: '1', ...env }),
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    running.push(child);
    let out = '';
    let done = false;
    child.stdout?.on('data', (chunk: Buffer) => (out += chunk.toString()));
    child.stderr?.on('data', (chunk: Buffer) => (out += chunk.toString()));
    const exited = new Promise<number | null>((resolve) => {
      child.once('exit', (code) => {
        done = true;
        resolve(code);
      });
    });
    return { child, output: () => out, exited, hasExited: () => done };
  }

  function readDb<T>(dataDir: string, work: (db: DatabaseSync) => T): T {
    const db = new DatabaseSync(join(dataDir, 'sacacuenta.sqlite'));
    try {
      return work(db);
    } finally {
      db.close();
    }
  }
  const tableNames = (dataDir: string): string[] =>
    readDb(dataDir, (db) => db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all().map((row) => String(row['name'])));

  /** Requests until the process exits (or 30 s pass); returns every status seen and the exit code. */
  async function observeFailedStart(app: Started, port: number): Promise<{ statuses: number[]; code: number | null }> {
    const statuses: number[] = [];
    const deadline = Date.now() + 30_000;
    while (!app.hasExited() && Date.now() < deadline) {
      const answer = await httpGet(port, 200);
      if (answer !== null) statuses.push(answer.status);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    return { statuses, code: app.hasExited() ? await app.exited : null };
  }

  it('`npm start` on a fresh DATA_DIR applies every real migration before the first answer: schema, migration rows, /ready migrations=true, no user created', async () => {
    const dataDir = tempDataDir();
    const { app, port } = await startServing({ DATA_DIR: dataDir });
    // The first answer has been received, so the migrations have already completed and were recorded.
    expect(tableNames(dataDir)).toEqual(['ad_clicks', 'ad_impressions', 'ad_slots', 'ad_tracking_uses', 'admin_audit', 'admin_sessions', 'advertisers', 'campaign_slots', 'campaigns', 'creatives', 'daily_counters', 'import_parts', 'import_transfers', 'manual_rates', 'product_acquisition_versions', 'product_additional_costs', 'products', 'provider_health', 'provider_instruments', 'provider_rejections', 'provider_sync_state', 'rate_snapshots', 'schema_migrations', 'sessions', 'users']);
    expect(readDb(dataDir, (db) => db.prepare('SELECT id, name, checksum FROM schema_migrations').all())).toEqual([
      { id: 1, name: 'identity', checksum: migrateOnStartupChecksum('0001_identity.sql') },
      { id: 2, name: 'rate_snapshots', checksum: migrateOnStartupChecksum('0002_rate_snapshots.sql') },
      { id: 3, name: 'manual_rates', checksum: migrateOnStartupChecksum('0003_manual_rates.sql') },
      { id: 4, name: 'inventory', checksum: migrateOnStartupChecksum('0004_inventory.sql') },
      { id: 5, name: 'ads', checksum: migrateOnStartupChecksum('0005_ads.sql') },
      { id: 6, name: 'ad_tracking_uses', checksum: migrateOnStartupChecksum('0006_ad_tracking_uses.sql') },
      { id: 7, name: 'admin_sessions', checksum: migrateOnStartupChecksum('0007_admin_sessions.sql') },
      { id: 8, name: 'admin_audit', checksum: migrateOnStartupChecksum('0008_admin_audit.sql') },
      { id: 9, name: 'provider_health', checksum: migrateOnStartupChecksum('0009_provider_health.sql') },
      { id: 10, name: 'daily_counters', checksum: migrateOnStartupChecksum('0010_daily_counters.sql') },
      { id: 11, name: 'provider_instruments', checksum: migrateOnStartupChecksum('0011_provider_instruments.sql') },
      { id: 12, name: 'instrument_decisions', checksum: migrateOnStartupChecksum('0012_instrument_decisions.sql') },
      { id: 13, name: 'provider_sync_state', checksum: migrateOnStartupChecksum('0013_provider_sync_state.sql') },
      { id: 14, name: 'withdrawal_provenance', checksum: migrateOnStartupChecksum('0014_withdrawal_provenance.sql') },
      { id: 15, name: 'observation_provenance', checksum: migrateOnStartupChecksum('0015_observation_provenance.sql') },
      { id: 16, name: 'purchase_rate_provenance', checksum: migrateOnStartupChecksum('0016_purchase_rate_provenance.sql') },
      { id: 17, name: 'portable_products', checksum: migrateOnStartupChecksum('0017_portable_products.sql') },
      { id: 18, name: 'additional_purchases', checksum: migrateOnStartupChecksum('0018_additional_purchases.sql') },
      { id: 19, name: 'import_parts', checksum: migrateOnStartupChecksum('0019_import_parts.sql') },
      { id: 20, name: 'import_transfers', checksum: migrateOnStartupChecksum('0020_import_transfers.sql') },
    ]);
    const ready = await request(port, '/ready');
    expect(ready.status).toBe(200);
    expect(JSON.parse(ready.text)).toEqual({ status: 'ready', checks: { config: true, dataDir: true, database: true, migrations: true } });
    // ARC-ID-7: neither the migration nor the readiness probe creates users.
    expect(readDb(dataDir, (db) => db.prepare('SELECT (SELECT count(*) FROM users) AS users, (SELECT count(*) FROM sessions) AS sessions').get())).toEqual({ users: 0, sessions: 0 });
    await stop(app);
  }, 120_000);

  function migrateOnStartupChecksum(fileName: string): string {
    return createHash('sha256').update(readFileSync(join(REAL_MIGRATIONS, fileName))).digest('hex');
  }

  it('holds every HTTP answer until a slow migration has finished (production `next start`, fixture migration)', async () => {
    const dataDir = tempDataDir();
    const cwd = fixtureApp({ '0001_slow.sql': SLOW });
    const port = await freePort();
    const app = startNextIn(cwd, { DATA_DIR: dataDir, PORT: String(port) });
    const deadline = Date.now() + 60_000;
    let acceptedAt: number | null = null;
    while (acceptedAt === null) {
      if (app.hasExited()) throw new Error(`process exited early:\n${app.output()}`);
      if (Date.now() > deadline) throw new Error(`port never opened:\n${app.output()}`);
      if (await tcpOpen(port, 100)) acceptedAt = Date.now();
      else await new Promise((resolve) => setTimeout(resolve, 5));
    }
    const answer = await httpGet(port, 30_000);
    const answeredAt = Date.now();
    expect(answer?.status, app.output()).toBe(200);
    // At the moment of the first answer the migration is complete, recorded and its data present.
    const applied = readDb(dataDir, (db) => ({
      row: db.prepare('SELECT id, name, applied_at FROM schema_migrations').get() as { id: number; name: string; applied_at: string },
      rows: db.prepare('SELECT count(*) AS n FROM slow').get(),
    }));
    expect(applied.row).toMatchObject({ id: 1, name: 'slow' });
    expect(applied.rows).toEqual({ n: SLOW_ROWS });
    const appliedAt = Date.parse(applied.row.applied_at);
    expect(answeredAt).toBeGreaterThanOrEqual(appliedAt);
    // The request left as soon as the port accepted connections; if that was before the migration finished, it was held.
    expect(answeredAt - acceptedAt, `accepted ${appliedAt - acceptedAt} ms before the migration was recorded`).toBeGreaterThanOrEqual(0);
    await stop(app);
  }, 120_000);

  it('a failing migration prevents startup: no normal answer is ever served, the process ends non-zero, the failure is rolled back and not recorded', async () => {
    const dataDir = tempDataDir();
    const cwd = fixtureApp({
      '0001_ok.sql': 'CREATE TABLE fine (x TEXT NOT NULL) STRICT;\n',
      '0002_boom.sql': "CREATE TABLE half (x TEXT);\nINSERT INTO half VALUES ('partial');\nINSERT INTO does_not_exist VALUES (1);\n",
    });
    const port = await freePort();
    const app = startNextIn(cwd, { DATA_DIR: dataDir, PORT: String(port) });
    const { statuses, code } = await observeFailedStart(app, port);
    expect(code, app.output()).toBe(1);
    expect(statuses.filter((status) => status < 500), 'no 2xx/3xx/4xx answer, in particular no /ready 200, before or after the failure').toEqual([]);
    expect(app.output()).toContain('0002_boom.sql failed and was rolled back');
    expect(tableNames(dataDir)).toEqual(['fine', 'schema_migrations']); // `half` rolled back; 0001 committed on its own
    expect(readDb(dataDir, (db) => db.prepare('SELECT id FROM schema_migrations').all())).toEqual([{ id: 1 }]);
  }, 120_000);

  it('a checksum mismatch prevents startup and leaves the database and its recorded checksum untouched', async () => {
    const dataDir = tempDataDir();
    const cwd = fixtureApp({ '0001_first.sql': 'CREATE TABLE first_table (x TEXT NOT NULL) STRICT;\n' });
    expect(await migrateOnStartup({ dataDir, migrationsDir: join(cwd, 'migrations') })).toEqual({ status: 'complete', applied: [1] });
    closeDatabase();
    const before = readDb(dataDir, (db) => db.prepare('SELECT * FROM schema_migrations').all());
    writeFileSync(join(cwd, 'migrations', '0001_first.sql'), 'CREATE TABLE first_table (x TEXT NOT NULL, extra TEXT) STRICT;\n');
    const port = await freePort();
    const app = startNextIn(cwd, { DATA_DIR: dataDir, PORT: String(port) });
    const { statuses, code } = await observeFailedStart(app, port);
    expect(code, app.output()).toBe(1);
    expect(statuses.filter((status) => status < 500)).toEqual([]);
    expect(app.output()).toContain('0001_first.sql was edited after it was applied');
    expect(readDb(dataDir, (db) => db.prepare('SELECT * FROM schema_migrations').all())).toEqual(before);
    expect(tableNames(dataDir)).toEqual(['first_table', 'schema_migrations']);
  }, 120_000);

  it('the standalone server (`node .next/standalone/server.js`, the image CMD) finds migrations beside it, migrates, and serves /ready 200', async () => {
    const standalone = join(root, '.next', 'standalone');
    const beside = join(standalone, 'migrations'); // the image layout: /app/server.js and /app/migrations
    cpSync(REAL_MIGRATIONS, beside, { recursive: true });
    try {
      const dataDir = tempDataDir();
      const port = await freePort();
      const child = spawn(process.execPath, [join(standalone, 'server.js')], {
        cwd: root, // server.js changes into its own directory, which is what the migration directory is resolved from
        env: childEnv({ NODE_ENV: 'production', DATA_DIR: dataDir, PORT: String(port), HOSTNAME: '127.0.0.1' }),
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      running.push(child);
      let out = '';
      child.stdout?.on('data', (chunk: Buffer) => (out += chunk.toString()));
      child.stderr?.on('data', (chunk: Buffer) => (out += chunk.toString()));
      const deadline = Date.now() + 60_000;
      for (;;) {
        if (Date.now() > deadline) throw new Error(`no HTTP 200 in time:\n${out}`);
        if ((await httpGet(port, 1000))?.status === 200) break;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      expect(tableNames(dataDir)).toEqual(['ad_clicks', 'ad_impressions', 'ad_slots', 'ad_tracking_uses', 'admin_audit', 'admin_sessions', 'advertisers', 'campaign_slots', 'campaigns', 'creatives', 'daily_counters', 'import_parts', 'import_transfers', 'manual_rates', 'product_acquisition_versions', 'product_additional_costs', 'products', 'provider_health', 'provider_instruments', 'provider_rejections', 'provider_sync_state', 'rate_snapshots', 'schema_migrations', 'sessions', 'users']);
      const ready = await request(port, '/ready');
      expect(ready.status).toBe(200);
      expect(JSON.parse(ready.text).checks).toEqual({ config: true, dataDir: true, database: true, migrations: true });
      killGroup(child);
    } finally {
      rmSync(beside, { recursive: true, force: true });
    }
  }, 120_000);
});
