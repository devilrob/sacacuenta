/** Author: Roberto Martin — www.getconnection.us */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import RootLayout, { metadata, viewport } from '../../src/app/layout';
import { getDictionary } from '../../src/i18n';
import { AppShell, BottomNav, Empty, ErrorState, Loading, Notice, primaryNavigation, type NoticeProps } from '../../src/ui';

const d = getDictionary();
const render = (element: Parameters<typeof renderToStaticMarkup>[0]) => renderToStaticMarkup(element);
const count = (html: string, pattern: RegExp) => (html.match(pattern) ?? []).length;

/** Text content of server markup (tags removed, entities decoded, whitespace collapsed). */
function visibleTextSegments(html: string): string[] {
  return html
    .split(/<[^>]*>/)
    .map((s) => s.replace(/&amp;/g, '&').replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/\s+/g, ' ').trim())
    .filter((s) => s !== '');
}

describe('App shell (ARC-UX-1, ARC-UX-3)', () => {
  const html = render(createElement(AppShell, null, createElement('p', null, 'CHILD')));

  it('server-renders a header, one main area with the page content, and a bottom navigation', () => {
    expect(count(html, /<header[\s>]/g)).toBe(1);
    expect(count(html, /<main[\s>]/g)).toBe(1);
    expect(html).toMatch(/<main id="contenido" class="app-main"><p>CHILD<\/p><\/main>/);
    expect(count(html, /<nav[\s>]/g)).toBe(1);
    expect(html).toContain(`<nav class="bottom-nav" aria-label="${d.navigation.label}">`);
    expect(html.indexOf('<header')).toBeLessThan(html.indexOf('<main'));
    expect(html.indexOf('</main>')).toBeLessThan(html.indexOf('<nav'));
  });

  it('bottom navigation has at least two destinations, each a native link with dictionary copy', () => {
    const nav = render(createElement(BottomNav));
    const links = [...nav.matchAll(/<a class="bottom-nav__link" href="([^"]+)">([^<]+)<\/a>/g)];
    expect(links.length).toBeGreaterThanOrEqual(2);
    expect(links.map((m) => m[1])).toEqual(primaryNavigation.map((item) => item.href));
    expect(links.map((m) => m[2])).toEqual([d.navigation.home, d.navigation.calculator, d.navigation.products, d.navigation.privacy]);
    expect(d.navigation.calculator).toBe('Calculadora');
    expect(d.navigation.products).toBe('Productos');
  });

  it('navigation targets only existing destinations: the home route, the calculator route, the products route and the in-shell privacy notice', () => {
    expect(primaryNavigation.map((item) => item.href)).toEqual(['/', '/calculator', '/products', '#aviso-privacidad']);
    expect(existsSync(join(__dirname, '../../src/app/calculator/page.tsx'))).toBe(true);
    expect(existsSync(join(__dirname, '../../src/app/products/page.tsx'))).toBe(true);
    expect(html).toContain('<aside id="aviso-privacidad"');
  });

  it('Shows the exact privacy notice, informational only (no buttons, forms or scripts)', () => {
    expect(html).toContain(`<aside id="aviso-privacidad" class="notice" aria-label="${d.privacy.label}"><p class="notice__message">${d.privacy.notice}</p></aside>`);
    expect(html).not.toMatch(/<(button|form|input|select|script|iframe)[\s>]/);
  });

  it('provides a skip link to the main content', () => {
    expect(html).toContain(`<a class="skip-link" href="#contenido">${d.app.skipToContent}</a>`);
  });

  it('every visible shell text is dictionary copy (no hard-coded UI strings)', () => {
    const dictionaryValues = new Set(Object.values(d).flatMap((section) => Object.values(section)));
    for (const text of visibleTextSegments(html).filter((t) => t !== 'CHILD')) expect(dictionaryValues).toContain(text);
  });
});

describe('Root layout', () => {
  it('ARC-UX-3: server-renders the Spanish document with the shell around the page, needing no request data', () => {
    const html = render(createElement(RootLayout, null, createElement('p', null, 'PAGE')));
    expect(html).toContain('<html lang="es">');
    expect(html).toContain('<body><div class="app-shell">');
    expect(html).toContain('<main id="contenido" class="app-main"><p>PAGE</p></main>');
    expect(html).toContain(d.privacy.notice);
  });

  it('takes the document title from the dictionary and declares a mobile viewport with both color schemes', () => {
    expect(metadata.title).toBe(d.app.name);
    expect(viewport).toEqual({ width: 'device-width', initialScale: 1, colorScheme: 'light dark' });
  });
});

describe('Shared states and notice', () => {
  it('Loading renders dictionary copy in a polite status region', () => {
    expect(render(createElement(Loading))).toBe(`<div class="ui-state ui-state--loading" role="status"><p class="ui-state__message">${d.states.loading}</p></div>`);
  });

  it('Empty renders dictionary copy', () => {
    expect(render(createElement(Empty))).toBe(`<div class="ui-state ui-state--empty"><p class="ui-state__message">${d.states.empty}</p></div>`);
  });

  it('ErrorState renders the safe dictionary message as an alert and has no way to render exception detail', () => {
    expect(render(createElement(ErrorState))).toBe(`<div class="ui-state ui-state--error" role="alert"><p class="ui-state__message">${d.states.error}</p></div>`);
    const withError = render(createElement(ErrorState, { error: new Error('SECRET-STACK-CANARY') } as never));
    expect(withError).not.toContain('SECRET-STACK-CANARY');
  });

  it('states accept a caller-supplied message (for later feature copy from src/i18n)', () => {
    expect(render(createElement(Empty, { message: d.navigation.home }))).toContain(`>${d.navigation.home}</p>`);
    expect(render(createElement(Loading, { message: d.navigation.home }))).toContain(`>${d.navigation.home}</p>`);
    expect(render(createElement(ErrorState, { message: d.navigation.home }))).toContain(`>${d.navigation.home}</p>`);
  });

  it('Notice is generic: any labelled content, no controls', () => {
    const html = render(createElement(Notice, { label: d.privacy.label, id: 'n1' } as NoticeProps, d.states.empty));
    expect(html).toBe(`<aside id="n1" class="notice" aria-label="${d.privacy.label}"><p class="notice__message">${d.states.empty}</p></aside>`);
  });
});
