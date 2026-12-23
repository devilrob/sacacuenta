/** Author: Roberto Martin — www.getconnection.us */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/** Test helper: reads the real src/app/globals.css and extracts its custom-property tokens per theme. */
export const css = readFileSync(join(__dirname, '../../src/app/globals.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');

function declarations(block: string): Map<string, string> {
  return new Map([...block.matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/g)].map((m) => [m[1], m[2].trim()]));
}

function blockAfter(source: string, openIndex: number): string {
  let depth = 0;
  for (let i = openIndex; i < source.length; i += 1) {
    if (source[i] === '{') depth += 1;
    if (source[i] === '}' && --depth === 0) return source.slice(openIndex + 1, i);
  }
  throw new Error('unbalanced CSS block');
}

const darkMedia = /@media\s*\(\s*prefers-color-scheme\s*:\s*dark\s*\)\s*\{/.exec(css);
const lightRoot = /(^|\})\s*:root\s*\{/.exec(css);

/** Top-level `:root` tokens (the default, light theme). */
export const lightTokens = lightRoot ? declarations(blockAfter(css, lightRoot.index + lightRoot[0].length - 1)) : new Map<string, string>();

/** Tokens of `:root` inside `@media (prefers-color-scheme: dark)`, or null when that block is missing. */
export const darkTokens = darkMedia
  ? (() => {
      const media = blockAfter(css, darkMedia.index + darkMedia[0].length - 1);
      const root = /:root\s*\{/.exec(media);
      return root ? declarations(blockAfter(media, root.index + root[0].length - 1)) : new Map<string, string>();
    })()
  : null;

/** Effective tokens of a theme: dark overrides layered over the light defaults. */
export function themeTokens(theme: 'light' | 'dark'): Map<string, string> {
  return theme === 'light' ? lightTokens : new Map([...lightTokens, ...(darkTokens ?? [])]);
}

/** WCAG 2.1 relative luminance of a #rrggbb color. */
export function luminance(hex: string): number {
  const m = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex);
  if (!m) throw new Error(`not a #rrggbb color: ${hex}`);
  const [r, g, b] = m.slice(1).map((h) => {
    const c = parseInt(h, 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** WCAG 2.1 contrast ratio between two #rrggbb colors. */
export function contrastRatio(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}
