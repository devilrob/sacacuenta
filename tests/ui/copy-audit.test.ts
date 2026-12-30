/** Author: Roberto Martin — www.getconnection.us */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const root = join(__dirname, '../..');

/**
 * Scope: the UI surface — src/app/layout.tsx and src/ui/**. The calculator, rates and product screens
 * have their own audits.
 */
function auditedFiles(): string[] {
  const walk = (dir: string): string[] =>
    readdirSync(dir).flatMap((name) => {
      const path = join(dir, name);
      return statSync(path).isDirectory() ? walk(path) : /\.tsx?$/.test(name) ? [path] : [];
    });
  return [join(root, 'src/app/layout.tsx'), ...walk(join(root, 'src/ui'))];
}

/** JSX attributes and object keys whose string values are machine values, never user-facing copy. */
const NON_COPY_ATTRIBUTES = new Set(['className', 'id', 'href', 'role', 'key', 'rel', 'type', 'lang', 'scope', 'icon', 'name', 'viewBox', 'fill', 'stroke', 'strokeLinecap', 'strokeLinejoin', 'd', 'aria-hidden', 'aria-current', 'aria-live', 'tone']);
const NON_COPY_KEYS = new Set(['href', 'also', 'icon', 'tone', 'labelKey', 'width', 'colorScheme', 'FRESH', 'STALE', 'EXPIRED', 'UNAVAILABLE']);
const NON_COPY_CONSTANTS = new Set(['mainContentId', 'privacyPath', 'panelPath', 'TONES', 'tone']);

const nameOf = (name: ts.Node): string => (ts.isIdentifier(name) || ts.isStringLiteral(name) ? name.text : name.getText());

/** The drawing of an icon. */
const SVG_PATH = /^M[0-9][MLHVZlhvz0-9 .-]+$/;

/** Is this literal in a context that can only hold a machine value? */
function isNonCopyContext(node: ts.Node): boolean {
  for (let p: ts.Node | undefined = node.parent; p; p = p.parent) {
    if (ts.isImportDeclaration(p) || ts.isExportDeclaration(p) || ts.isTypeNode(p)) return true;
    if (ts.isBinaryExpression(p) && p.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken) return true; // compared, not shown
    if (ts.isJsxAttribute(p)) return NON_COPY_ATTRIBUTES.has(nameOf(p.name));
    if (ts.isPropertyAssignment(p)) return NON_COPY_KEYS.has(nameOf(p.name));
    if (ts.isVariableDeclaration(p)) return NON_COPY_CONSTANTS.has(nameOf(p.name));
    if (ts.isExpressionStatement(p) && ts.isStringLiteral(p.expression)) return true; // directive prologue
    if (ts.isBindingElement(p) && ts.isIdentifier(p.name) && NON_COPY_ATTRIBUTES.has(p.name.text)) return true; // the default of such a property
    if (ts.isBlock(p) || ts.isSourceFile(p)) return false;
  }
  return false;
}

/** Returns every candidate user-facing string literal or JSX text that is not dictionary-sourced. */
function findHardCodedCopy(fileName: string, source: string): string[] {
  const file = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const found: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isJsxText(node) && node.text.trim() !== '') found.push(`JSX text "${node.text.trim()}"`);
    const text =
      ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)
        ? node.text
        : ts.isTemplateExpression(node)
          ? [node.head.text, ...node.templateSpans.map((s) => s.literal.text)].join('')
          : null;
    if (text !== null && /\p{L}/u.test(text) && !/^h[1-6]$/.test(text) && !SVG_PATH.test(text) && !isNonCopyContext(node)) found.push(`string "${text}"`);
    ts.forEachChild(node, visit);
  };
  visit(file);
  return found;
}

describe('No hard-coded user-facing strings outside src/i18n', () => {
  it('audits the UI surface (layout.tsx and every src/ui file)', () => {
    const files = auditedFiles().map((f) => relative(root, f));
    expect(files).toContain('src/app/layout.tsx');
    expect(files).toEqual(expect.arrayContaining(['src/ui/AppShell.tsx', 'src/ui/BottomNav.tsx', 'src/ui/Notice.tsx', 'src/ui/states.tsx']));
  });

  it('finds no JSX text and no copy-bearing string literal in that surface', () => {
    for (const file of auditedFiles()) expect(findHardCodedCopy(file, readFileSync(file, 'utf8')), relative(root, file)).toEqual([]);
  });

  it('positive control: flags JSX text, copy attributes, copy object values and copy constants', () => {
    const bad = [
      "export const A = () => <p>Hola mundo</p>;",
      "export const B = () => <nav aria-label='Menú' />;",
      "export const C = () => <img alt='logo' />;",
      "export const meta = { title: 'SacaCuenta' };",
      "const message = 'Cargando';",
      "export const D = () => <p>{'inline copy'}</p>;",
      "export const E = (n: number) => <p>{`faltan ${n} items`}</p>;",
    ];
    for (const source of bad) expect(findHardCodedCopy('bad.tsx', source), source).not.toEqual([]);
  });

  it('negative control: machine values are not copy', () => {
    const ok = [
      "import { x } from './module';",
      "export const F = () => <a className='bottom-nav__link' href='/' id='contenido' role='status'>{x}</a>;",
      "export const nav = [{ href: '/', labelKey: 'home' }];",
      "type K = Exclude<'a' | 'label', 'label'>;",
      "export const mainContentId = 'contenido';",
    ];
    for (const source of ok) expect(findHardCodedCopy('ok.tsx', source), source).toEqual([]);
  });
});
