/** Author: Roberto Martin — www.getconnection.us */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { contrastRatio, themeTokens } from '../css-tokens';

/**
 * Static boundaries (project data-path ruling, ARC-ID-7, ARC-CALC-6, ARC-NUM-10): the product screens read no
 * cookie, header or session and import no server module except the list of currencies (public data, no user); user data comes only from the existing `/api/products` paths;
 * there is no arithmetic (figures are API values, formatted by the engine display helper); no hard-coded copy; and
 * the stylesheet uses only tested tokens. Each check has a positive control.
 */

const root = join(__dirname, '../../..');
const walk = (dir: string): string[] => readdirSync(dir).flatMap((name) => (statSync(join(dir, name)).isDirectory() ? walk(join(dir, name)) : [join(dir, name)]));
const sources = [...walk(join(root, 'src/app/products')), ...walk(join(root, 'src/ui/products'))].filter((file) => /\.tsx?$/.test(file));
const rel = (file: string) => relative(root, file).split('\\').join('/');
const parse = (name: string, text: string) => ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const code = (text: string) => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

const ALLOWED_IMPORTS: Record<string, readonly string[]> = {
  'src/app/products/page.tsx': ['next', '../../i18n', './ProductList', './products.css'],
  'src/app/products/ProductList.tsx': ['next/link', 'react', '../../i18n', '../../ui', '../../ui/products', '../../ui/rates/RateParts', '../display-currency', './model', './ProductTools'],
  'src/app/products/ProductTools.tsx': ['../../i18n', '../../i18n/number', '../../ui/products', '../../ui/rates/RateParts', './model'],
  'src/app/products/model.ts': ['../../domain/calc', '../equivalents/model', '../../i18n', '../../i18n/number', '../../ui/rates/model'],
  'src/app/products/[id]/page.tsx': ['next', 'next/link', '../../../i18n', './ProductDetail', '../products.css'],
  'src/app/products/[id]/ProductDetail.tsx': ['next/link', 'react', '../../../i18n', '../../../ui', '../../../ui/products', '../../equivalents/EquivalentPrices', '../model', './PurchaseHistory'],
  // Buying more, saying how many there are, and the purchases: the requests stay in the forms model and in the reading model.
  'src/app/products/[id]/PurchaseHistory.tsx': ['react', '../../../i18n', '../../../ui', '../../../ui/products', '../model'],
  'src/app/products/[id]/restock/page.tsx': ['next', 'next/link', '../../../../server/rates/currencies', '../../../public-rates', '../../../../i18n', '../../new/forms', './Restock', '../../products.css', '../../new/forms.css'],
  'src/app/products/[id]/restock/Restock.tsx': ['next/link', 'next/navigation', 'react', '../../../../i18n', '../../../../i18n/havana-date', '../../../../i18n/number', '../../../../ui/products', '../../../FocusedPanel', '../../model', '../../new/FormFields', '../../new/forms', '../../new/purchase-rate', '../../new/useProduct'],
  'src/app/products/[id]/quantity/page.tsx': ['next', 'next/link', '../../../../i18n', '../../new/forms', './UpdateQuantity', '../../products.css', '../../new/forms.css'],
  'src/app/products/[id]/quantity/UpdateQuantity.tsx': ['next/navigation', 'react', '../../../../i18n', '../../new/FormFields', '../../new/forms', '../../new/useProduct'],
  // Copies: the requests in their own model; the parts of a large file, with their sizes, outside the product screens.
  'src/app/products/backup/page.tsx': ['next', 'next/link', '../../../i18n', './model', './OpenBackup', '../products.css', '../new/forms.css', './backup.css'],
  'src/app/products/backup/OpenBackup.tsx': ['next/link', 'react', '../../../i18n', '../../backup-copy', '../../FocusedPanel', './model'],
  'src/app/products/backup/model.ts': ['../../backup-copy'],
  'src/ui/products/ProductViews.tsx': ['next/link'],
  'src/ui/products/index.ts': ['./ProductViews'],
  // Forms (create in new/, edit / correct / delete in [id]/edit/; the shared model lives in new/).
  'src/app/products/new/page.tsx': ['next', 'next/link', '../../../server/rates/currencies', '../../public-rates', '../../../i18n', './CreateProduct', '../products.css', './forms.css'],
  'src/app/products/new/CreateProduct.tsx': ['next/navigation', 'react', '../../../i18n', '../../../ui/products/forms', './carried', './FormFields', './forms', './handoff', './purchase-rate'],
  // A calculation on its way from the calculator to the form, in the memory of the open page.
  'src/app/products/new/carried.ts': ['../../../i18n/havana-date', './forms', './purchase-rate'],
  // Which rate belongs to a purchase, by the date its source gives it.
  'src/app/products/new/purchase-rate.ts': ['../../../i18n/havana-date', '../../../ui/rates/model'],
  'src/app/products/new/handoff.ts': ['./carried'],
  'src/app/products/new/FormFields.tsx': ['react', '../../../i18n', '../../../i18n/havana-date', '../../../i18n/number', '../../../ui', '../../../ui/products/forms', '../../../ui/rates/RateParts', './forms', './purchase-rate', '../model'],
  'src/app/products/new/forms.ts': ['../../../domain/calc', '../../../i18n', './purchase-rate', '../model'],
  'src/app/products/new/useProduct.ts': ['react', '../model'],
  'src/app/products/[id]/edit/page.tsx': ['next', 'next/link', '../../../../server/rates/currencies', '../../../../i18n', '../../new/forms', './EditProduct', '../../products.css', '../../new/forms.css'],
  'src/app/products/[id]/edit/EditProduct.tsx': ['next/link', 'next/navigation', 'react', '../../../../i18n', '../../../../ui/products/forms', '../../new/FormFields', '../../new/forms', '../../new/useProduct'],
  'src/app/products/[id]/edit/correct/page.tsx': ['next', 'next/link', '../../../../../server/rates/currencies', '../../../../public-rates', '../../../../../i18n', '../../../new/forms', './CorrectProduct', '../../../products.css', '../../../new/forms.css'],
  'src/app/products/[id]/edit/correct/CorrectProduct.tsx': ['next/link', 'next/navigation', 'react', '../../../../../i18n', '../../../../../ui/products/forms', '../../../new/FormFields', '../../../new/forms', '../../../new/purchase-rate', '../../../new/useProduct'],
  'src/app/products/[id]/edit/delete/page.tsx': ['next', 'next/link', '../../../../../i18n', '../../../new/forms', './DeleteProduct', '../../../products.css', '../../../new/forms.css'],
  'src/app/products/[id]/edit/delete/DeleteProduct.tsx': ['next/link', 'next/navigation', 'react', '../../../../../i18n', '../../../new/FormFields', '../../../new/forms', '../../../new/useProduct'],
  'src/ui/products/forms/FormParts.tsx': ['react'],
  'src/ui/products/forms/index.ts': ['./FormParts'],
};

