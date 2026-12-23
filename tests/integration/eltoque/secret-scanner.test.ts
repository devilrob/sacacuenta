/** Author: Roberto Martin — www.getconnection.us */
import { randomUUID } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

/**
 * Secret-leak scanner (E-SEC-4/7, ARC-SEC-1/3/4): `scripts/scan-secrets.sh` exits 0 on a clean tree and
 * non-zero when a planted canary or a generic secret pattern exists, over the working tree, the built `.next` client bundles
 * and an optional image tarball, and it never prints a secret value. Every secret below is FAKE and built at run time (so this
 * file contains no literal that looks like a secret and the scanner stays clean over the repository itself); every tree is a
 * private temporary directory, deleted afterwards. No real credential, `.env` or `toke.sh` is read.
 */

const root = join(__dirname, '../../..');
const SCRIPT = join(root, 'scripts/scan-secrets.sh');
const CANARY = `test-only-not-a-secret-scan-canary-${randomUUID()}`;
const hasGit = spawnSync('git', ['--version']).status === 0;

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});
const tmp = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'sacacuenta-scan-'));
  dirs.push(dir);
  return dir;
};
function put(base: string, rel: string, content: string | Buffer): void {
  mkdirSync(dirname(join(base, rel)), { recursive: true });
  writeFileSync(join(base, rel), content);
}

/** Runs the scanner with an explicit environment (no inherited secrets); returns status and everything it printed. */
function scan(args: string[], env: Record<string, string> = {}) {
  // the canary travels in a caller-chosen variable named on the command line; the scanner defines no variable of its own
  const withCanary = 'SCAN_TEST_CANARY' in env ? [...args, '--canary-env', 'SCAN_TEST_CANARY'] : args;
  const clean: Record<string, string> = { PATH: process.env['PATH'] ?? '', HOME: process.env['HOME'] ?? '/', ...env };
  const result = spawnSync('bash', [SCRIPT, ...withCanary], { env: clean as NodeJS.ProcessEnv, encoding: 'utf8' });
  return { status: result.status, out: `${result.stdout}${result.stderr}` };
}

/** Fake secrets of each category, assembled at run time. */
const FAKE = {
  'private-key': `-----BEGIN ${'RSA PRIVATE'} KEY-----`,
  jwt: `ey${'JhbGciOiJIUzI1NiIs'}.ey${'JzdWIiOiIxMjM0NTY3'}.${'abcdefghijklmnop'}`,
  'bearer-value': `Authorization: Bearer ${'qwertyuiopasdfghjklzxcvb'}`,
  'quoted-secret': `const apiKey = "${'Qx8vN2mZpL4rT7yB1cD9eF3g'}";`,
  'env-assign': `ELTOQUE_API_TOKEN=${'Zx9Kq2Lm8Vb4Nc7'}`,
  'aws-key': `${'AKIA'}${'ABCDEFGHIJKLMNOP'}`,
  'github-token': `${'ghp'}_${'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8'}`,
  'slack-token': `${'xoxb'}-${'1234567890-abcdefghij'}`,
} as const;

