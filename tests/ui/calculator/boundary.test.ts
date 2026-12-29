/** Author: Roberto Martin — www.getconnection.us */
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { contrastRatio, themeTokens } from '../css-tokens';

/**
 * "static check that the component imports only src/domain/calc for math" (ARC-CALC-6, ARC-NUM-1/10).
 * Every calculator source file is parsed: imports are limited to the public calculator facade (never a deep import)
 * and the other accepted modules; there is no arithmetic operator, no Math/parse/toFixed number handling and no
 * hard-coded consumer copy. Each check has a positive control.
 */

const root = join(__dirname, '../../..');
const dir = (path: string) => readdirSync(join(root, path)).map((name) => join(root, path, name));
const sources = [...dir('src/app/calculator'), ...dir('src/app/equivalents'), ...dir('src/ui/calculator')].filter((file) => /\.tsx?$/.test(file));
const rel = (file: string) => relative(root, file);
const parse = (name: string, text: string) => ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);

const ALLOWED_IMPORTS: Record<string, readonly string[]> = {
  'src/app/calculator/page.tsx': ['next', '../../domain/calc', '../../i18n', '../../server/rates/currencies', '../public-rates', './CalculatorScreen', './logic', './calculator.css'],
  'src/app/calculator/CalculatorScreen.tsx': ['next/navigation', 'react', '../../i18n', '../../ui/rates/RateParts', '../products/new/handoff', './conversion', './Converter', './logic', './PriceCalculator'],
  'src/app/calculator/PriceCalculator.tsx': ['react', '../../domain/calc', '../../i18n', '../../ui/calculator', '../equivalents/EquivalentPrices', '../products/new/carried', '../products/new/purchase-rate', './AnswerBar', './logic', './PriceForm', './PriceResult', './useAnswerInView'],
  'src/app/calculator/PriceForm.tsx': ['react', '../../i18n', './Fields', './logic'],
  'src/app/calculator/PriceResult.tsx': ['react', '../../domain/calc', '../../i18n', '../../i18n/number', '../../ui/calculator', './logic'],
  'src/app/calculator/Converter.tsx': ['react', '../../domain/calc', '../../i18n', '../../i18n/number', '../../ui/calculator', './AnswerBar', './conversion', './Fields', './logic', './useAnswerInView'],
  'src/app/calculator/Fields.tsx': ['react', '../../i18n', './logic'],
  'src/app/calculator/AnswerBar.tsx': ['../../ui/calculator'],
  'src/app/calculator/useAnswerInView.ts': ['react'],
  'src/app/calculator/logic.ts': ['../../domain/calc', '../../i18n/number', '../../ui/rates/model'],
  'src/app/calculator/conversion.ts': ['../../domain/calc', '../../i18n/number', '../../ui/rates/model', './logic'],
  // The price in other currencies, shared with the product page.
  'src/app/equivalents/model.ts': ['../../domain/calc', '../../i18n', '../../i18n/number', '../../ui/rates/model'],
  'src/app/equivalents/EquivalentPrices.tsx': ['react', '../../i18n', '../../i18n/number', '../../ui/rates/model', '../../ui/rates/RateParts', './model', './equivalents.css'],
  'src/ui/calculator/CalculatorResult.tsx': ['react', '../../i18n/number', '../rates/RateParts', '../rates/model'],
  'src/ui/calculator/index.ts': ['./CalculatorResult'],
};

function importsOf(file: string): string[] {
  const out: string[] = [];
  const visit = (node: ts.Node): void => {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) out.push(node.moduleSpecifier.text);
    ts.forEachChild(node, visit);
  };
  visit(parse(file, readFileSync(file, 'utf8')));
  return out;
}

const ARITHMETIC = new Set([
  ts.SyntaxKind.PlusToken,
  ts.SyntaxKind.MinusToken,
  ts.SyntaxKind.AsteriskToken,
  ts.SyntaxKind.SlashToken,
  ts.SyntaxKind.PercentToken,
  ts.SyntaxKind.AsteriskAsteriskToken,
  ts.SyntaxKind.PlusEqualsToken,
  ts.SyntaxKind.MinusEqualsToken,
  ts.SyntaxKind.AsteriskEqualsToken,
  ts.SyntaxKind.SlashEqualsToken,
  ts.SyntaxKind.PercentEqualsToken,
]);

