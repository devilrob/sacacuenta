/** Author: Roberto Martin — www.getconnection.us */
import { describe, expect, it } from 'vitest';
import { contrastRatio, css, themeTokens } from './css-tokens';

/**
 * Text pairs (foreground on background) the styles actually use; WCAG 2.1 AA text contrast >= 4.5:1
 * Non-text pairs (borders, focus ring) are held to WCAG 1.4.11's 3:1.
 */
const TEXT_PAIRS: ReadonlyArray<readonly [string, string]> = [
  ['--color-text', '--color-bg'],
  ['--color-text', '--color-surface'],
  ['--color-text-muted', '--color-bg'],
  ['--color-text-muted', '--color-surface'],
  ['--color-accent', '--color-bg'],
  ['--color-accent', '--color-surface'],
  ['--color-on-accent', '--color-accent'],
  ['--color-danger', '--color-surface'],
  ['--color-info-text', '--color-info-bg'],
  ['--color-link', '--color-bg'],
  ['--color-link', '--color-surface'],
  ['--color-link', '--color-accent-soft'],
  ['--color-text', '--color-accent-soft'],
  ['--color-text', '--color-sunken'],
  ['--color-link', '--color-sunken'],
  ['--color-text-muted', '--color-sunken'],
  ['--color-danger', '--color-bg'],
  ['--color-danger', '--color-danger-soft'],
  ['--color-on-accent', '--color-danger'],
];
const NON_TEXT_PAIRS: ReadonlyArray<readonly [string, string]> = [
  ['--color-border', '--color-surface'],
  ['--color-focus', '--color-bg'],
  ['--color-focus', '--color-surface'],
  ['--color-focus', '--color-sunken'],
  ['--color-border', '--color-bg'],
  ['--color-accent', '--color-accent-soft'],
];
/** Hairlines that only separate: nothing is lost without them, so 1.4.11 does not apply. They never outline a control. */
const DECORATIVE = '--color-line';

describe('Color contrast (ARC-UX-1, WCAG 2.1 AA), computed from the real globals.css tokens', () => {
  for (const theme of ['light', 'dark'] as const) {
    const tokens = themeTokens(theme);
    const value = (name: string) => {
      const v = tokens.get(name);
      if (!v) throw new Error(`${theme}: missing ${name}`);
      return v;
    };

    it(`${theme}: every text pair meets 4.5:1`, () => {
      for (const [fg, bg] of TEXT_PAIRS) expect(contrastRatio(value(fg), value(bg)), `${theme} ${fg} on ${bg}`).toBeGreaterThanOrEqual(4.5);
    });

    it(`${theme}: borders and the focus ring meet 3:1`, () => {
      for (const [fg, bg] of NON_TEXT_PAIRS) expect(contrastRatio(value(fg), value(bg)), `${theme} ${fg} on ${bg}`).toBeGreaterThanOrEqual(3);
    });
  }

  it('the pair list covers every text color and background the stylesheet uses', () => {
    const foregrounds = new Set(TEXT_PAIRS.map(([fg]) => fg));
    const backgrounds = new Set(TEXT_PAIRS.map(([, bg]) => bg));
    for (const m of css.matchAll(/(?<![-a-z])color:\s*var\((--[a-z0-9-]+)\)/g)) expect(foregrounds, m[1]).toContain(m[1]);
    for (const m of css.matchAll(/background-color:\s*var\((--[a-z0-9-]+)\)/g)) expect(backgrounds, m[1]).toContain(m[1]);
  });

  it('the decorative hairline is never the outline of a control', () => {
    for (const [, selector, body] of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
      if (body.includes(`var(${DECORATIVE})`) && body.includes('border')) expect(selector.trim(), selector).not.toMatch(/input|button|choice\b/);
    }
  });

  it('the contrast function matches known WCAG reference values', () => {
    expect(contrastRatio('#000000', '#ffffff')).toBeCloseTo(21, 5);
    expect(contrastRatio('#ffffff', '#ffffff')).toBeCloseTo(1, 5);
    expect(contrastRatio('#767676', '#ffffff')).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio('#777777', '#ffffff')).toBeLessThan(4.5);
  });
});