describe('Scanner: clean tree, planted canary, cleanup (the negative control bites)', () => {
  it('clean → 0; canary planted → non-zero with path:line only; canary removed → 0', () => {
    const tree = tmp();
    put(tree, 'src/a.ts', 'export const a = 1;\n');
    put(tree, 'docs/readme.md', 'harmless text\n');
    const env = { SCAN_TEST_CANARY: CANARY };
    const clean = scan(['--root', tree], env);
    expect(clean.status).toBe(0);
    expect(clean.out).toContain('findings=0');
    put(tree, 'src/leak.ts', `const x = "before ${CANARY} after";\n`);
    const dirty = scan(['--root', tree], env);
    expect(dirty.status).toBe(1);
    expect(dirty.out).toContain('FINDING canary src/leak.ts:1');
    expect(dirty.out).not.toContain(CANARY);
    expect(dirty.out).not.toContain('before');
    rmSync(join(tree, 'src/leak.ts'));
    const after = scan(['--root', tree], env);
    expect(after.status).toBe(0);
    expect(after.out).not.toContain('FINDING');
  });

  it('the runtime token variable is a canary too (its value is searched, never echoed); a binary file is searched as well', () => {
    const tree = tmp();
    const token = `test-only-not-a-secret-token-value-${randomUUID()}`;
    put(tree, 'blob.bin', Buffer.concat([Buffer.from([0, 1, 2, 255, 254]), Buffer.from(token), Buffer.from([0, 3])]));
    const result = scan(['--root', tree], { ELTOQUE_API_TOKEN: token });
    expect(result.status).toBe(1);
    expect(result.out).toContain('FINDING canary blob.bin:');
    expect(result.out).not.toContain(token);
  });

  it('no canary configured: only the generic patterns run (canaries=0) and a clean tree passes', () => {
    const tree = tmp();
    put(tree, 'a.txt', 'nothing\n');
    const result = scan(['--root', tree]);
    expect(result.status).toBe(0);
    expect(result.out).toContain('canaries=0');
  });

  it('--canary-file reads the first line of a file; an unreadable canary file and an invalid variable name are usage errors (exit 2)', () => {
    const tree = tmp();
    put(tree, 'src/leak.ts', `x = "${CANARY}";\n`);
    const holder = tmp();
    put(holder, 'canary.txt', `${CANARY}\nsecond line is ignored\n`);
    const found = scan(['--root', tree, '--canary-file', join(holder, 'canary.txt')]);
    expect(found.status).toBe(1);
    expect(found.out).toContain('FINDING canary src/leak.ts:1');
    expect(found.out).not.toContain(CANARY);
    expect(scan(['--root', tree, '--canary-file', join(holder, 'absent.txt')]).status).toBe(2);
    expect(scan(['--root', tree, '--canary-env', 'not a name']).status).toBe(2);
    expect(scan(['--root', tree, '--canary-env']).status).toBe(2);
  });

  it('a canary shorter than 8 characters is ignored (a short string would match everywhere)', () => {
    const tree = tmp();
    put(tree, 'a.txt', 'abc\n');
    expect(scan(['--root', tree], { SCAN_TEST_CANARY: 'abc' }).out).toContain('canaries=0');
  });
});

describe('Scanner: generic secret patterns (each category; values never printed)', () => {
  it.each(Object.entries(FAKE))('%s is found, as path:line only', (id, secret) => {
    const tree = tmp();
    put(tree, 'config/x.txt', `line one\n${secret}\n`);
    const result = scan(['--root', tree]);
    expect(result.status).toBe(1);
    expect(result.out).toContain(`FINDING pattern:${id} config/x.txt:2`);
    expect(result.out).not.toContain(secret);
    expect(result.out).not.toMatch(/Qx8vN2mZpL4rT7yB1cD9eF3g|Zx9Kq2Lm8Vb4Nc7|qwertyuiopasdfghjklzxcvb|ABCDEFGHIJKLMNOP|a1B2c3D4e5F6/);
  });

  it('visibly fake markers, templated headers and short values are not findings', () => {
    const tree = tmp();
    put(tree, 'ok.ts', [
      'const token = "test-only-not-a-secret-abcdefghijklmnopqrstuv";',
      'const SECRET = "test-secret-metrics-0123456789abcd";',
      'const PASSWORD = "REPLACE_WITH_RUNTIME_PASSWORD_VALUE";',
      'Authorization: Bearer test-only-not-a-secret-abcdefghijklmnop',
      'ELTOQUE_API_TOKEN=test-only-not-a-secret-0123',
      'const headers = { Authorization: `Bearer ${token}` };',
      'ELTOQUE_API_TOKEN=REPLACE_WITH_RUNTIME_SECRET',
      'ELTOQUE_API_TOKEN=',
      'const t = "short";',
      '',
    ].join('\n'));
    const result = scan(['--root', tree]);
    expect(result.out).toContain('findings=0');
    expect(result.status).toBe(0);
  });
});

/**
 * a marker word anywhere on a line used to silence every generic match on that line. The fake-value rule is now
 * per MATCH and per VALUE: only a value that is itself synthetic is excused, never its neighbours.
 */
