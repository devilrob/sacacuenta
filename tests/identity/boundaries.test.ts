/** Author: Roberto Martin — www.getconnection.us */
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * Source-level boundaries of the identity service: ARC-LAYER-1 (the domain folder has no I/O, framework,
 * clock or randomness), ARC-LAYER-2 / ARC-DB-4 (SQL only in `src/server/db`, the repository stays inside the DB layer
 * and leaks no driver handle), ARC-ID-15 / E-SEC-3 (nothing logs a token) and the scope (no HTTP, no cookies).
 * These check the actual import graph and code, not runtime behaviour.
 */

const root = fileURLToPath(new URL('../..', import.meta.url));
const DOMAIN_DIR = join(root, 'src', 'domain');
const DOMAIN_IDENTITY = join(DOMAIN_DIR, 'identity');
const SERVER_IDENTITY = join(root, 'src', 'server', 'identity');
const DB_DIR = join(root, 'src', 'server', 'db');
const REPOSITORY = join(DB_DIR, 'identity-repository.ts');

function walk(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => (entry.isDirectory() ? walk(join(dir, entry.name)) : [join(dir, entry.name)]));
}

/** Code without comments, so the guards inspect what runs and not the prose that documents it. */
function code(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
}

/** Every module specifier a file pulls in: static imports, re-exports, side-effect imports, dynamic import() and require(). */
function specifiers(text: string): string[] {
  const source = code(text);
  const found: string[] = [];
  for (const pattern of [/\bfrom\s*['"]([^'"]+)['"]/g, /\bimport\s*['"]([^'"]+)['"]/g, /\bimport\s*\(\s*['"]([^'"]+)['"]/g, /\brequire\s*\(\s*['"]([^'"]+)['"]/g]) {
    for (const match of source.matchAll(pattern)) found.push(match[1]!);
  }
  return found;
}

/** ARC-LAYER-1 violations in one domain file (empty when compliant). */
function domainViolations(file: string, text: string): string[] {
  const problems: string[] = [];
  const source = code(text);
  for (const spec of specifiers(text)) {
    const inside = spec.startsWith('.') && (resolve(dirname(file), spec) + sep).startsWith(DOMAIN_DIR + sep);
    if (!inside) problems.push(`import outside src/domain: ${spec}`);
  }
  const forbidden: [RegExp, string][] = [
    [/\bprocess\b/, 'process'],
    [/\bDate\.now\s*\(/, 'Date.now()'],
    [/\bnew\s+Date\s*\(\s*\)/, 'new Date()'],
    [/\bMath\.random\s*\(/, 'Math.random()'],
    [/\bBuffer\b/, 'Buffer'],
    [/\bcrypto\b/i, 'crypto'],
    [/\bfetch\s*\(/, 'fetch()'],
    [/\bglobalThis\b/, 'globalThis'],
    [/\bconsole\./, 'console'],
    [/\bXMLHttpRequest\b|\bWebSocket\b/, 'network'],
  ];
  for (const [pattern, name] of forbidden) if (pattern.test(source)) problems.push(`forbidden use: ${name}`);
  return problems;
}

const DDL = /\b(CREATE\s+(TABLE|INDEX|VIEW|TRIGGER)|ALTER\s+TABLE|DROP\s+(TABLE|INDEX|VIEW|TRIGGER))\b/i;
const DML = /\b(INSERT\s+INTO|UPDATE\s+\w+\s+SET|DELETE\s+FROM)\b/i;
const ANY_SQL = new RegExp(`${DDL.source}|${DML.source}|\\bSELECT\\s+[\\w*,.\\s]+\\s+FROM\\b|\\bPRAGMA\\s+\\w+`, 'i');

const newFiles = [...walk(DOMAIN_IDENTITY), join(SERVER_IDENTITY, 'service.ts'), REPOSITORY];

describe('ARC-LAYER-1: src/domain/identity has no I/O, framework, clock or randomness', () => {
  const files = walk(DOMAIN_IDENTITY);

  it('the domain identity folder exists with the expected modules', () => {
    expect(files.map((f) => relative(DOMAIN_IDENTITY, f)).sort()).toEqual(['index.ts', 'ownership.ts', 'policy.ts', 'types.ts']);
  });

  it('every domain file imports only from src/domain and uses no process, Date.now(), Math.random(), Buffer, crypto, network or console', () => {
    for (const file of files) expect(domainViolations(file, readFileSync(file, 'utf8')), file).toEqual([]);
  });

  it('the scanner itself detects each violation class (positive controls)', () => {
    const fake = join(DOMAIN_IDENTITY, 'fake.ts');
    const bad = [
      "import { readFileSync } from 'node:fs';",
      "import { x } from '../../server/db';",
      "import next from 'next/server';",
      "import { z } from '../rates/../../server/x';",
      "const a = await import('node:crypto');",
      "const b = require('fs');",
      'const c = process.env.X;',
      'const d = Date.now();',
      'const e = new Date();',
      'const f = Math.random();',
      "const g = Buffer.from('x');",
      "const h = fetch('http://x');",
      'console.log(1);',
    ].join('\n');
    const problems = domainViolations(fake, bad);
    for (const needle of ['node:fs', '../../server/db', 'next/server', '../rates/../../server/x', 'node:crypto', 'outside src/domain: fs', 'process', 'Date.now()', 'new Date()', 'Math.random()', 'Buffer', 'fetch()', 'console']) {
      expect(problems.some((p) => p.includes(needle)), needle).toBe(true);
    }
    expect(domainViolations(fake, "import { A } from './policy';\n// Date.now() in a comment is prose\nexport const B = 1;")).toEqual([]);
  });
});

describe('ARC-LAYER-2 / ARC-DB-4: SQL and the driver stay inside the DB layer', () => {
  it('no SQL statement and no driver in the domain or in src/server/identity; the service imports only node:crypto and the domain', () => {
    for (const file of [...walk(DOMAIN_IDENTITY), ...walk(SERVER_IDENTITY)]) {
      const text = readFileSync(file, 'utf8');
      expect(code(text), file).not.toMatch(ANY_SQL);
      expect(code(text), file).not.toMatch(/node:sqlite|DatabaseSync|StatementSync|migrationExecutor|MigrationExecutor/);
    }
    const service = readFileSync(join(SERVER_IDENTITY, 'service.ts'), 'utf8');
    expect(specifiers(service).every((s) => s === 'node:crypto' || s.startsWith('../../domain/identity') || s.startsWith('./')), 'service.ts').toBe(true);
    expect(specifiers(service).some((s) => /db/.test(s)), 'service.ts').toBe(false);
  });

  it('The HTTP layer (src/server/identity/http.ts) is the only identity file that touches the DB layer, through the public barrel, the identity repository and the readiness helpers — never the connection internals', () => {
    expect(walk(SERVER_IDENTITY).map((f) => relative(SERVER_IDENTITY, f)).sort()).toEqual(['http.ts', 'service.ts']);
    const http = readFileSync(join(SERVER_IDENTITY, 'http.ts'), 'utf8');
    expect(specifiers(http).sort()).toEqual(['../../domain/identity', '../config', '../db', '../db/identity-repository', '../db/migrate', '../log', './service', 'node:crypto']); // '../log'
    expect(code(http)).not.toMatch(/db\/connection|migrationExecutor|node:sqlite/);
  });

  it('the repository is inside src/server/db, holds only data manipulation, reaches the connection only through ./connection, and returns no handle', () => {
    const text = readFileSync(REPOSITORY, 'utf8');
    expect(code(text)).not.toMatch(DDL);
    expect(code(text)).toMatch(DML);
    expect(code(text)).not.toMatch(/node:sqlite|DatabaseSync|StatementSync|process\.env|NODE_ENV/);
    expect(specifiers(text).sort()).toEqual(['../../domain/identity', './connection']);
    expect(code(text)).toMatch(/migrationExecutor\(db\)/);
    expect(code(text)).not.toMatch(/openDatabase|new\s+\w*Database/); // never opens a second connection
    expect(code(text)).not.toMatch(/export\s+(const|function)\s+\w*(executor|handle|driver)/i);
  });

  it('SQL introduced for identity lives only in identity-repository.ts; other layers (app, ops, instrumentation) hold none and do not import it', () => {
    for (const file of walk(join(root, 'src'))) {
      const text = readFileSync(file, 'utf8');
      const inDb = file.startsWith(DB_DIR + sep);
      if (!inDb) expect(code(text), file).not.toMatch(ANY_SQL);
      // Exactly one file outside the DB layer wires the repository (the HTTP layer); nothing else may import it.
      const importsRepository = specifiers(text).some((s) => /identity-repository/.test(s));
      if (!inDb) expect(importsRepository, file).toBe(file === join(SERVER_IDENTITY, 'http.ts'));
    }
    // Statements that touch the identity tables exist in exactly one non-migration source file.
    const touching = walk(join(root, 'src')).filter((f) => /\b(users|sessions)\b/.test(code(readFileSync(f, 'utf8'))) && ANY_SQL.test(code(readFileSync(f, 'utf8'))));
    // metrics-repository.ts only COUNTs users (aggregate reads; no id, token or profile column).
    expect(touching.map((f) => relative(root, f)).sort()).toEqual(['src/server/db/identity-repository.ts', 'src/server/db/metrics-repository.ts']);
  });
});

describe('Scope and hygiene', () => {
  it('no HTTP, cookie, framework or logging code in the identity files (HTTP and cookies have their own module)', () => {
    for (const file of newFiles) {
      const source = code(readFileSync(file, 'utf8'));
      expect(source, file).not.toMatch(/cookie|NextRequest|NextResponse|next\/|\bRequest\b|\bResponse\b|\bheaders?\b|CSRF|Origin\b/i);
      expect(source, file).not.toMatch(/\bconsole\.|\blogger\b|\.log\(|process\.stdout|process\.stderr/);
    }
  });

  it('every new source file carries the author attribution header', () => {
    for (const file of newFiles) expect(readFileSync(file, 'utf8').startsWith('/** Author: Roberto Martin — www.getconnection.us */\n'), file).toBe(true);
  });

  it('the migration and the connection manager belong to no identity file: no new migration, the DB layer inventory is exactly the accepted files plus the repository', () => {
    // `0002_rate_snapshots.sql` and `rate-repository.ts` belong to the rates feature; this still asserts the exact
    // repository-level inventory (no silent addition sneaks past it), not that identity and rates may couple.
    expect(readdirSync(join(root, 'migrations'))).toEqual(['0001_identity.sql', '0002_rate_snapshots.sql', '0003_manual_rates.sql', '0004_inventory.sql', '0005_ads.sql', '0006_ad_tracking_uses.sql', '0007_admin_sessions.sql', '0008_admin_audit.sql', '0009_provider_health.sql', '0010_daily_counters.sql', '0011_provider_instruments.sql', '0012_instrument_decisions.sql', '0013_provider_sync_state.sql', '0014_withdrawal_provenance.sql', '0015_observation_provenance.sql', '0016_purchase_rate_provenance.sql', '0017_portable_products.sql', '0018_additional_purchases.sql', '0019_import_parts.sql', '0020_import_transfers.sql']);
    expect(readdirSync(DB_DIR).sort()).toEqual(['ad-repository.ts', 'admin-audit-repository.ts', 'admin-session-repository.ts', 'connection.ts', 'identity-repository.ts', 'import-transfer-repository.ts', 'index.ts', 'instrument-repository.ts', 'inventory-repository.ts', 'manual-rate-repository.ts', 'metrics-repository.ts', 'migrate.ts', 'origin.ts', 'provider-health-repository.ts', 'rate-repository.ts', 'transfer-repository.ts']);
  });
});
