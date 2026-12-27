/** Author: Roberto Martin — www.getconnection.us */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parseEltoqueConfig, readEltoqueCredential } from '../../../src/server/config/eltoque';
import { redactConfiguredSecrets } from '../../../src/server/config/secret-redaction';

const KEY_A = 'test-only-not-a-secret-file-key-a-51c2';
const KEY_B = 'test-only-not-a-secret-file-key-b-88d0';
const SECRET_PATH = ['', 'run', 'secrets', 'not-there-yet'].join('/');
let dir: string;
let file: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'sacacuenta-key-'));
  file = join(dir, 'eltoque.key');
});
afterEach(() => {
  delete (globalThis as unknown as Record<symbol, unknown>)[Symbol.for('sacacuenta.eltoqueFileToken')];
  rmSync(dir, { recursive: true, force: true });
});
const read = () => readEltoqueCredential({ apiToken: undefined, apiTokenFile: file });
const rules = (env: Record<string, string>) => {
  const { issues, crossIssue } = parseEltoqueConfig(env);
  return [...issues, ...(crossIssue === null ? [] : [crossIssue])].map((issue) => issue.rule);
};

describe('the key in a protected file', () => {
  it('is read each time: it can appear, change and disappear without a restart', () => {
    expect(read()).toEqual({ status: 'MISSING', source: 'file' });
    writeFileSync(file, `${KEY_A}\n`);
    expect(read()).toEqual({ status: 'CONFIGURED', token: KEY_A, source: 'file' });
    writeFileSync(file, KEY_B);
    expect(read()).toMatchObject({ token: KEY_B });
    writeFileSync(file, '\n');
    expect(read()).toEqual({ status: 'MISSING', source: 'file' });
  });

  it.each([['spaces', 'two words'], ['two lines', 'a\nb'], ['the example placeholder', 'REPLACE_ME'], ['too long', 'x'.repeat(5000)]])('refuses %s without repeating it', (_name, content) => {
    writeFileSync(file, content);
    expect(read()).toEqual({ status: 'INVALID', source: 'file' });
  });

  it('refuses a directory, a device and a pipe, without blocking', () => {
    expect(readEltoqueCredential({ apiToken: undefined, apiTokenFile: dir })).toEqual({ status: 'INVALID', source: 'file' });
    symlinkSync('/dev/zero', file);
    expect(read()).toEqual({ status: 'INVALID', source: 'file' });
    rmSync(file);
    expect(spawnSync('mkfifo', [file]).status).toBe(0);
    expect(read()).toEqual({ status: 'INVALID', source: 'file' });
  });

  it('is removed from the logs like the one in the variable', () => {
    writeFileSync(file, KEY_A);
    expect(redactConfiguredSecrets(`x ${KEY_A} y`, {})).toContain(KEY_A);
    read();
    expect(redactConfiguredSecrets(`x ${KEY_A} y`, {})).toBe('x [REDACTED] y');
  });

  it('the variable still works', () => {
    expect(readEltoqueCredential({ apiToken: KEY_A, apiTokenFile: undefined })).toEqual({ status: 'CONFIGURED', token: KEY_A, source: 'env' });
    expect(readEltoqueCredential({ apiToken: undefined, apiTokenFile: undefined })).toEqual({ status: 'MISSING', source: 'env' });
  });
});

describe('configuration rules', () => {
  it('one place for the key: the variable or the file', () => {
    expect(rules({ RATE_PROVIDER: 'eltoque' })).toEqual(['CFG-X4']);
    expect(rules({ RATE_PROVIDER: 'eltoque', ELTOQUE_API_TOKEN: KEY_A })).toEqual([]);
    expect(rules({ RATE_PROVIDER: 'eltoque', ELTOQUE_API_TOKEN_FILE: SECRET_PATH })).toEqual([]);
    expect(rules({ RATE_PROVIDER: 'eltoque', ELTOQUE_API_TOKEN: KEY_A, ELTOQUE_API_TOKEN_FILE: SECRET_PATH })).toEqual(['CFG-X8']);
    expect(rules({ ELTOQUE_API_TOKEN_FILE: SECRET_PATH.slice(1) })).toEqual(['ELTOQUE_API_TOKEN_FILE_ABSOLUTE']);
  });

  it('a simulation is declared, and never over the real service', () => {
    const base = { RATE_PROVIDER: 'eltoque', ELTOQUE_API_TOKEN: KEY_A };
    expect(parseEltoqueConfig(base).value.simulated).toBe(false);
    expect(parseEltoqueConfig({ ...base, ELTOQUE_SIMULATED: 'true', ELTOQUE_BASE_URL: 'https://127.0.0.1:41443' })).toMatchObject({ value: { simulated: true }, issues: [], crossIssue: null });
    expect(rules({ ...base, ELTOQUE_SIMULATED: 'true' })).toEqual(['CFG-X9']);
    expect(rules({ ...base, ELTOQUE_SIMULATED: 'true', ELTOQUE_BASE_URL: 'https://TASAS.eltoque.com/x' })).toEqual(['CFG-X9']);
    expect(rules({ ...base, ELTOQUE_SIMULATED: 'yes' })).toEqual(['ELTOQUE_SIMULATED_BOOLEAN']);
  });

  it('the interval has a default and a range', () => {
    expect(parseEltoqueConfig({}).value.syncIntervalSeconds).toBe(600);
    expect(parseEltoqueConfig({ ELTOQUE_SYNC_INTERVAL_SECONDS: '60' }).value.syncIntervalSeconds).toBe(60);
    for (const value of ['59', '21601', '-600', '10m', '600.5']) expect(rules({ ELTOQUE_SYNC_INTERVAL_SECONDS: value })).toEqual(['ELTOQUE_SYNC_INTERVAL_SECONDS_RANGE']);
  });
});