const MARKERS = ['canary', 'test-secret', 'REPLACE_', 'test-only-not-a-secret'] as const;
const GENERIC_BYPASS = {
  'bearer-value': FAKE['bearer-value'],
  jwt: FAKE.jwt,
  'aws-key': FAKE['aws-key'],
  'github-token': FAKE['github-token'],
  'quoted-secret': FAKE['quoted-secret'],
  'env-assign': FAKE['env-assign'],
  'slack-token': FAKE['slack-token'],
} as const;
const FAKE_VALUE = 'test-only-not-a-secret-abcdefghijklmnopqrstuv';

describe('a marker word on the line never hides a secret-shaped value', () => {
  const cases = MARKERS.flatMap((marker) => Object.entries(GENERIC_BYPASS).map(([id, secret]) => [marker, id, secret] as const));

  it.each(cases)('marker %s + %s on one line → finding, exit 1, nothing echoed', (marker, id, secret) => {
    const tree = tmp();
    const line = `${secret} // ${marker} ${marker}-${marker}`;
    put(tree, 'src/x.ts', `clean line\n${line}\n`);
    const withMarker = scan(['--root', tree]);
    expect(withMarker.status).toBe(1);
    expect(withMarker.out).toContain(`FINDING pattern:${id} src/x.ts:2`);
    expect(withMarker.out).not.toContain(secret);
    expect(withMarker.out).not.toContain('// ');
    expect(withMarker.out).not.toContain(marker);
    // the same secret without the marker is the baseline the marker used to turn from exit 1 into exit 0
    const bare = tmp();
    put(bare, 'src/x.ts', `${secret}\n`);
    expect(scan(['--root', bare]).status).toBe(1);
  });

  it('a synthetic value does not whitewash a second, real-looking value on the same line (two values, one line)', () => {
    const tree = tmp();
    put(tree, 'two.ts', [
      `const token = "${FAKE_VALUE}"; const apiKey = "${'Qx8vN2mZpL4rT7yB1cD9eF3g'}"; // canary`,
      `Authorization: Bearer ${FAKE_VALUE} then Bearer ${'qwertyuiopasdfghjklzxcvb'}`,
      `ELTOQUE_API_TOKEN=${FAKE_VALUE} ${FAKE['aws-key']}`,
      `const token = "${FAKE_VALUE}"; // canary test-secret REPLACE_`,
      '',
    ].join('\n'));
    const result = scan(['--root', tree]);
    expect(result.status).toBe(1);
    expect(result.out).toContain('FINDING pattern:quoted-secret two.ts:1');
    expect(result.out).toContain('FINDING pattern:bearer-value two.ts:2');
    expect(result.out).toContain('FINDING pattern:aws-key two.ts:3');
    expect(result.out).not.toMatch(/two\.ts:4/);
    expect(result.out).not.toMatch(/Qx8vN2mZpL4rT7yB1cD9eF3g|qwertyuiopasdfghjklzxcvb|ABCDEFGHIJKLMNOP|test-only-not-a-secret-abc/);
  });

  it('a value that only CONTAINS a marker (not as its whole synthetic form) is a finding', () => {
    const tree = tmp();
    put(tree, 'v.ts', [`const SECRET = "sk-${'canary'}-other-secret-0123456789";`, `const token = "${'Qx8vN2mZpL4rT7yB1cD9eF3g'}-test-secret";`, ''].join('\n'));
    const result = scan(['--root', tree]);
    expect(result.status).toBe(1);
    expect(result.out).toContain('FINDING pattern:quoted-secret v.ts:1');
    expect(result.out).toContain('FINDING pattern:quoted-secret v.ts:2');
  });

  it('the five legacy fixture literals are excused only as a whole value: a longer or different value, or a second value, is a finding', () => {
    const legacy = `sk-${'canary'}-metrics-secret-0123456789`;
    const tree = tmp();
    put(tree, 'ok.ts', `const SECRET = "${legacy}";\n`);
    expect(scan(['--root', tree]).status).toBe(0);
    put(tree, 'longer.ts', `const SECRET = "${legacy}x";\n`);
    put(tree, 'two.ts', `const SECRET = "${legacy}"; const apiKey = "${'Qx8vN2mZpL4rT7yB1cD9eF3g'}";\n`);
    const result = scan(['--root', tree]);
    expect(result.status).toBe(1);
    expect(result.out).toContain('FINDING pattern:quoted-secret longer.ts:1');
    expect(result.out).toContain('FINDING pattern:quoted-secret two.ts:1');
    expect(result.out).not.toContain('FINDING pattern:quoted-secret ok.ts');
  });

  it('the exact canary is never excused by a marker, and nothing is echoed', () => {
    const tree = tmp();
    put(tree, 'src/leak.ts', `// canary test-secret REPLACE_ ${CANARY}\n`);
    const result = scan(['--root', tree], { SCAN_TEST_CANARY: CANARY });
    expect(result.status).toBe(1);
    expect(result.out).toContain('FINDING canary src/leak.ts:1');
    expect(result.out).not.toContain(CANARY);
  });

  it.skipIf(!hasGit)('git mode: a marked secret-shaped value in a tracked file is a finding (scratch repository, no .env)', () => {
    const tree = tmp();
    spawnSync('git', ['init', '-q'], { cwd: tree });
    put(tree, 'tracked.ts', `${FAKE['github-token']} // canary\n`);
    spawnSync('git', ['add', 'tracked.ts'], { cwd: tree });
    const result = scan(['--root', tree]);
    expect(result.out).toContain('mode=git');
    expect(result.status).toBe(1);
    expect(result.out).toContain('FINDING pattern:github-token tracked.ts:1');
    expect(result.out).not.toContain(FAKE['github-token']);
  });

  it('exit codes are preserved: clean 0, finding 1, usage error 2', () => {
    const tree = tmp();
    put(tree, 'a.ts', `const a = "${FAKE_VALUE}"; // canary\n`);
    expect(scan(['--root', tree]).status).toBe(0);
    put(tree, 'b.ts', `${FAKE.jwt} // canary\n`);
    expect(scan(['--root', tree]).status).toBe(1);
    expect(scan(['--root', join(tmpdir(), `absent-${randomUUID()}`)]).status).toBe(2);
  });
});

