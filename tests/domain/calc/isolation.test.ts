/** Author: Roberto Martin — www.getconnection.us */
import { readdirSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { beforeAll, describe, expect, it } from 'vitest';

/**
 * Isolation gate (ARC-CALC-1/2, ARC-NUM-1). Every file under `src/domain/calc` — including
 * files added later — is parsed with the TypeScript compiler and must:
 *  - import (static, type-only, re-export, dynamic `import()` or `require`) only relative modules that resolve inside
 *    `src/domain/calc` — so nothing outside `src/domain`, no package (`fs`, `node:*`, `next`, a DB client, …) and no
 *    `src/domain/rates` or other domain module;
 *  - not reference `process`, `Date`, `Math.random`, `fs`, `globalThis`, `require` or `fetch` (clock, environment,
 *    randomness and I/O are forbidden in pure calculation code);
 *  - perform no arithmetic on JS `number` (type-checked, as in numeric-safety.test.ts).
 * Positive controls prove every detector fires. The transitive import closure of `src/domain/calc/index.ts` is also
 * checked to stay inside `src/domain/calc`.
 */
const root = fileURLToPath(new URL('../../..', import.meta.url));
const DOMAIN_DIR = join(root, 'src', 'domain');
const CALC_DIR = join(DOMAIN_DIR, 'calc');
const RATES_DIR = join(DOMAIN_DIR, 'rates');

function walk(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => (entry.isDirectory() ? walk(join(dir, entry.name)) : [join(dir, entry.name)]));
}
const calcFiles = walk(CALC_DIR).filter((file) => /\.(c|m)?tsx?$/.test(file));

const compilerOptions: ts.CompilerOptions = {
  target: ts.ScriptTarget.ES2022,
  module: ts.ModuleKind.ESNext,
  moduleResolution: ts.ModuleResolutionKind.Bundler,
  lib: ['lib.es2022.d.ts'],
  strict: true,
  noEmit: true,
  skipLibCheck: true,
  types: [],
};

function program(files: string[], virtual: Record<string, string> = {}): ts.Program {
  const host = ts.createCompilerHost(compilerOptions);
  const getSourceFile = host.getSourceFile.bind(host);
  host.getSourceFile = (fileName, languageVersion, onError, shouldCreate) =>
    fileName in virtual ? ts.createSourceFile(fileName, virtual[fileName]!, languageVersion, true) : getSourceFile(fileName, languageVersion, onError, shouldCreate);
  const fileExists = host.fileExists.bind(host);
  host.fileExists = (fileName) => fileName in virtual || fileExists(fileName);
  const readFile = host.readFile.bind(host);
  host.readFile = (fileName) => (fileName in virtual ? virtual[fileName] : readFile(fileName));
  return ts.createProgram([...files, ...Object.keys(virtual)], compilerOptions, host);
}

const where = (node: ts.Node) => {
  const file = node.getSourceFile();
  const { line } = file.getLineAndCharacterOfPosition(node.getStart());
  return `${relative(root, file.fileName)}:${line + 1} \`${node.getText()}\``;
};
const inside = (dir: string, path: string) => path === dir || path.startsWith(dir + sep);

/** Every module specifier in a file: import/export declarations, `import x = require()`, `import()`, `require()`, `import('x').T`. */
function specifiers(file: ts.SourceFile): { node: ts.Node; text: string }[] {
  const found: { node: ts.Node; text: string }[] = [];
  const literal = (node: ts.Node | undefined, owner: ts.Node) => {
    if (node && ts.isStringLiteralLike(node)) found.push({ node: owner, text: node.text });
    else if (node) found.push({ node: owner, text: `<non-literal ${node.getText()}>` });
  };
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) literal(node.moduleSpecifier, node);
    else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) literal(node.moduleReference.expression, node);
    else if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(node.expression) && node.expression.text === 'require'))) {
      literal(node.arguments[0], node);
    } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) literal(node.argument.literal, node);
    ts.forEachChild(node, visit);
  };
  visit(file);
  return found;
}

/** Import violations: anything not a relative specifier resolving inside src/domain/calc, labelled by severity. */
function importViolations(prog: ts.Program, files: string[]): string[] {
  const problems: string[] = [];
  for (const fileName of files) {
    for (const { node, text } of specifiers(prog.getSourceFile(fileName)!)) {
      if (!text.startsWith('./') && !text.startsWith('../')) {
        problems.push(`non-relative import (package/builtin outside src/domain) ${where(node)}`);
        continue;
      }
      const target = resolve(dirname(fileName), text);
      if (!inside(DOMAIN_DIR, target)) problems.push(`import outside src/domain ${where(node)}`);
      else if (inside(RATES_DIR, target)) problems.push(`import of src/domain/rates ${where(node)}`);
      else if (!inside(CALC_DIR, target)) problems.push(`import outside src/domain/calc ${where(node)}`);
    }
  }
  return problems;
}