/** Arithmetic operators and float number handling in a source text. */
function arithmeticIn(name: string, text: string): string[] {
  const found: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isBinaryExpression(node) && ARITHMETIC.has(node.operatorToken.kind)) found.push(`operator ${node.operatorToken.getText()} in ${node.getText()}`);
    if ((ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) && [ts.SyntaxKind.PlusPlusToken, ts.SyntaxKind.MinusMinusToken, ts.SyntaxKind.MinusToken, ts.SyntaxKind.PlusToken].includes(node.operator))
      found.push(`unary ${node.getText()}`);
    if (ts.isIdentifier(node) && ['Math', 'parseFloat', 'parseInt', 'Number', 'toFixed', 'toPrecision', 'BigNumber', 'Decimal'].includes(node.text) && !ts.isTypeReferenceNode(node.parent) && !ts.isImportSpecifier(node.parent))
      found.push(`identifier ${node.text}`);
    ts.forEachChild(node, visit);
  };
  visit(parse(name, text));
  return found;
}

const NON_COPY_ATTRIBUTES = new Set(['className', 'id', 'htmlFor', 'type', 'inputMode', 'autoComplete', 'tone', 'key', 'value', 'aria-live', 'role']);

/** Consumer copy written in the source: JSX text, or a literal holding words separated by spaces. */
function copyIn(name: string, text: string): string[] {
  const found: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isJsxText(node) && node.text.trim() !== '') found.push(`JSX text ${node.text.trim()}`);
    const directive = node.parent !== undefined && ts.isExpressionStatement(node.parent) && ts.isStringLiteral(node);
    if (!directive && (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) && /\p{L}\s+\p{L}/u.test(node.text)) {
      const attribute = ts.isJsxAttribute(node.parent) ? node.parent.name.getText() : null;
      if (attribute === null || !NON_COPY_ATTRIBUTES.has(attribute)) found.push(`literal ${node.text}`);
    }
    ts.forEachChild(node, visit);
  };
  visit(parse(name, text));
  return found;
}

