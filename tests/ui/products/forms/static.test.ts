/** Author: Roberto Martin — www.getconnection.us */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { FIELD, fieldOfPath, initialState, createInitialValues, issueMessage } from '../../../../src/app/products/new/forms';
import type { FieldIssueCode } from '../../../../src/server/inventory/schemas';
import { getDictionary } from '../../../../src/i18n';
import { contrastRatio, themeTokens } from '../../css-tokens';

/**
 * Static evidence: the forms stylesheet uses only tested tokens (WCAG 2.1 AA contrast in both themes,
 * 44 px targets, no fixed widths); every API field-issue code has dictionary copy (ARC-API-7) and the notice
 * is unchanged. (The product boundary test covers the sources: allowed imports, no cookie / header / session
 * read, no arithmetic, no hard-coded copy, mutations only in the forms model.)
 */

const root = join(__dirname, '../../../..');
const d = getDictionary();

describe('Forms stylesheet (ARC-UX-1, WCAG 2.1 AA)', () => {
  const css = readFileSync(join(root, 'src/app/products/new/forms.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  const TEXT_PAIRS: ReadonlyArray<readonly [string, string]> = [
    ['--color-text', '--color-surface'],
    ['--color-text-muted', '--color-surface'],
    ['--color-text-muted', '--color-bg'],
    ['--color-danger', '--color-surface'],
    ['--color-danger', '--color-bg'],
    ['--color-accent', '--color-surface'],
    ['--color-on-accent', '--color-accent'],
    ['--color-on-accent', '--color-danger'],
    ['--color-info-text', '--color-info-bg'],
  ];
  const BORDER_PAIRS: ReadonlyArray<readonly [string, string]> = [
    ['--color-line', '--color-surface'], // a hairline; not held to 3:1 below
    ['--color-border', '--color-surface'],
    ['--color-danger', '--color-surface'],
    ['--color-accent', '--color-surface'],
    ['--color-info-text', '--color-info-bg'],
  ];

  it('no literal colors, no fixed widths, no hidden overflow; controls and buttons meet the 44 px token', () => {
    expect(css).not.toMatch(/#[0-9a-f]{3,8}\b|rgba?\(|hsla?\(/i);
    expect(css).not.toMatch(/(?<![-a-z])(min-)?width:\s*[0-9.]+(px|rem|em)/);
    expect(css).not.toMatch(/overflow-x:\s*hidden|white-space:\s*nowrap/);
    // The fields, the cards of a choice and the buttons are the shared ones.
    const shared = readFileSync(join(root, 'src/app/globals.css'), 'utf8');
    for (const [sheet, selector, height] of [[css, '.form-choice', '--touch-target-min'], [shared, '.button', '--touch-target-min'], [shared, '.input', '--field-height']] as const) {
      const block = new RegExp(`\\n\\${selector} \\{([^}]*)\\}`).exec(sheet)?.[1] ?? '';
      expect(block, selector).toContain(`min-height: var(${height})`);
    }
    expect(shared).toMatch(/--field-height: (4[4-9]px|[5-9][0-9]px|3rem)/);
  });

  it('every color and background it uses is in a tested pair', () => {
    const fgs = new Set(TEXT_PAIRS.map(([fg]) => fg));
    const bgs = new Set(TEXT_PAIRS.map(([, bg]) => bg));
    for (const m of css.matchAll(/(?<![-a-z])color:\s*var\((--[a-z0-9-]+)\)/g)) expect(fgs, m[1]).toContain(m[1]);
    for (const m of css.matchAll(/background-color:\s*var\((--[a-z0-9-]+)\)/g)) expect(bgs, m[1]).toContain(m[1]);
    for (const m of css.matchAll(/border(?:-left)?(?:-color)?:[^;]*var\((--color-[a-z0-9-]+)\)/g)) expect(BORDER_PAIRS.map(([b]) => b), m[1]).toContain(m[1]);
  });

  for (const theme of ['light', 'dark'] as const) {
    it(`${theme}: text pairs >= 4.5:1 and borders >= 3:1`, () => {
      const tokens = themeTokens(theme);
      const v = (name: string) => tokens.get(name) as string;
      for (const [fg, bg] of TEXT_PAIRS) expect(contrastRatio(v(fg), v(bg)), `${fg} on ${bg}`).toBeGreaterThanOrEqual(4.5);
      for (const [fg, bg] of BORDER_PAIRS.slice(1)) expect(contrastRatio(v(fg), v(bg)), `${fg} on ${bg}`).toBeGreaterThanOrEqual(3);
    });
  }
});

describe('Dictionary copy (ARC-API-7)', () => {
  const CODES = ['REQUIRED', 'INVALID_TYPE', 'INVALID_FORMAT', 'INVALID_DECIMAL', 'INVALID_ENUM', 'OUT_OF_RANGE', 'TOO_SHORT', 'TOO_LONG', 'UNKNOWN_FIELD'] as const satisfies readonly FieldIssueCode[];

  it('every API field-issue code maps to non-empty Spanish copy (UNKNOWN_FIELD and any new code → the generic message)', () => {
    const values = initialState(createInitialValues()).values;
    for (const code of CODES) {
      const message = issueMessage({ path: 'name', code }, fieldOfPath('name', values) as string, d);
      expect(message.trim(), code).not.toBe('');
      expect(message, code).not.toMatch(/This field|The request/);
    }
    expect(issueMessage({ path: 'name', code: 'UNKNOWN_FIELD' }, FIELD.name, d)).toBe(d.productFieldError.UNKNOWN);
    expect(issueMessage({ path: 'name', code: 'SOMETHING_NEW' }, FIELD.name, d)).toBe(d.productFieldError.UNKNOWN);
  });

  it('every dictionary string is non-empty; the notice is byte-for-byte the approved wording', () => {
    for (const section of [d.productForm, d.productFieldError, d.productFieldErrorSpecific]) for (const value of Object.values(section)) expect(value.trim()).not.toBe('');
    expect(d.privacy.notice).toBe(
      'Usamos una cookie estrictamente necesaria para mantener tu sesión y permitir que la aplicación funcione. Esta cookie no se utiliza para publicidad ni seguimiento.',
    );
    expect(d.productForm.addLink).toBe('Añadir producto');
    expect([d.productForm.editLink, d.productForm.correctLink, d.productForm.deleteLink]).toEqual(['Editar', 'Corregir costo original', 'Eliminar']);
  });
});