const FORBIDDEN_GLOBALS = new Set(['process', 'Date', 'fs', 'globalThis', 'require', 'fetch', 'performance', 'crypto']);

/** References to forbidden ambient names (not property names, not locally declared) and to `Math.random`. */
function globalViolations(prog: ts.Program, files: string[]): string[] {
  const problems: string[] = [];
  for (const fileName of files) {
    const visit = (node: ts.Node): void => {
      if (ts.isIdentifier(node) && FORBIDDEN_GLOBALS.has(node.text)) {
        const parent = node.parent;
        const propertyName =
          (ts.isPropertyAccessExpression(parent) && parent.name === node) ||
          (ts.isPropertyAssignment(parent) && parent.name === node) ||
          ((ts.isPropertyDeclaration(parent) || ts.isPropertySignature(parent) || ts.isMethodDeclaration(parent) || ts.isMethodSignature(parent)) && parent.name === node) ||
          (ts.isQualifiedName(parent) && parent.right === node);
        if (!propertyName) problems.push(`forbidden global ${node.text} ${where(node)}`);
      }
      if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'Math' && node.name.text === 'random') {
        problems.push(`Math.random ${where(node)}`);
      }
      if (ts.isElementAccessExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'Math') problems.push(`Math[...] ${where(node)}`);
      ts.forEachChild(node, visit);
    };
    visit(prog.getSourceFile(fileName)!);
  }
  return problems;
}

const ARITHMETIC = new Set<ts.SyntaxKind>([
  ts.SyntaxKind.PlusToken,
  ts.SyntaxKind.MinusToken,
  ts.SyntaxKind.AsteriskToken,
  ts.SyntaxKind.SlashToken,
  ts.SyntaxKind.PercentToken,
  ts.SyntaxKind.AsteriskAsteriskToken,
  ts.SyntaxKind.LessThanLessThanToken,
  ts.SyntaxKind.GreaterThanGreaterThanToken,
  ts.SyntaxKind.GreaterThanGreaterThanGreaterThanToken,
  ts.SyntaxKind.AmpersandToken,
  ts.SyntaxKind.BarToken,
  ts.SyntaxKind.CaretToken,
  ts.SyntaxKind.PlusEqualsToken,
  ts.SyntaxKind.MinusEqualsToken,
  ts.SyntaxKind.AsteriskEqualsToken,
  ts.SyntaxKind.SlashEqualsToken,
  ts.SyntaxKind.PercentEqualsToken,
  ts.SyntaxKind.AsteriskAsteriskEqualsToken,
  ts.SyntaxKind.LessThanLessThanEqualsToken,
  ts.SyntaxKind.GreaterThanGreaterThanEqualsToken,
  ts.SyntaxKind.GreaterThanGreaterThanGreaterThanEqualsToken,
  ts.SyntaxKind.AmpersandEqualsToken,
  ts.SyntaxKind.BarEqualsToken,
  ts.SyntaxKind.CaretEqualsToken,
]);
const UNARY = new Set<ts.SyntaxKind>([ts.SyntaxKind.PlusPlusToken, ts.SyntaxKind.MinusMinusToken, ts.SyntaxKind.MinusToken, ts.SyntaxKind.PlusToken, ts.SyntaxKind.TildeToken]);
const isNumeric = (type: ts.Type): boolean => Boolean(type.flags & (ts.TypeFlags.NumberLike | ts.TypeFlags.Any)) || (type.isUnionOrIntersection() && type.types.some(isNumeric));
const isStringy = (type: ts.Type): boolean => Boolean(type.flags & ts.TypeFlags.StringLike) || (type.isUnionOrIntersection() && type.types.some(isStringy));

function numberArithmetic(prog: ts.Program, files: string[]): string[] {
  const checker = prog.getTypeChecker();
  const problems: string[] = [];
  for (const fileName of files) {
    const visit = (node: ts.Node): void => {
      if (ts.isBinaryExpression(node) && ARITHMETIC.has(node.operatorToken.kind)) {
        const left = checker.getTypeAtLocation(node.left);
        const right = checker.getTypeAtLocation(node.right);
        const plus = node.operatorToken.kind === ts.SyntaxKind.PlusToken || node.operatorToken.kind === ts.SyntaxKind.PlusEqualsToken;
        if (!(plus && (isStringy(left) || isStringy(right))) && (isNumeric(left) || isNumeric(right))) problems.push(`number arithmetic ${where(node)}`);
      }
      if ((ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) && UNARY.has(node.operator) && isNumeric(checker.getTypeAtLocation(node.operand))) {
        problems.push(`number arithmetic ${where(node)}`);
      }
      ts.forEachChild(node, visit);
    };
    visit(prog.getSourceFile(fileName)!);
  }
  return problems;
}

