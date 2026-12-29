/** Author: Roberto Martin — www.getconnection.us */
import { describe, expect, it } from 'vitest';
import { css, darkTokens, lightTokens } from './css-tokens';

const px = (value: string | undefined): number => {
  const m = /^(\d+(?:\.\d+)?)(px|rem)$/.exec(value ?? '');
  if (!m) throw new Error(`not a px/rem length: ${value}`);
  return m[2] === 'px' ? Number(m[1]) : Number(m[1]) * 16;
};

describe('Design tokens (src/app/globals.css)', () => {
  it('defines color, spacing and typography tokens in the default (light) theme', () => {
    const names = [...lightTokens.keys()];
    expect(names.filter((n) => n.startsWith('--color-')).length).toBeGreaterThanOrEqual(8);
    expect(names.filter((n) => n.startsWith('--space-')).length).toBeGreaterThanOrEqual(4);
    for (const n of ['--font-family-base', '--font-size-base', '--font-size-sm', '--font-size-lg', '--line-height-base', '--font-weight-bold']) {
      expect(lightTokens.get(n), n).toBeTruthy();
    }
  });

  it('ARC-UX-1: the touch-target token is at least 44 px and every navigation/brand/skip link uses it', () => {
    expect(px(lightTokens.get('--touch-target-min'))).toBeGreaterThanOrEqual(44);
    for (const selector of ['.bottom-nav__link', '.app-header__brand', '.skip-link']) {
      const rule = new RegExp(`${selector.replace('.', '\\.')}\\s*\\{([^}]*)\\}`).exec(css);
      expect(rule?.[1], selector).toMatch(/min-height:\s*var\(--touch-target-min\)/);
    }
    expect(/\.bottom-nav__link\s*\{([^}]*)\}/.exec(css)?.[1]).toMatch(/min-width:\s*var\(--touch-target-min\)/);
  });

  it('dark theme comes only from prefers-color-scheme and overrides every color token', () => {
    expect(darkTokens).not.toBeNull();
    const lightColors = [...lightTokens.keys()].filter((n) => n.startsWith('--color-')).sort();
    expect([...darkTokens!.keys()].sort()).toEqual(lightColors);
    for (const [name, value] of darkTokens!) expect(value, name).not.toBe(lightTokens.get(name));
    expect(css).toMatch(/color-scheme:\s*light dark/);
    expect(css).not.toMatch(/data-theme|\.theme-|\[theme/);
  });

  it('every color token is a #rrggbb value and every var() used is defined', () => {
    for (const [name, value] of lightTokens) if (name.startsWith('--color-')) expect(value, name).toMatch(/^#[0-9a-f]{6}$/i);
    for (const [name, value] of darkTokens!) expect(value, name).toMatch(/^#[0-9a-f]{6}$/i);
    for (const m of css.matchAll(/var\((--[a-z0-9-]+)/g)) expect(lightTokens.has(m[1]), m[1]).toBe(true);
  });

  it('ARC-UX-1 structural 320 px safety: border-box sizing, wrapping and no fixed widths wider than 320 px', () => {
    expect(css).toMatch(/\*,\s*\*::before,\s*\*::after\s*\{\s*box-sizing:\s*border-box;/);
    expect(/body\s*\{([^}]*)\}/.exec(css)?.[1]).toMatch(/overflow-wrap:\s*anywhere/);
    expect(css).not.toMatch(/overflow-x:\s*hidden/);
    // A media query is a condition, not a size.
    for (const m of css.replace(/@media[^{]*/g, '').matchAll(/(?<![-a-z])(?:width|min-width)\s*:\s*(\d+(?:\.\d+)?)(px|rem|em)/g)) {
      expect(Number(m[1]) * (m[2] === 'px' ? 1 : 16), m[0]).toBeLessThanOrEqual(320);
    }
  });

  it('adds no CSS-generated copy, no animation and no framework import', () => {
    expect(css).not.toMatch(/(?<![-a-z])content\s*:/);
    expect(css).not.toMatch(/@import|@tailwind|animation|@keyframes/);
  });
});
