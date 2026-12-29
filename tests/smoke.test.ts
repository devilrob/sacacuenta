/** Author: Roberto Martin — www.getconnection.us */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import RootLayout, { metadata } from '../src/app/layout';
import Home from '../src/app/page';
import Rates from '../src/app/rates/page';
import { getDictionary } from '../src/i18n';
import { installMigratedTemplate, newMigratedDataDir } from './identity/support';

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: () => undefined }), usePathname: () => '/' }));
installMigratedTemplate();
afterEach(() => vi.unstubAllEnvs());

describe('smoke', () => {
  it('renders the home page: the calculator', async () => {
    vi.stubEnv('DATA_DIR', newMigratedDataDir());
    vi.stubEnv('RATE_PROVIDER', 'mock');
    const d = getDictionary();
    const html = renderToStaticMarkup(await Home());
    expect(html).toContain(`<h1 class="page-title">${d.calculator.title}</h1>`);
    expect(html).toContain(d.calculator.intro);
  });

  it('renders the rates page with every registered code', async () => {
    vi.stubEnv('DATA_DIR', newMigratedDataDir());
    vi.stubEnv('RATE_PROVIDER', 'mock');
    const d = getDictionary();
    const html = renderToStaticMarkup(await Rates());
    expect(html).toContain(`<h1 class="page-title">${d.rates.title}</h1>`);
    expect(html).toContain(d.rates.intro);
    for (const code of ['USD', 'EUR', 'MLC', 'CAD', 'MXN', 'ZELLE', 'CLA']) expect(html).toContain(`class="rate-card" data-code="${code}"`);
    expect(html).not.toContain('En construcción.');
  });

  it('wraps content in a Spanish-language document with the product title', () => {
    const html = renderToStaticMarkup(createElement(RootLayout, null, createElement('p', null, 'x')));
    expect(html).toContain('<html lang="es">');
    expect(metadata.title).toBe('SacaCuenta');
  });
});