/**
 * `env-assign` used to list only the first assignment of a line, so a synthetic first assignment hid a real one
 * after it. Every sensitive `NAME=value` word of the leading run is now judged on its own. Names must carry TOKEN, SECRET,
 * PASSWORD or API_KEY (that is what the pattern means); values are synthetic and assembled at run time.
 */
describe('Every unquoted assignment on a line is judged on its own', () => {
  const REAL = `Qx8vN2mZpL4rT7y${'B1cD9eF3g'}`;
  const FAKE_A = 'test-only-not-a-secret-abc';
  const FAKE_B = 'test-secret-b12345';
  const run = (line: string) => {
    const tree = tmp();
    put(tree, 'env/app.env', `${line}\n`);
    return scan(['--root', tree]);
  };
  const hidden = (result: { out: string }) => expect(result.out).not.toMatch(new RegExp(`${REAL}|${FAKE_A}|${FAKE_B}|COOKIE_SECRET=|Qx8v`));

  it("exact case: a synthetic ELTOQUE_API_TOKEN first, a real-looking COOKIE_SECRET second → env-assign finding, exit 1, no value", () => {
    const result = run(`ELTOQUE_API_TOKEN=test-only-not-a-secret-abcdefghijklmnopqrstuv COOKIE_SECRET=${REAL}`);
    expect(result.status).toBe(1);
    expect(result.out).toContain('FINDING pattern:env-assign env/app.env:1');
    expect(result.out).toContain('findings=1');
    hidden(result);
    expect(result.out).not.toContain('ELTOQUE_API_TOKEN=');
  });

  it('A. synthetic first, real-looking second → finding', () => {
    const result = run(`SAFE_TOKEN=${FAKE_A} COOKIE_SECRET=${REAL}`);
    expect(result.status).toBe(1);
    expect(result.out).toContain('FINDING pattern:env-assign env/app.env:1');
    hidden(result);
  });

  it('B. real-looking first, synthetic second → finding', () => {
    const result = run(`COOKIE_SECRET=${REAL} SAFE_TOKEN=${FAKE_A}`);
    expect(result.status).toBe(1);
    expect(result.out).toContain('FINDING pattern:env-assign env/app.env:1');
    hidden(result);
  });

  it('C. three assignments: only the real-looking one decides; moved to any position it is still found', () => {
    expect(run(`A_TOKEN=${FAKE_A}-a B_SECRET=${REAL} C_PASSWORD=${FAKE_B}`).status).toBe(1);
    expect(run(`A_TOKEN=${FAKE_A}-a B_SECRET=${FAKE_B} C_PASSWORD=${REAL}`).status).toBe(1);
    expect(run(`A_TOKEN=${REAL} B_SECRET=${FAKE_A}-b C_PASSWORD=${FAKE_B}`).status).toBe(1);
    const clean = run(`A_TOKEN=${FAKE_A}-a B_SECRET=${FAKE_A}-b C_PASSWORD=${FAKE_B}`);
    expect(clean.status).toBe(0);
    expect(clean.out).toContain('findings=0');
  });

  it('D. two synthetic assignments → clean (both meet the strict synthetic rule)', () => {
    const result = run(`A_TOKEN=${FAKE_A}-a B_SECRET=${FAKE_B}`);
    expect(result.status).toBe(0);
    expect(result.out).toContain('findings=0');
    expect(run(`A_TOKEN=REPLACE_ME_PLEASE_1 B_SECRET=${FAKE_A}`).status).toBe(0);
  });

  it.each([
    ['one space', ' '],
    ['several spaces', '     '],
    ['a tab', '\t'],
    ['a tab and spaces', ' \t  '],
  ])('separator: %s between the assignments (real one second and real one first)', (_name, sep) => {
    expect(run(`SAFE_TOKEN=${FAKE_A}${sep}COOKIE_SECRET=${REAL}`).status).toBe(1);
    expect(run(`COOKIE_SECRET=${REAL}${sep}SAFE_TOKEN=${FAKE_A}`).status).toBe(1);
    expect(run(`SAFE_TOKEN=${FAKE_A}${sep}OTHER_SECRET=${FAKE_B}`).status).toBe(0);
  });

  it('a leading export, leading blanks and a non-sensitive first word do not hide a later sensitive assignment', () => {
    expect(run(`export SAFE_TOKEN=${FAKE_A} COOKIE_SECRET=${REAL}`).status).toBe(1);
    expect(run(`   SAFE_TOKEN=${FAKE_A}\tCOOKIE_SECRET=${REAL}`).status).toBe(1);
    expect(run(`NODE_ENV=production COOKIE_SECRET=${REAL}`).status).toBe(1);
    expect(run(`NODE_ENV=production SAFE_TOKEN=${FAKE_A}`).status).toBe(0);
  });

  it('unchanged behaviour: a lone real assignment is a finding once; short, empty and templated values are not', () => {
    const lone = run(`COOKIE_SECRET=${REAL}`);
    expect(lone.status).toBe(1);
    expect(lone.out.match(/FINDING pattern:env-assign/g)).toHaveLength(1);
    expect(run('ELTOQUE_API_TOKEN=').status).toBe(0);
    expect(run('ELTOQUE_API_TOKEN= SAFE_TOKEN=short').status).toBe(0);
    expect(run('ELTOQUE_API_TOKEN=${TOKEN_VALUE} SAFE_TOKEN=$OTHER_TOKEN_VALUE').status).toBe(0);
    expect(run(`ELTOQUE_API_TOKEN= COOKIE_SECRET=${REAL}`).status).toBe(1);
  });

  it('other categories are not disturbed: quoted-secret stays quoted (no env-assign duplicate), the other kinds on the same line are still listed once each', () => {
    const quoted = run(`API_KEY="${'Qx8vN2mZpL4rT7yB1cD9eF3g'}"`);
    expect(quoted.status).toBe(1);
    expect(quoted.out).toContain('FINDING pattern:quoted-secret env/app.env:1');
    expect(quoted.out).not.toContain('pattern:env-assign');
    const mixed = run(`SAFE_TOKEN=${FAKE_A} COOKIE_SECRET=${REAL} ${FAKE['aws-key']} ${FAKE['github-token']} ${FAKE['slack-token']} ${FAKE.jwt} ${FAKE['bearer-value']}`);
    expect(mixed.status).toBe(1);
    for (const kind of ['env-assign', 'aws-key', 'github-token', 'slack-token', 'jwt', 'bearer-value']) {
      expect(mixed.out.match(new RegExp(`FINDING pattern:${kind} env/app\\.env:1`, 'g'))).toHaveLength(1);
    }
    expect(mixed.out).toContain('findings=6');
    hidden(mixed);
  });

  it('a marked multi-assignment line, the .next/static bundle and a tarball are covered too; the exact canary is unaffected', () => {
    const line = `SAFE_TOKEN=${FAKE_A} COOKIE_SECRET=${REAL} # canary test-secret REPLACE_`;
    const next = tmp();
    put(next, '.next/static/chunks/e.env', `${line}\n`);
    const bundle = scan(['--root', next]);
    expect(bundle.status).toBe(1);
    expect(bundle.out).toContain('FINDING client-bundle:pattern:env-assign .next/static/chunks/e.env:1');
    hidden(bundle);
    const stage = tmp();
    put(stage, 'etc/app.env', `${line}\n`);
    const archive = join(tmp(), 'multi.tar');
    spawnSync('tar', ['-cf', archive, 'etc'], { cwd: stage });
    const inTar = scan(['--root', tmp(), '--tarball', archive]);
    expect(inTar.status).toBe(1);
    expect(inTar.out).toContain('FINDING pattern:env-assign etc/app.env:1');
    hidden(inTar);
    const canaryTree = tmp();
    put(canaryTree, 'a.env', `SAFE_TOKEN=${FAKE_A} CANARY_VALUE=${CANARY}\n`);
    const canary = scan(['--root', canaryTree], { SCAN_TEST_CANARY: CANARY });
    expect(canary.status).toBe(1);
    expect(canary.out).toContain('FINDING canary a.env:1');
    expect(canary.out).not.toContain(CANARY);
  });
});

