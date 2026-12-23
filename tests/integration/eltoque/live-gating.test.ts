/** Author: Roberto Martin — www.getconnection.us */
import { spawn } from 'node:child_process';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { createServer, type Socket } from 'node:net';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';
import { liveGate } from './live-gate';

/**
 * Live-smoke gating (ARC-SEC-1/3): the live smoke is opt-in, never part of `npm test`, and its gate
 * fails safe. The gate function is tested directly and the real `npm run test:live:eltoque` command (the configuration it
 * names) is run as a child process with a CONTROLLED environment: no inherited token, base URL pointed only at a loopback
 * port. This suite never contacts elTOQUE and never uses a real credential; the live success path is NOT exercised here.
 */

const root = join(__dirname, '../../..');
const FAKE_TOKEN = 'test-only-not-a-secret-eltoque-live-gate-5b2e';

describe('liveGate (pure)', () => {
  it.each([
    ['nothing set', {}, 'skip'],
    ['flag 0', { ELTOQUE_LIVE_TEST: '0' }, 'skip'],
    ['flag true', { ELTOQUE_LIVE_TEST: 'true' }, 'skip'],
    ['flag with a space', { ELTOQUE_LIVE_TEST: ' 1' }, 'skip'],
    ['flag 11', { ELTOQUE_LIVE_TEST: '11' }, 'skip'],
    ['empty flag', { ELTOQUE_LIVE_TEST: '' }, 'skip'],
    ['token without the flag', { ELTOQUE_API_TOKEN: FAKE_TOKEN }, 'skip'],
    ['flag without a token', { ELTOQUE_LIVE_TEST: '1' }, 'missing-token'],
    ['flag with an empty token', { ELTOQUE_LIVE_TEST: '1', ELTOQUE_API_TOKEN: '' }, 'missing-token'],
    ['flag and a token', { ELTOQUE_LIVE_TEST: '1', ELTOQUE_API_TOKEN: FAKE_TOKEN }, 'run'],
  ] as const)('%s → %s', (_name, env, mode) => {
    expect(liveGate(env).mode).toBe(mode);
  });
});

/** Runs the exact command of `npm run test:live:eltoque` with a clean, explicit environment (asynchronously, so a loopback listener in this process keeps serving). */
function runLive(extraEnv: Record<string, string>): Promise<{ status: number | null; output: string }> {
  const script = (JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { scripts: Record<string, string> }).scripts['test:live:eltoque'] as string;
  expect(script).toBe('vitest run --config tests/integration/eltoque/vitest.live.config.mts');
  const env: Record<string, string> = { PATH: process.env['PATH'] ?? '', HOME: process.env['HOME'] ?? root, NO_COLOR: '1', FORCE_COLOR: '0', ...extraEnv };
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [join(root, 'node_modules/vitest/vitest.mjs'), ...script.split(' ').slice(1)], {
      cwd: root,
      env: env as NodeJS.ProcessEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    child.stdout.on('data', (chunk: Buffer) => (output += chunk.toString()));
    child.stderr.on('data', (chunk: Buffer) => (output += chunk.toString()));
    const timer = setTimeout(() => child.kill('SIGKILL'), 90_000);
    child.once('error', reject);
    child.once('close', (status) => {
      clearTimeout(timer);
      resolve({ status, output });
    });
  });
}

