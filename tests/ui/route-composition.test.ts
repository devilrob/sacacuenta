/** Author: Roberto Martin — www.getconnection.us */
import { createElement, type ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import RootLayout from '../../src/app/layout';
import Home from '../../src/app/page';
import Rates from '../../src/app/rates/page';
import { getDictionary } from '../../src/i18n';
import { installMigratedTemplate, newMigratedDataDir } from '../identity/support';

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: () => undefined }), usePathname: () => '/' }));
installMigratedTemplate();
afterEach(() => vi.unstubAllEnvs());

const d = getDictionary();
const count = (html: string, pattern: RegExp) => (html.match(pattern) ?? []).length;
const renderRoute = async (page: () => ReactElement | Promise<ReactElement>) => renderToStaticMarkup(createElement(RootLayout, null, await page()));

/** Main-landmark facts of a composed document: how many `<main>` open, and the markup inside the first one. */
function mainLandmarks(html: string) {
  const open = html.indexOf('<main');
  const close = html.lastIndexOf('</main>');
  return { opening: count(html, /<main[\s>]/g), closing: count(html, /<\/main>/g), first: html.slice(open, html.indexOf('>', open) + 1), inner: html.slice(html.indexOf('>', open) + 1, close) };
}

describe('Real / route composition (ARC-UX-1)', () => {
  let html = '';
  let main: ReturnType<typeof mainLandmarks>;
  beforeAll(async () => {
    vi.stubEnv('DATA_DIR', newMigratedDataDir());
    vi.stubEnv('RATE_PROVIDER', 'mock');
    html = await renderRoute(Home);
    main = mainLandmarks(html);
  });

  it('the root layout around the real / page has exactly one main landmark, owned by the shell', () => {
    expect(main.opening).toBe(1);
    expect(main.closing).toBe(1);
    expect(main.first).toBe('<main id="contenido" class="app-main">');
    expect(main.inner).not.toMatch(/<main[\s>]/);
    expect(count(html, /id="contenido"/g)).toBe(1);
  });

  it('the page content (the calculator) composes directly inside the shell main', () => {
    expect(main.inner.startsWith(`<section><h1 class="page-title">${d.calculator.title}</h1>`)).toBe(true);
    expect(main.inner.endsWith('</section>')).toBe(true);
    expect(count(html, /<h1[\s>]/g)).toBe(1);
  });

  it('so does the rates page, with every quotable code', async () => {
    const rates = mainLandmarks(await renderRoute(Rates));
    expect(rates.opening).toBe(1);
    expect(rates.inner).toContain(`<h1 class="page-title">${d.rates.title}</h1>`);
    expect(count(rates.inner, /class="rate-card" data-code=/g)).toBe(7);
  });

  it('positive control: a page that brings its own main is detected as a nested main landmark', async () => {
    const legacy = () => createElement('main', null, createElement('h1', null, 'SacaCuenta'), createElement('p', null, 'En construcción.'));
    const nested = mainLandmarks(await renderRoute(legacy));
    expect(nested.opening).toBe(2);
    expect(nested.inner).toMatch(/<main[\s>]/);
  });
});