describe('Scanner: what the working tree means', () => {
  it('without git: every file except .git, node_modules, .next, coverage, test-results, playwright-report and data; --exclude adds paths', () => {
    const tree = tmp();
    const secret = FAKE['aws-key'];
    for (const rel of ['node_modules/p/x.js', '.git/hooks/x', 'coverage/x.txt', 'test-results/x.txt', 'playwright-report/x.html', 'data/x.txt']) put(tree, rel, `${secret}\n`);
    expect(scan(['--root', tree]).status).toBe(0);
    put(tree, 'private/notes.txt', `${secret}\n`);
    expect(scan(['--root', tree]).out).toContain('FINDING pattern:aws-key private/notes.txt:1');
    expect(scan(['--root', tree, '--exclude', 'private']).status).toBe(0);
    expect(scan(['--root', tree, '--exclude', './private/notes.txt']).status).toBe(0);
  });

  it.skipIf(!hasGit)('in a git work tree: tracked and untracked-not-ignored files are scanned; .gitignore\'d files (a local .env) are not read', () => {
    const tree = tmp();
    const secret = FAKE['github-token'];
    spawnSync('git', ['init', '-q'], { cwd: tree });
    put(tree, '.gitignore', '.env\n');
    put(tree, '.env', `${secret}\n`);
    put(tree, 'tracked.txt', 'clean\n');
    spawnSync('git', ['add', '.gitignore', 'tracked.txt'], { cwd: tree });
    const ignored = scan(['--root', tree]);
    expect(ignored.status).toBe(0);
    expect(ignored.out).toContain('mode=git');
    put(tree, 'untracked.txt', `${secret}\n`);
    expect(scan(['--root', tree]).out).toContain('FINDING pattern:github-token untracked.txt:1');
  });

  it('usage errors: unknown option, missing value, missing directory → exit 2, nothing scanned; --help → 0', () => {
    expect(scan(['--nope']).status).toBe(2);
    expect(scan(['--root']).status).toBe(2);
    expect(scan(['--root', join(tmpdir(), `absent-${randomUUID()}`)]).status).toBe(2);
    expect(scan(['--require-next', '--no-next']).status).toBe(2);
    const help = scan(['--help']);
    expect(help.status).toBe(0);
    expect(help.out).toContain('NEVER prints a secret value');
  });
});

