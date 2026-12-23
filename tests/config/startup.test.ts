/** Author: Roberto Martin — www.getconnection.us */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadConfigOrExit, type StartupIo } from '../../src/server/config';

const CANARY = 'canary-9f3a7c1e-not-a-secret';

class ExitSignal extends Error {
  constructor(readonly code: number) {
    super(`exit:${code}`);
  }
}

function fakeIo(): { io: StartupIo; lines: string[]; exits: number[] } {
  const lines: string[] = [];
  const exits: number[] = [];
  return {
    lines,
    exits,
    io: {
      writeError: (line) => {
        lines.push(line);
      },
      exit: (code): never => {
        exits.push(code);
        throw new ExitSignal(code);
      },
    },
  };
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('startup hook (ARC-CFG-1)', () => {
  it('returns the validated config and neither logs nor exits when valid', () => {
    const { io, lines, exits } = fakeIo();
    const config = loadConfigOrExit({ PORT: '8081', LOG_LEVEL: 'warn' }, io);
    expect(config).toMatchObject({ port: 8081, logLevel: 'warn', adsEnabled: false, rateProvider: 'mock' });
    expect(lines).toEqual([]);
    expect(exits).toEqual([]);
  });

  it('exits non-zero with one redacted, structured line when invalid', () => {
    const { io, lines, exits } = fakeIo();
    expect(() => loadConfigOrExit({ PORT: CANARY, ADS_ENABLED: 'yes' }, io)).toThrow(ExitSignal);
    expect(exits).toEqual([1]);
    expect(lines).toHaveLength(1);
    const parsed = JSON.parse(lines[0] as string) as { level: string; msg: string; issues: Array<{ variable: string; rule: string }> };
    expect(parsed.level).toBe('error');
    expect(parsed.msg).toBe('invalid configuration');
    expect(parsed.issues).toEqual([
      { variable: 'PORT', rule: 'PORT_DIGITS' },
      { variable: 'ADS_ENABLED', rule: 'ADS_ENABLED_BOOLEAN' },
    ]);
    expect(lines[0]).not.toContain(CANARY);
  });

  it('exits on a cross-variable violation without echoing the value', () => {
    const { io, lines, exits } = fakeIo();
    expect(() => loadConfigOrExit({ NODE_ENV: 'production', COOKIE_SECRET: 'test-only-not-a-secret-cookie-0123456789abcdef', DATA_DIR: `rel/${CANARY}`, RATE_PROVIDER: 'manual' }, io)).toThrow(ExitSignal);
    expect(exits).toEqual([1]);
    expect(lines[0]).toContain('CFG-X7');
    expect(lines[0]).not.toContain(CANARY);
  });

  it('fails closed for eltoque without its token (CFG-X4) and names the variable and rule only', () => {
    const { io, lines, exits } = fakeIo();
    expect(() => loadConfigOrExit({ RATE_PROVIDER: 'eltoque' }, io)).toThrow(ExitSignal);
    expect(exits).toEqual([1]);
    expect(lines[0]).toContain('ELTOQUE_API_TOKEN');
    expect(lines[0]).toContain('CFG-X4');
    expect(lines[0]).not.toContain('Phase 09');
  });

  it('reads the process environment only through its default argument (isolated with stubEnv)', () => {
    vi.stubEnv('PORT', 'not-a-port');
    const { io, exits } = fakeIo();
    expect(() => loadConfigOrExit(undefined, io)).toThrow(ExitSignal);
    expect(exits).toEqual([1]);
    vi.unstubAllEnvs();
    vi.stubEnv('PORT', '7777');
    expect(loadConfigOrExit(undefined, fakeIo().io).port).toBe(7777);
  });
});
