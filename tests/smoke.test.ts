/** Author: Roberto Martin — www.getconnection.us */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import RootLayout, { metadata } from '../src/app/layout';
import Home from '../src/app/page';
import { getDictionary } from '../src/i18n';
import { installMigratedTemplate, newMigratedDataDir } from './identity/support';

installMigratedTemplate();
afterEach(() => vi.unstubAllEnvs());

describe('smoke', () => {
  it('renders the home page: the rates landing with every registered code', async () => {
    vi.stubEnv('DATA_DIR', newMigratedDataDir());
    vi.stubEnv('RATE_PROVIDER', 'mock');
    const d = getDictionary();
    const html = renderToStaticMarkup(await Home());
    expect(html).toContain(`<h1 class="rates__title">${d.rates.title}</h1>`);
    expect(html).toContain(d.rates.intro);
    for (const code of ['USD', 'EUR', 'MLC', 'CAD', 'MXN', 'ZELLE', 'CLA']) expect(html).toContain(`<h2 class="rate-card__code">${code}</h2>`);
    expect(html).not.toContain('En construcción.');
  });

  it('wraps content in a Spanish-language document with the product title', () => {
    const html = renderToStaticMarkup(createElement(RootLayout, null, createElement('p', null, 'x')));
    expect(html).toContain('<html lang="es">');
    expect(metadata.title).toBe('SacaCuenta');
  });
});
