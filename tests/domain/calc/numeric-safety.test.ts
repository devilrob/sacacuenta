/** Author: Roberto Martin — www.getconnection.us */
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { beforeAll, describe, expect, it } from 'vitest';

/**
 * ARC-NUM-1 / ARC-CALC-2 / "no `number` arithmetic in domain code" and "NO public API
 * accepting or returning JS `number` except explicit `toNumberForDisplay`". The check is semantic: the TypeScript
 * checker resolves the type of every operand, so it covers every file under `src/domain/calc` (including files later
 * tasks add) without relying on naming conventions. A text scan backs it up for `Math`, `parseFloat`, `parseInt` and
 * `Number`. Positive controls prove each detector fires.
 */
const root = fileURLToPath(new URL('../../..', import.meta.url));
const CALC_DIR = join(root, 'src', 'domain', 'calc');
const DISPLAY_EDGE = 'toNumberForDisplay';

function walk(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => (entry.isDirectory() ? walk(join(dir, entry.name)) : [join(dir, entry.name)]));
}

const calcFiles = walk(CALC_DIR).filter((file) => file.endsWith('.ts'));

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

/** Builds a program over real files plus optional in-memory files (for the positive controls). */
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

function isNumeric(type: ts.Type): boolean {
  if (type.flags & (ts.TypeFlags.NumberLike | ts.TypeFlags.Any)) return true;
  return type.isUnionOrIntersection() && type.types.some(isNumeric);
}

function isStringy(type: ts.Type): boolean {
  if (type.flags & ts.TypeFlags.StringLike) return true;
  return type.isUnionOrIntersection() && type.types.some(isStringy);
}

const where = (node: ts.Node) => {
  const file = node.getSourceFile();
  const { line } = file.getLineAndCharacterOfPosition(node.getStart());
  return `${relative(root, file.fileName)}:${line + 1} \`${node.getText()}\``;
};