/** The ONE module that sends the authorized mutations to the existing product APIs. */
const MUTATIONS = 'src/app/products/new/forms.ts';
/** Milestone 3: the only other one, which brings back a copy and nothing else. */
const COPIES = 'src/app/products/backup/model.ts';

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
]);

function arithmeticIn(name: string, text: string): string[] {
  const found: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isBinaryExpression(node) && ARITHMETIC.has(node.operatorToken.kind)) found.push(`operator ${node.getText()}`);
    if ((ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) && [ts.SyntaxKind.PlusPlusToken, ts.SyntaxKind.MinusMinusToken, ts.SyntaxKind.MinusToken, ts.SyntaxKind.PlusToken].includes(node.operator))
      found.push(`unary ${node.getText()}`);
    if (ts.isIdentifier(node) && ['Math', 'parseFloat', 'parseInt', 'Number', 'toFixed', 'toPrecision'].includes(node.text)) found.push(`identifier ${node.text}`);
    ts.forEachChild(node, visit);
  };
  visit(parse(name, text));
  return found;
}

const NON_COPY_ATTRIBUTES = new Set(['className', 'id', 'href', 'type', 'key', 'value']);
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

describe('Identity boundary (project data-path ruling; ARC-ID-7; tests/identity/session-api.test.ts unchanged)', () => {
  it('lists every product source file and knows its allowed imports', () => {
    expect(sources.map(rel).sort()).toEqual(Object.keys(ALLOWED_IMPORTS).sort());
  });

  it.each(sources.map((file) => [rel(file), file] as const))('%s reads no cookie, header or session and imports no server module', (name, file) => {
    const text = code(readFileSync(file, 'utf8')).replace(/import \{ offeredCurrencies \} from '(?:\.\.\/)+server\/rates\/currencies';/, '');
    expect(text).not.toMatch(/next\/headers|\bcookies\s*\(|getOrCreateSession|handleSessionRequest|identity|server\/|localStorage|sessionStorage|document\.cookie/);
    for (const spec of importsOf(file)) expect(ALLOWED_IMPORTS[name], `${name}: ${spec}`).toContain(spec);
    expect(importsOf(file).filter((spec) => /domain\/calc\//.test(spec))).toEqual([]);
  });

  it('user data is requested only from the existing product API paths, with GET', () => {
    const model = code(readFileSync(join(root, 'src/app/products/model.ts'), 'utf8'));
    const urls = [...model.matchAll(/[`'](\/api\/[^`'$?]*)/g)].map((m) => m[1]);
    expect([...new Set(urls)].sort()).toEqual(['/api/products/', '/api/products/export', '/api/products/overview']);
    expect(model).toMatch(/method: 'GET'/);
    for (const file of sources.filter((f) => !f.endsWith('model.ts') && rel(f) !== MUTATIONS && rel(f) !== COPIES)) expect(code(readFileSync(file, 'utf8')), rel(file)).not.toMatch(/\/api\//);
    expect(model).not.toMatch(/method: '(POST|PATCH|PUT|DELETE)'/);
    for (const file of sources.filter((f) => rel(f) !== MUTATIONS && rel(f) !== COPIES)) expect(code(readFileSync(file, 'utf8')), rel(file)).not.toMatch(/method: '(POST|PATCH|PUT|DELETE)'/);
  });

  it('Mutations only in the forms model, only the authorized requests on the existing API paths', () => {
    const forms = code(readFileSync(join(root, MUTATIONS), 'utf8'));
    expect(mutationsIn(forms)).toEqual({ urls: ['/api/products'], methods: ['DELETE', 'PATCH', 'POST'] });
    // PATCH and DELETE target the existing detail path (the builder); the correction appends `/corrections` to it, and another purchase `/purchases`.
    expect(forms).toMatch(/export const purchasesUrl = \(id: string\): string => `\$\{detailUrl\(id\)\}\/purchases`;/);
    expect(forms).toMatch(/export const productUrl = \(id: string\): string => detailUrl\(id\);/);
    expect(forms).toMatch(/export const correctionsUrl = \(id: string\): string => `\$\{detailUrl\(id\)\}\/corrections`;/);
    expect(forms.match(/method: '[A-Z]+', url:/g)).toEqual(["method: 'POST', url:", "method: 'PATCH', url:", "method: 'POST', url:", "method: 'PATCH', url:", "method: 'POST', url:", "method: 'POST', url:", "method: 'DELETE', url:"]);
    expect(forms).toMatch(/export const patchRequest = [^\n]*method: 'PATCH', url: productUrl\(id\)/);
    expect(forms).toMatch(/export const correctionRequest = [^\n]*method: 'POST', url: correctionsUrl\(id\)/);
    expect(forms).toMatch(/export const deleteRequest = [^\n]*method: 'DELETE', url: productUrl\(id\)/);
  });

  it('the copy screen asks for its three addresses and sends nothing but POST', () => {
    expect(mutationsIn(code(readFileSync(join(root, COPIES), 'utf8')))).toEqual({ urls: ['/api/products/backup', '/api/products/import', '/api/products/import/parts', '/api/products/import/preview'], methods: ['POST'] });
  });

  it('positive controls: another API path, a PUT or a mutation outside the forms model is detected', () => {
    expect(mutationsIn("const a = '/api/products'; const b = '/api/admin/x'; method: 'PUT'")).toEqual({ urls: ['/api/admin/x', '/api/products'], methods: ['PUT'] });
    expect(code("fetch('/api/products', { method: 'POST' })")).toMatch(/method: '(POST|PATCH|PUT|DELETE)'/);
  });
});

function mutationsIn(text: string): { urls: string[]; methods: string[] } {
  const urls = [...new Set([...text.matchAll(/[`'](\/api\/[^`'$?]*)/g)].map((m) => m[1] as string))].sort();
  const methods = [...new Set([...text.matchAll(/method: '([A-Z]+)'/g)].map((m) => m[1] as string))].sort();
  return { urls, methods };
}

describe('No business arithmetic, no hard-coded copy (ARC-CALC-6, ARC-NUM-10, dictionary architecture)', () => {
  it.each(sources.map((file) => [rel(file), file] as const))('%s performs no arithmetic and writes no consumer copy', (name, file) => {
    const text = readFileSync(file, 'utf8');
    expect(arithmeticIn(name, text)).toEqual([]);
    expect(copyIn(name, text)).toEqual([]);
  });

  it('positive controls: arithmetic, Math/Number and worded literals are detected', () => {
    expect(arithmeticIn('bad.ts', 'const a = price * 1.3; const b = cost - basis; const c = Math.round(a); let i = 0; i++; const n = Number("1");').length).toBeGreaterThanOrEqual(5);
    expect(copyIn('bad.tsx', 'const A = () => <p>Costo original</p>; const t = "no disponible";')).toHaveLength(2);
    expect(copyIn('good.tsx', "'use client';\nconst A = () => <p className=\"a b\">{copy.x}</p>;")).toEqual([]);
  });

  it('every number shown comes from the engine display helper over an API value', () => {
    const model = readFileSync(join(root, 'src/app/products/model.ts'), 'utf8');
    expect(model.match(/toNumberForDisplay\(parseDecimal\(value\)\)/g)).toHaveLength(4);
    expect(model.match(/toNumberForDisplay\(/g)).toHaveLength(4);
    const handoff = code(readFileSync(join(root, 'src/app/products/new/handoff.ts'), 'utf8'));
    expect(handoff).not.toMatch(/localStorage|sessionStorage|document|window|fetch|URL|history/);
  });
});

describe('Styles (ARC-UX-1, WCAG 2.1 AA): tokens only, tested contrast, touch targets', () => {
  const css = ['products.css', 'backup/backup.css'].map((file) => readFileSync(join(root, 'src/app/products', file), 'utf8')).join('\n').replace(/\/\*[\s\S]*?\*\//g, '');
  const TEXT_PAIRS: ReadonlyArray<readonly [string, string]> = [
    ['--color-text', '--color-surface'],
    ['--color-text-muted', '--color-bg'],
    ['--color-text-muted', '--color-surface'],
    ['--color-accent', '--color-bg'],
    ['--color-accent', '--color-surface'],
    ['--color-on-accent', '--color-accent'],
    ['--color-danger', '--color-surface'],
    ['--color-text-muted', '--color-sunken'],
  ];
  const BORDER_PAIRS: ReadonlyArray<readonly [string, string]> = [
    ['--color-border', '--color-surface'],
  ];
  /** The hairline between two lines of a list; see contrast.test.ts. */
  const DECORATIVE = '--color-line';

  it('no literal colors, no fixed widths, no hidden overflow; links and buttons meet the 44 px token', () => {
    expect(css).not.toMatch(/#[0-9a-f]{3,8}\b|rgba?\(|hsla?\(/i);
    expect(css.replace(/@media[^{]*/g, '')).not.toMatch(/(?<![-a-z])(min-)?width:\s*[0-9.]+(px|rem|em)/);
    expect(css).not.toMatch(/overflow-x:\s*hidden|white-space:\s*nowrap/);
    for (const selector of ['.products__back', '.product-card__link']) {
      const block = new RegExp(`\\${selector} \\{([^}]*)\\}`).exec(css)?.[1] ?? '';
      expect(block, selector).toContain('min-height: var(--touch-target-min)');
    }
  });

  it('every color and background it uses is in a tested pair', () => {
    const fgs = new Set(TEXT_PAIRS.map(([fg]) => fg));
    const bgs = new Set(TEXT_PAIRS.map(([, bg]) => bg));
    for (const m of css.matchAll(/(?<![-a-z])color:\s*var\((--[a-z0-9-]+)\)/g)) expect(fgs, m[1]).toContain(m[1]);
    for (const m of css.matchAll(/background-color:\s*var\((--[a-z0-9-]+)\)/g)) expect(bgs, m[1]).toContain(m[1]);
    for (const m of css.matchAll(/border(?:-left)?(?:-color)?:[^;]*var\((--color-[a-z0-9-]+)\)/g)) expect([DECORATIVE, ...BORDER_PAIRS.map(([b]) => b)], m[1]).toContain(m[1]);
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