describe('Calculator math boundary (ARC-CALC-6)', () => {
  it('lists every calculator source file and knows its allowed imports', () => {
    expect(sources.map(rel).sort()).toEqual(Object.keys(ALLOWED_IMPORTS).sort());
  });

  it.each(sources.map((file) => [rel(file), file] as const))('%s imports only accepted modules; math only through the public facade src/domain/calc', (name, file) => {
    const specifiers = importsOf(file);
    for (const spec of specifiers) expect(ALLOWED_IMPORTS[name], `${name}: ${spec}`).toContain(spec);
    expect(specifiers.filter((spec) => /domain\/calc\//.test(spec))).toEqual([]);
    if (name.startsWith('src/ui/')) expect(specifiers.filter((spec) => /domain|server/.test(spec))).toEqual([]);
  });

  it.each(sources.map((file) => [rel(file), file] as const))('%s performs no arithmetic and no float number handling', (name, file) => {
    expect(arithmeticIn(name, readFileSync(file, 'utf8'))).toEqual([]);
  });

  it('positive control: arithmetic, Math, parseFloat and toFixed are detected', () => {
    const bad = 'const a = price * 1.3; const b = cost + extra; let i = 0; i += 1; i++; const r = Math.round(a); const f = parseFloat("1"); const s = (1.5).toFixed(2); const n = -a;';
    expect(arithmeticIn('bad.ts', bad).length).toBeGreaterThanOrEqual(8);
    expect(arithmeticIn('good.ts', 'const ok = a === b && c >= d ? `${a}-${b}` : [a, b].join(", ");')).toEqual([]);
  });

  it('the only number conversion is the engine display helper, used only for display (ARC-NUM-10)', () => {
    const logic = readFileSync(join(root, 'src/app/calculator/logic.ts'), 'utf8');
    expect(logic.match(/toNumberForDisplay\(/g)).toHaveLength(1);
    expect(logic).toMatch(/formatAmount\(toNumberForDisplay\(value\)\)/);
    const conversion = readFileSync(join(root, 'src/app/calculator/conversion.ts'), 'utf8');
    expect(conversion.match(/toNumberForDisplay\(/g)).toHaveLength(1);
    expect(conversion).toMatch(/formatConverted\(toNumberForDisplay\(value\)\)/);
    expect(conversion).toMatch(/convert\(\{ amount: value, currency: from \}, to,/);
    const equivalents = readFileSync(join(root, 'src/app/equivalents/model.ts'), 'utf8');
    expect(equivalents.match(/toNumberForDisplay\(/g)).toHaveLength(2);
    expect(equivalents).toMatch(/formatConverted\(toNumberForDisplay\(amount\)\)/);
    expect(equivalents).toMatch(/formatAmount\(toNumberForDisplay\(parseDecimal\(price\)\)\)/);
    for (const file of sources.filter((path) => !/\/(logic|conversion|equivalents\/model)\.ts$/.test(path))) expect(readFileSync(file, 'utf8'), rel(file)).not.toContain('toNumberForDisplay');
    expect(logic).toMatch(/valuate\(toValuationInput\(form, rates\)\)/);
  });
});

describe('Calculator copy comes from src/i18n (project decision; copy-audit covers src/ui/calculator)', () => {
  it.each(sources.map((file) => [rel(file), file] as const))('%s writes no consumer copy', (name, file) => {
    expect(copyIn(name, readFileSync(file, 'utf8'))).toEqual([]);
  });

  it('positive control: JSX text and worded literals are detected; class names and machine values are not', () => {
    expect(copyIn('bad.tsx', 'const A = () => <p>Monto de compra</p>; const t = "Precio sugerido";')).toHaveLength(2);
    expect(copyIn('good.tsx', '\'use client\';\nconst A = () => <p className="calc-a calc-b" id="x">{copy.title}</p>; const k = "MARKUP_ON_COST";')).toEqual([]);
  });
});

describe('Calculator styles (ARC-UX-1, WCAG 2.1 AA): tokens only, tested contrast, touch targets', () => {
  const css = ['calculator/calculator.css', 'equivalents/equivalents.css'].map((file) => readFileSync(join(root, 'src/app', file), 'utf8')).join('\n').replace(/\/\*[\s\S]*?\*\//g, '');
  const TEXT_PAIRS: ReadonlyArray<readonly [string, string]> = [
    ['--color-text', '--color-surface'],
    ['--color-text-muted', '--color-bg'],
    ['--color-text-muted', '--color-surface'],
    ['--color-accent', '--color-surface'],
    ['--color-on-accent', '--color-accent'],
    ['--color-danger', '--color-surface'],
    ['--color-danger', '--color-bg'],
    ['--color-link', '--color-surface'],
    ['--color-link', '--color-accent-soft'],
    ['--color-text-muted', '--color-sunken'],
  ];
  const BORDER_PAIRS: ReadonlyArray<readonly [string, string]> = [
    ['--color-accent', '--color-surface'],
    ['--color-border', '--color-surface'],
  ];

  it('no literal colors, no fixed widths, no hidden overflow; inputs and buttons meet the 44 px token', () => {
    expect(css).not.toMatch(/#[0-9a-f]{3,8}\b|rgba?\(|hsla?\(/i);
    expect(css.replace(/@media[^{]*/g, '')).not.toMatch(/(?<![-a-z])(min-)?width:\s*[0-9.]+(px|rem|em)/);
    expect(css).not.toMatch(/overflow-x:\s*hidden|white-space:\s*nowrap/);
    const token = (name: string) => Number(/^([0-9.]+)/.exec(themeTokens('light').get(name) as string)?.[1]) * (themeTokens('light').get(name)?.endsWith('rem') ? 16 : 1);
    for (const [selector, height] of [['.calc-modes__button', '--touch-target-min'], ['.calc-more__summary', '--touch-target-min'], ['.equivalents__summary', '--touch-target-min'], ['.calc-chip', '--field-height'], ['.calc-bar', '--bar-height']] as const) {
      const block = new RegExp(`\\${selector} \\{([^}]*)\\}`).exec(css)?.[1] ?? '';
      expect(block, selector).toContain(`min-height: var(${height})`);
      expect(token(height), height).toBeGreaterThanOrEqual(44);
    }
  });

  it('every text color and background it uses is in the tested pair list', () => {
    const fgs = new Set(TEXT_PAIRS.map(([fg]) => fg));
    const bgs = new Set(TEXT_PAIRS.map(([, bg]) => bg));
    for (const m of css.matchAll(/(?<![-a-z])color:\s*var\((--[a-z0-9-]+)\)/g)) expect(fgs, m[1]).toContain(m[1]);
    for (const m of css.matchAll(/background-color:\s*var\((--[a-z0-9-]+)\)/g)) expect(bgs, m[1]).toContain(m[1]);
    for (const m of css.matchAll(/border(?:-left)?(?:-color)?:[^;]*var\((--color-[a-z0-9-]+)\)/g)) expect(['--color-line', ...BORDER_PAIRS.map(([b]) => b)], m[1]).toContain(m[1]); // the hairline is decorative, see contrast.test.ts
  });

  for (const theme of ['light', 'dark'] as const) {
    it(`${theme}: text pairs >= 4.5:1 and borders >= 3:1`, () => {
      const tokens = themeTokens(theme);
      const v = (name: string) => tokens.get(name) as string;
      for (const [fg, bg] of TEXT_PAIRS) expect(contrastRatio(v(fg), v(bg)), `${fg} on ${bg}`).toBeGreaterThanOrEqual(4.5);
      for (const [fg, bg] of BORDER_PAIRS) expect(contrastRatio(v(fg), v(bg)), `${fg} on ${bg}`).toBeGreaterThanOrEqual(3);
    });
  }
});