/** Transitive closure of relative imports from an entry file (files that exist on disk or in the program). */
function closure(prog: ts.Program, entry: string): string[] {
  const seen = new Set<string>();
  const queue = [entry];
  while (queue.length > 0) {
    const fileName = queue.pop()!;
    if (seen.has(fileName)) continue;
    seen.add(fileName);
    const file = prog.getSourceFile(fileName);
    if (!file) continue;
    for (const { text } of specifiers(file)) {
      const resolved = ts.resolveModuleName(text, fileName, compilerOptions, ts.sys).resolvedModule;
      queue.push(resolved ? resolved.resolvedFileName : `<unresolved ${text}>`);
    }
  }
  return [...seen].sort();
}

describe('Isolation of src/domain/calc (ARC-CALC-1/2)', () => {
  let prog: ts.Program;

  beforeAll(() => {
    prog = program(calcFiles);
  }, 60_000);

  it('scans every calc source, including the facade and public surface', () => {
    const names = calcFiles.map((file) => relative(CALC_DIR, file));
    for (const required of ['decimal.ts', 'rounding.ts', 'money.ts', 'conversion.ts', 'cost.ts', 'pricing.ts', 'variation.ts', 'valuation.ts', 'index.ts']) {
      expect(names).toContain(required);
    }
  });

  it('imports only relative modules inside src/domain/calc (nothing outside src/domain, no packages, no src/domain/rates)', () => {
    expect(importViolations(prog, calcFiles)).toEqual([]);
  });

  it('references no process, Date, Math.random, fs or other clock/environment/randomness/I-O global', () => {
    expect(globalViolations(prog, calcFiles)).toEqual([]);
  });

  it('performs no arithmetic on JS number', () => {
    expect(numberArithmetic(prog, calcFiles)).toEqual([]);
  });

  it('the import closure of src/domain/calc/index.ts stays inside src/domain/calc (no src/domain/rates dependency)', () => {
    const files = closure(prog, join(CALC_DIR, 'index.ts'));
    expect(files.filter((file) => !inside(CALC_DIR, file))).toEqual([]);
    expect(files.map((file) => relative(CALC_DIR, file))).toEqual(
      ['conversion.ts', 'cost.ts', 'decimal.ts', 'index.ts', 'money.ts', 'pricing.ts', 'rounding.ts', 'stock.ts', 'valuation.ts', 'variation.ts'].sort(),
    );
  });

  it('the detectors fire on violations (positive controls)', () => {
    const fake = join(CALC_DIR, '__isolation_control__.ts');
    const bad = [
      "import fs from 'fs';",
      "import { readFileSync } from 'node:fs';",
      "import type { Currency } from '../rates/currencies';",
      "export { resolveRate } from '../rates/resolver';",
      "import { db } from '../../server/db';",
      "import { owner } from '../identity';",
      "import next from 'next/server';",
      "export async function later(): Promise<unknown> { return import('../../lib/x'); }",
      'export function env(): unknown { return process.env.TZ; }',
      'export function now(): unknown { return new Date(); }',
      'export function stamp(): unknown { return Date.now(); }',
      'export function dice(): unknown { return Math.random(); }',
      "export function dice2(): unknown { return Math['random'](); }",
      'export function file(): unknown { return fs.readFileSync; }',
      'export function scale(value: number): number { return value * 100; }',
      'export function bump(): number { let i = 0; i += 1; return i; }',
      'export interface Row { readonly process: string; readonly Date: string }',
      'export const row = { process: 1n }; export const read = row.process;',
    ].join('\n');
    const controlProgram = program([], { [fake]: bad });
    const imports = importViolations(controlProgram, [fake]).join('\n');
    for (const needle of [
      "non-relative import (package/builtin outside src/domain) src/domain/calc/__isolation_control__.ts:1 `import fs from 'fs';`",
      "`import { readFileSync } from 'node:fs';`",
      "import of src/domain/rates src/domain/calc/__isolation_control__.ts:3",
      "import of src/domain/rates src/domain/calc/__isolation_control__.ts:4",
      "import outside src/domain src/domain/calc/__isolation_control__.ts:5",
      "import outside src/domain/calc src/domain/calc/__isolation_control__.ts:6",
      "`import next from 'next/server';`",
      "import outside src/domain src/domain/calc/__isolation_control__.ts:8",
    ]) {
      expect(imports, needle).toContain(needle);
    }
    const globals = globalViolations(controlProgram, [fake]).join('\n');
    for (const needle of ['forbidden global process', 'forbidden global Date', 'Math.random', 'Math[...]', 'forbidden global fs']) expect(globals, needle).toContain(needle);
    // property names that merely spell a forbidden word are not references
    expect(globals).not.toContain(':17');
    expect(globals).not.toContain('row.process');
    const arithmetic = numberArithmetic(controlProgram, [fake]).join('\n');
    for (const needle of ['value * 100', 'i += 1']) expect(arithmetic, needle).toContain(needle);
    expect(importViolations(controlProgram, [fake])).toHaveLength(8);
    expect(importViolations(program([], { [fake]: "import { add } from './decimal';\nexport { add };" }), [fake])).toEqual([]);
  }, 60_000);
});