describe('Scanner: built .next (ARC-SEC-3: the browser never sees the secret or its variable name)', () => {
  const NAME = 'ELTOQUE_API_TOKEN';

  it('the token variable NAME in a client bundle (.next/static) is a finding; in a server bundle it is not', () => {
    const tree = tmp();
    put(tree, '.next/server/app/page.js', `const t = process.env.${NAME};\n`);
    const server = scan(['--root', tree]);
    expect(server.status).toBe(0);
    expect(server.out).toContain('next=scanned');
    put(tree, '.next/static/chunks/app.js', `x=process.env.${NAME};\n`);
    const client = scan(['--root', tree]);
    expect(client.status).toBe(1);
    expect(client.out).toContain('FINDING client-bundle:env-name .next/static/chunks/app.js:1');
  });

  it('a generic secret in a client bundle and the canary anywhere in .next (but .next/cache) are findings', () => {
    const tree = tmp();
    put(tree, '.next/static/chunks/a.js', `var k="${FAKE['aws-key']}";\n`);
    expect(scan(['--root', tree]).out).toContain('FINDING client-bundle:pattern:aws-key .next/static/chunks/a.js:1');
    const other = tmp();
    put(other, '.next/server/chunks/b.js', `var c="${CANARY}";\n`);
    put(other, '.next/cache/webpack/c.js', `var c="${CANARY}";\n`);
    const result = scan(['--root', other], { SCAN_TEST_CANARY: CANARY });
    expect(result.status).toBe(1);
    expect(result.out).toContain('FINDING canary .next/server/chunks/b.js:1');
    expect(result.out).not.toContain('.next/cache');
    expect(result.out).not.toContain(CANARY);
  });

  it('a marked secret-shaped value in a client bundle is a finding; a clean .next/static passes; the canary in static is a finding', () => {
    const tree = tmp();
    put(tree, '.next/static/chunks/ok.js', `var a="${'test-only-not-a-secret-abcdefghijklmnopqrstuv'}";\n`);
    expect(scan(['--root', tree]).status).toBe(0);
    for (const marker of MARKERS) {
      const other = tmp();
      put(other, '.next/static/chunks/m.js', `var k="${FAKE['aws-key']}"; /* ${marker} */\n`);
      const result = scan(['--root', other]);
      expect(result.status).toBe(1);
      expect(result.out).toContain('FINDING client-bundle:pattern:aws-key .next/static/chunks/m.js:1');
      expect(result.out).not.toContain(FAKE['aws-key']);
    }
    put(tree, '.next/static/chunks/leak.js', `var c="${CANARY}";\n`);
    const leaked = scan(['--root', tree], { SCAN_TEST_CANARY: CANARY });
    expect(leaked.status).toBe(1);
    expect(leaked.out).toContain('FINDING canary .next/static/chunks/leak.js:1');
    expect(leaked.out).not.toContain(CANARY);
  });

  it('no .next: skipped by default, an error with --require-next, ignored with --no-next', () => {
    const tree = tmp();
    put(tree, 'a.txt', 'x\n');
    expect(scan(['--root', tree]).out).toContain('next=absent');
    expect(scan(['--root', tree, '--require-next']).status).toBe(2);
    expect(scan(['--root', tree, '--no-next']).out).toContain('--no-next');
  });
});