describe('`npm run test:live:eltoque` (real command, controlled environment, no external call)', () => {
  it.each([
    ['no variables (the default)', {}],
    ['ELTOQUE_LIVE_TEST=0', { ELTOQUE_LIVE_TEST: '0' }],
    ['ELTOQUE_LIVE_TEST=true', { ELTOQUE_LIVE_TEST: 'true' }],
    ['a token but no opt-in', { ELTOQUE_API_TOKEN: FAKE_TOKEN }],
  ])('%s → skipped, exit 0, nothing run and nothing printed from a live call', async (_name, env) => {
    const { status, output } = await runLive(env);
    expect(status).toBe(0);
    expect(output).toMatch(/skipped/);
    expect(output).not.toContain('LIVE_SMOKE');
    expect(output).not.toContain(FAKE_TOKEN);
  });

  it.each([
    ['ELTOQUE_LIVE_TEST=1 and no token', { ELTOQUE_LIVE_TEST: '1' }],
    ['ELTOQUE_LIVE_TEST=1 and an empty token', { ELTOQUE_LIVE_TEST: '1', ELTOQUE_API_TOKEN: '' }],
  ])('%s → explicit refusal, non-zero exit, no request attempted', async (_name, env) => {
    const { status, output } = await runLive(env);
    expect(status).not.toBe(0);
    expect(output).toContain('ELTOQUE_API_TOKEN is required when ELTOQUE_LIVE_TEST=1 (no request was made)');
    expect(output).not.toContain('LIVE_SMOKE');
  });

  it('opt-in with a FAKE token and the base URL on a loopback port: exactly one connection attempt there, a failure by category only, never a live success', async () => {
    const sockets: Socket[] = [];
    const server = createServer((socket) => {
      sockets.push(socket);
      socket.destroy(); // not a TLS server: the provider sees a failed exchange
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('no port');
    try {
      const { status, output } = await runLive({ ELTOQUE_LIVE_TEST: '1', ELTOQUE_API_TOKEN: FAKE_TOKEN, ELTOQUE_BASE_URL: `https://127.0.0.1:${address.port}` });
      expect(status).not.toBe(0);
      expect(output).toContain('live smoke failed: ProviderUnavailable');
      expect(output).not.toContain('LIVE_SMOKE');
      expect(output).not.toContain(FAKE_TOKEN);
      expect(sockets.length).toBe(1); // one attempt, no retry, nothing else contacted
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe('The live smoke is not reachable from `npm test` (static proof)', () => {
  const files = (dir: string): string[] =>
    readdirSync(dir).flatMap((name) => {
      const path = join(dir, name);
      if (name === 'node_modules' || name === '.next' || name === '.git') return [];
      return statSync(path).isDirectory() ? files(path) : [path];
    });

  it('the general scripts do not run it and the default Vitest configuration cannot load a *.live.ts file', () => {
    const scripts = (JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { scripts: Record<string, string> }).scripts;
    expect(scripts['test']).toBe('vitest run');
    for (const [name, command] of Object.entries(scripts)) {
      if (name !== 'test:live:eltoque') expect(command, name).not.toMatch(/live/i);
    }
    const config = readFileSync(join(root, 'vitest.config.mts'), 'utf8');
    expect(config).toContain("include: ['tests/**/*.test.ts']");
    expect(config).not.toMatch(/live/i);
  });

  it('no *.test.ts imports the live file, and the live file is imported by nothing but the live configuration', () => {
    const importers = files(join(root, 'tests'))
      .filter((file) => /\.(ts|mts)$/.test(file))
      .filter((file) => /(?:from|import)\s*\(?\s*['"][^'"]*live-smoke/.test(readFileSync(file, 'utf8')))
      .map((file) => relative(root, file));
    expect(importers).toEqual([]);
    const liveFiles = files(join(root, 'tests')).filter((file) => file.endsWith('.live.ts')).map((file) => relative(root, file));
    expect(liveFiles).toEqual(['tests/integration/eltoque/live/live-smoke.live.ts']);
  });

  it('the live file does not persist anything: no file-system write API and no fixture output', () => {
    const text = readFileSync(join(root, 'tests/integration/eltoque/live/live-smoke.live.ts'), 'utf8');
    expect(text).not.toMatch(/writeFile|appendFile|createWriteStream|mkdir|fs\./);
    expect(text).not.toMatch(/console\.(log|info|error|warn)\([^)]*(apiToken|process\.env|set\b|JSON\.stringify)/);
  });
});