/** Every arithmetic/bitwise/unary operation whose operand is a JS `number` (or untyped). */
function numberArithmetic(prog: ts.Program, files: string[]): string[] {
  const checker = prog.getTypeChecker();
  const problems: string[] = [];
  for (const fileName of files) {
    const visit = (node: ts.Node): void => {
      if (ts.isBinaryExpression(node) && ARITHMETIC.has(node.operatorToken.kind)) {
        const left = checker.getTypeAtLocation(node.left);
        const right = checker.getTypeAtLocation(node.right);
        const concatenation = (node.operatorToken.kind === ts.SyntaxKind.PlusToken || node.operatorToken.kind === ts.SyntaxKind.PlusEqualsToken) && (isStringy(left) || isStringy(right));
        if (!concatenation && (isNumeric(left) || isNumeric(right))) problems.push(`number arithmetic ${where(node)}`);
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

/** Every exported API position (parameter, return, property, constant) typed as `number`, except the display edge. */
function numberApi(prog: ts.Program, files: string[]): string[] {
  const checker = prog.getTypeChecker();
  const problems: string[] = [];
  const signature = (label: string, sig: ts.Signature, allowNumberReturn: boolean) => {
    for (const parameter of sig.getParameters()) {
      if (isNumeric(checker.getTypeOfSymbol(parameter))) problems.push(`${label} parameter ${parameter.getName()} is number`);
    }
    if (!allowNumberReturn && isNumeric(sig.getReturnType())) problems.push(`${label} returns number`);
  };
  const member = (label: string, node: ts.Node) => {
    if (ts.isMethodDeclaration(node) || ts.isConstructorDeclaration(node) || ts.isGetAccessorDeclaration(node) || ts.isSetAccessorDeclaration(node) || ts.isMethodSignature(node)) {
      const sig = checker.getSignatureFromDeclaration(node);
      if (sig) signature(label, sig, false);
    } else if ((ts.isPropertyDeclaration(node) || ts.isPropertySignature(node)) && isNumeric(checker.getTypeAtLocation(node))) {
      problems.push(`${label} property is number`);
    }
  };
  for (const fileName of files) {
    const moduleSymbol = checker.getSymbolAtLocation(prog.getSourceFile(fileName)!);
    if (!moduleSymbol) continue;
    for (const exported of checker.getExportsOfModule(moduleSymbol)) {
      const symbol = exported.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(exported) : exported;
      const name = exported.getName();
      for (const declaration of symbol.getDeclarations() ?? []) {
        const label = `${relative(root, declaration.getSourceFile().fileName)} export ${name}`;
        if (ts.isFunctionDeclaration(declaration)) {
          const sig = checker.getSignatureFromDeclaration(declaration);
          if (sig) signature(label, sig, symbol.getName() === DISPLAY_EDGE);
        } else if (ts.isClassDeclaration(declaration) || ts.isInterfaceDeclaration(declaration)) {
          for (const node of declaration.members) member(`${label}.${node.name ? node.name.getText() : 'constructor'}`, node);
        } else if (ts.isTypeAliasDeclaration(declaration)) {
          if (isNumeric(checker.getTypeAtLocation(declaration))) problems.push(`${label} type is number`);
        } else if (ts.isVariableDeclaration(declaration)) {
          const type = checker.getTypeAtLocation(declaration);
          if (isNumeric(type)) problems.push(`${label} is number`);
          for (const sig of type.getCallSignatures()) signature(label, sig, false);
        }
      }
    }
  }
  return problems;
}

/** Code without comments, so prose that mentions `number` does not count. */
function code(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
}

/** Text scan: no Math, parseFloat, parseInt or Number outside the single display-edge function body. */
function textViolations(fileName: string, text: string): string[] {
  const source = code(text).replace(/export function toNumberForDisplay\([^)]*\): number \{\s*return Number\([^;]*\);\s*\}/, '');
  const problems: string[] = [];
  for (const [pattern, label] of [
    [/\bMath\s*\./, 'Math'],
    [/\bparseFloat\b/, 'parseFloat'],
    [/\bparseInt\b/, 'parseInt'],
    [/\bNumber\b/, 'Number'],
    [/\bnumber\b/, 'number type'],
    [/\bNaN\b|\bInfinity\b/, 'NaN/Infinity'],
  ] as const) {
    if (pattern.test(source)) problems.push(`${relative(root, fileName)}: ${label}`);
  }
  return problems;
}

describe('Numeric safety of src/domain/calc (ARC-NUM-1, ARC-CALC-2, E-NUM-4)', () => {
  let prog: ts.Program;

  beforeAll(() => {
    prog = program(calcFiles);
  }, 60_000);

  it('covers the source files', () => {
    const names = calcFiles.map((file) => relative(CALC_DIR, file));
    for (const required of ['decimal.ts', 'rounding.ts', 'money.ts']) expect(names).toContain(required);
  });

  it('the calc sources type-check under strict settings (the analysis sees real types)', () => {
    const diagnostics = ts.getPreEmitDiagnostics(prog).filter((diagnostic) => diagnostic.file && calcFiles.includes(diagnostic.file.fileName));
    expect(diagnostics.map((diagnostic) => ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n'))).toEqual([]);
  });

  it('no arithmetic, bitwise or unary operation in domain calc code has a JS number (or untyped) operand', () => {
    expect(numberArithmetic(prog, calcFiles)).toEqual([]);
  });

  it('no exported API accepts or returns number, except the return of toNumberForDisplay', () => {
    expect(numberApi(prog, calcFiles)).toEqual([]);
  });

  it('no Math, parseFloat, parseInt, Number, NaN or Infinity outside the display-edge function', () => {
    expect(calcFiles.flatMap((file) => textViolations(file, readFileSync(file, 'utf8')))).toEqual([]);
  });

  it('toNumberForDisplay exists once and is documented as display-edge only (ARC-NUM-10)', () => {
    const text = readFileSync(join(CALC_DIR, 'decimal.ts'), 'utf8');
    expect(text.match(/export function toNumberForDisplay\(/g)).toHaveLength(1);
    expect(text).toMatch(/DISPLAY EDGE ONLY[\s\S]*?export function toNumberForDisplay/);
  });

  it('the detectors fire on violations (positive controls)', () => {
    const fake = join(CALC_DIR, '__positive_control__.ts');
    const bad = [
      'export function total(price: number): number { return price * 2; }',
      'export const LIMIT = 10;',
      'export interface Shape { readonly size: number }',
      'export class Box { width = 3; grow(by: number): void { this.width += by; } }',
      "export function count(text: string): bigint { let i = 0; i++; return BigInt(text.length - 1); }",
      'export function negative(): bigint { const x = -1; return BigInt(x); }',
      "export function untyped(value: any): unknown { return value / 2; }",
      "export function concat(text: string): string { return text + 1; }",
      'export function round(): bigint { return BigInt(Math.round(parseFloat("1.5"))); }',
    ].join('\n');
    const controlProgram = program([], { [fake]: bad });
    const arithmetic = numberArithmetic(controlProgram, [fake]).join('\n');
    for (const needle of ['price * 2', 'this.width += by', 'i++', 'text.length - 1', '-1', 'value / 2']) expect(arithmetic, needle).toContain(needle);
    expect(arithmetic).not.toContain('text + 1');
    const api = numberApi(controlProgram, [fake]).join('\n');
    for (const needle of ['total parameter price', 'total returns number', 'LIMIT is number', 'Shape.size property', 'Box.width property', 'Box.grow parameter by', 'untyped parameter value']) {
      expect(api, needle).toContain(needle);
    }
    const text = textViolations(fake, bad).join('\n');
    for (const needle of ['Math', 'parseFloat', 'number type']) expect(text, needle).toContain(needle);
    expect(textViolations(fake, 'export function toNumberForDisplay(value: Decimal): number {\n  return Number(serializeDecimal(value));\n}')).toEqual([]);
  });
});
