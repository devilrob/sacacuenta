/** Author: Roberto Martin — www.getconnection.us */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import RootLayout, { metadata, viewport } from '../../src/app/layout';
import { getDictionary } from '../../src/i18n';
import PrivacyPage from '../../src/app/privacy/page';
import { AppShell, BottomNav, Empty, EmptyPanel, ErrorState, HeaderNav, isCurrent, Loading, Notice, primaryNavigation, type NoticeProps } from '../../src/ui';

/** The page being looked at. */
const location = vi.hoisted(() => ({ path: '/' as string | null }));
vi.mock('next/navigation', () => ({ usePathname: () => location.path }));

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

  it('server-renders a header with the navigation of a wide screen, one main area with the page content, a footer and the navigation of a phone', () => {
    expect(count(html, /<header[\s>]/g)).toBe(1);
    expect(count(html, /<main[\s>]/g)).toBe(1);
    expect(html).toMatch(/<main id="contenido" class="app-main"><p>CHILD<\/p><\/main>/);
    // Two landmarks with the same links need two names; the styles show only one of them.
    expect([...html.matchAll(/<nav class="([^"]+)" aria-label="([^"]+)">/g)].map((m) => [m[1], m[2]])).toEqual([
      ['header-nav', d.navigation.label],
      ['bottom-nav', d.navigation.labelMobile],
    ]);
    expect(d.navigation.label).not.toBe(d.navigation.labelMobile);
    const order = ['<header', '<nav class="header-nav"', '</header>', '<main', '</main>', '<footer', '<nav class="bottom-nav"'].map((part) => html.indexOf(part));
    expect(order).toEqual([...order].sort((x, y) => x - y));
  });

  const linksOf = (nav: string) => [...nav.matchAll(/<a class="[^"]+" (?:aria-current="page" )?href="([^"]+)">([\s\S]*?)<\/a>/g)].map((m) => [m[1], (m[2] as string).replace(/<[^>]*>/g, '')]);

  it('both navigations have the same destinations, each a native link with dictionary copy', () => {
    const hrefs = primaryNavigation.map((item) => item.href);
    expect(hrefs).toEqual(['/', '/products', '/rates']);
    expect(linksOf(render(createElement(HeaderNav)))).toEqual([['/', d.navigation.calculator], ['/products', d.navigation.products], ['/rates', d.navigation.rates]]);
    expect(linksOf(render(createElement(BottomNav)))).toEqual([['/', d.navigationShort.calculator], ['/products', d.navigationShort.products], ['/rates', d.navigationShort.rates]]);
    expect(d.navigation.products).toBe('Mis productos');
  });

  it('navigation targets only pages that exist, and nothing announces a feature of a later release', () => {
    for (const { href } of primaryNavigation) expect(existsSync(join(__dirname, `../../src/app${href === '/' ? '' : href}/page.tsx`)), href).toBe(true);
    expect(html).toContain(`<a class="app-footer__link" href="/privacy">${d.navigation.privacy}</a>`);
    expect(existsSync(join(__dirname, '../../src/app/privacy/page.tsx'))).toBe(true);
    expect(html).not.toMatch(/>Cuenta<|iniciar sesi|registr|exportar/i);
  });

  it.each([
    ['/', '/'],
    ['/calculator', '/'],
    ['/products', '/products'],
    ['/products/new', '/products'],
    ['/products/0b7c/edit/correct', '/products'],
    ['/rates', '/rates'],
    ['/privacy', null],
    ['/productsx', null],
    ['/admin/rates', null],
    [null, null],
  ])('on %s the marked item is %s, once in each navigation', (path, expected) => {
    location.path = path;
    const markup = render(createElement(AppShell, null, null));
    location.path = '/';
    const marked = [...markup.matchAll(/<a class="(?:header|bottom)-nav__link" aria-current="page" href="([^"]+)">/g)].map((m) => m[1]);
    expect(marked).toEqual(expected === null ? [] : [expected, expected]);
    expect(count(markup, /aria-current/g)).toBe(marked.length);
    expect(primaryNavigation.filter((item) => isCurrent(item, path)).map((item) => item.href)).toEqual(expected === null ? [] : [expected]);
  });

  it('the exact privacy notice has its own page, one link away from every page; informational only', () => {
    const page = render(createElement(PrivacyPage));
    expect(page).toContain(`<h1 class="page-title">${d.privacy.title}</h1>`);
    expect(page).toContain(`<p>${d.privacy.notice}</p>`);
    for (const markup of [page, html]) expect(markup).not.toMatch(/<(button|form|input|select|script|iframe)[\s>]/);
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
    expect(html).toContain('href="/privacy"');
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
    expect(render(createElement(Empty, { message: d.navigation.rates }))).toContain(`>${d.navigation.rates}</p>`);
    expect(render(createElement(Loading, { message: d.navigation.rates }))).toContain(`>${d.navigation.rates}</p>`);
    expect(render(createElement(ErrorState, { message: d.navigation.rates }))).toContain(`>${d.navigation.rates}</p>`);
  });

  it('EmptyPanel says what the page is for and gives the one next step', () => {
    const html = render(createElement(EmptyPanel, { icon: 'products', title: d.products.empty, text: d.products.emptyText, href: '/products/new', action: d.productForm.addLink }));
    expect(visibleTextSegments(html)).toEqual([d.products.empty, d.products.emptyText, d.productForm.addLink]);
    expect(count(html, /<a /g)).toBe(1);
    expect(html).toMatch(/<svg[^>]*aria-hidden="true"/);
  });

  it('Notice is generic: any labelled content, no controls', () => {
    const html = render(createElement(Notice, { label: d.privacy.title, id: 'n1' } as NoticeProps, d.states.empty));
    expect(html).toBe(`<aside id="n1" class="notice" aria-label="${d.privacy.title}"><p class="notice__message">${d.states.empty}</p></aside>`);
  });
});