describe('Scanner: optional image tarball', () => {
  const tar = (cwd: string, name: string, ...members: string[]) => spawnSync('tar', ['-cf', name, ...members], { cwd });

  it('a clean tarball passes; a tarball holding the canary fails with a path inside it and no value', () => {
    const tree = tmp();
    put(tree, 'a.txt', 'clean\n');
    const stage = tmp();
    put(stage, 'etc/app.conf', 'nothing\n');
    tar(stage, join(tree, '..', 'clean.tar'), 'etc');
    const cleanTar = join(tree, '..', 'clean.tar');
    const env = { SCAN_TEST_CANARY: CANARY };
    expect(scan(['--root', tree, '--tarball', cleanTar], env).status).toBe(0);
    put(stage, 'etc/app.conf', `token=${CANARY}\n`);
    const dirtyTar = join(tree, '..', 'dirty.tar');
    tar(stage, dirtyTar, 'etc');
    const result = scan(['--root', tree, '--tarball', dirtyTar], env);
    expect(result.status).toBe(1);
    expect(result.out).toMatch(/FINDING canary etc\/app\.conf:1/);
    expect(result.out).not.toContain(CANARY);
    expect(result.out).toContain('tarball=scanned 1');
    rmSync(cleanTar, { force: true });
    rmSync(dirtyTar, { force: true });
  });

  it('a marked secret-shaped value inside a tarball is a finding with no value printed', () => {
    const tree = tmp();
    put(tree, 'a.txt', 'clean\n');
    const stage = tmp();
    put(stage, 'etc/app.conf', `${FAKE['bearer-value']} # canary test-secret\n`);
    const marked = join(tree, '..', 'marked.tar');
    tar(stage, marked, 'etc');
    const result = scan(['--root', tree, '--tarball', marked]);
    expect(result.status).toBe(1);
    expect(result.out).toContain('FINDING pattern:bearer-value etc/app.conf:1');
    expect(result.out).not.toContain('qwertyuiopasdfghjklzxcvb');
    rmSync(marked, { force: true });
  });

  it('docker-save style: a canary inside a nested layer.tar is found', () => {
    const tree = tmp();
    put(tree, 'a.txt', 'clean\n');
    const layer = tmp();
    put(layer, 'app/secret.env', `${CANARY}\n`);
    const image = tmp();
    mkdirSync(join(image, 'abc'), { recursive: true });
    tar(layer, join(image, 'abc/layer.tar'), 'app');
    const outer = join(tree, '..', 'image.tar');
    tar(image, outer, 'abc');
    const result = scan(['--root', tree, '--tarball', outer], { SCAN_TEST_CANARY: CANARY });
    expect(result.status).toBe(1);
    expect(result.out).toMatch(/FINDING canary abc\/layer\.tar\.d\/app\/secret\.env:1/);
    expect(result.out).not.toContain(CANARY);
    rmSync(outer, { force: true });
  });

  it('invalid input is refused with exit 2: missing file, not a tar archive, a member that escapes the extraction directory', () => {
    const tree = tmp();
    put(tree, 'a.txt', 'x\n');
    expect(scan(['--root', tree, '--tarball', join(tmpdir(), `missing-${randomUUID()}.tar`)]).status).toBe(2);
    const notTar = join(tree, 'not-a-tar.tar');
    writeFileSync(notTar, 'this is not an archive');
    expect(scan(['--root', tree, '--tarball', notTar]).status).toBe(2);
    const stage = tmp();
    put(stage, 'x.txt', 'hello\n');
    const evil = join(tmp(), 'evil.tar');
    spawnSync('tar', ['-cf', evil, '--transform=s,^,../,', 'x.txt'], { cwd: stage });
    const result = scan(['--root', tree, '--tarball', evil]);
    expect(result.status).toBe(2);
    expect(existsSync(join(stage, '..', 'x.txt'))).toBe(false); // nothing was written outside the private extraction directory
  });
});

describe('The repository itself is clean under the scanner (a copy of its authored trees; no .env, no untracked local file)', () => {
  it('src, tests, docs, scripts, fixtures, migrations and the root manifests scan clean with the generic patterns', () => {
    const copy = tmp();
    for (const dir of ['src', 'tests', 'docs', 'scripts', 'fixtures', 'migrations']) if (existsSync(join(root, dir))) cpSync(join(root, dir), join(copy, dir), { recursive: true });
    for (const file of ['package.json', 'tsconfig.json', 'next.config.ts', 'vitest.config.mts', 'playwright.config.ts', '.env.example', 'Dockerfile', 'compose.yaml']) {
      if (existsSync(join(root, file))) cpSync(join(root, file), join(copy, file));
    }
    const result = scan(['--root', copy, '--no-next', '--exclude', 'docs/ai/reports'], { SCAN_TEST_CANARY: CANARY });
    // Review reports are records that quote the reproductions on purpose, so only they are left out.
    expect(result.out).not.toContain('FINDING');
    expect(result.status).toBe(0);
  });
});
