/** Author: Roberto Martin — www.getconnection.us */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { effectOf, partsOf, totalsOf, type Preview, type Totals } from '../../../src/app/backup-parts';
import { bringBackup, openBackup } from '../../../src/app/products/backup/model';
import { DecideView } from '../../../src/app/products/backup/OpenBackup';
import BackupPage from '../../../src/app/products/backup/page';
import { getDictionary } from '../../../src/i18n';

/** The copy screen: how a file is split and sent, what each refusal says, and that nothing is replaced without being asked twice. */

const d = getDictionary();
const b = d.backup;
const NONE: Totals = { new: [], same: [], different: [], sameName: [], unconfirmedRates: 0 };
const preview = (over: Partial<Preview> = {}): Preview => ({ ...NONE, plan: 'p', ...over });
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

describe('a large copy', () => {
  const file = (count: number, size = 100) => ({ format: 'sacacuenta-products', version: 1, exportedAt: 'x', products: Array.from({ length: count }, (_, id) => ({ id, name: 'ñ'.repeat(size) })) });

  it('goes in parts that are copies too, with every product once, in order, and none over the limit', () => {
    const whole = file(50);
    expect(partsOf(whole)).toEqual([whole]);
    const parts = partsOf(whole, 2000) as (typeof whole)[];
    expect(parts.length).toBeGreaterThan(5);
    expect(parts.flatMap(({ products }) => products)).toEqual(whole.products);
    for (const part of parts) {
      expect(part).toMatchObject({ format: whole.format, version: 1, exportedAt: 'x' });
      expect(Buffer.byteLength(JSON.stringify(part))).toBeLessThanOrEqual(2000);
    }
  });

  it('one product over the limit goes alone, and what is not a copy goes as it is', () => {
    expect((partsOf(file(3, 2000), 1000) as { products: unknown[] }[]).map(({ products }) => products.length)).toEqual([1, 1, 1]);
    for (const other of [null, [], 'x', { products: 1 }]) expect(partsOf(other, 1)).toEqual([other]);
  });

  it('is added up for the reader', () => {
    const totals = totalsOf([preview({ new: ['a'], unconfirmedRates: 1 }), preview({ new: ['b'], different: ['c'], sameName: ['d'], unconfirmedRates: 2 })]);
    expect(totals).toEqual({ new: ['a', 'b'], same: [], different: ['c'], sameName: ['d'], unconfirmedRates: 3 });
    expect(effectOf(totals, { addSameName: false, replace: false })).toEqual({ add: 2, replace: 0 });
    expect(effectOf(totals, { addSameName: true, replace: true })).toEqual({ add: 3, replace: 1 });
  });
});

describe('opening and bringing', () => {
  it.each([
    ['not JSON', 'hola', null, 'notBackup'],
    ['another JSON', '{}', json({ error: { code: 'VALIDATION_FAILED', details: { fields: [{ path: 'backup.format', code: 'INVALID_FORMAT' }] } } }, 400), 'notBackup'],
    ['a newer version', '{}', json({ error: { code: 'UNSUPPORTED_VERSION' } }, 400), 'version'],
    ['a wrong value', '{}', json({ error: { code: 'VALIDATION_FAILED', details: { fields: [{ path: 'backup.products[0].name', code: 'TOO_LONG' }] } } }, 400), 'invalid'],
    ['too large', '{}', json({ error: { code: 'PAYLOAD_TOO_LARGE' } }, 413), 'notBackup'],
    ['a failure', '{}', json({ error: { code: 'INTERNAL_ERROR' } }, 500), 'error'],
    ['an answer that is not one', '{}', json({ data: { plan: 1 } }), 'error'],
  ])('%s', async (_name, text, answer, kind) => {
    let asked = 0;
    const result = await openBackup(async () => ((asked += 1), answer ?? Promise.reject(new Error('must not ask'))), text);
    expect(result).toEqual({ kind });
    expect(asked).toBe(answer === null ? 0 : 1);
  });

  it('a network failure is an error, and the mark that some editors put at the start is not', async () => {
    expect(await openBackup(async () => Promise.reject(new Error('offline')), '{}')).toEqual({ kind: 'error' });
    expect(await openBackup(async () => json({ data: preview() }), '\uFEFF{}')).toMatchObject({ kind: 'ok' });
  });

  it('each part confirms its own number of products to replace; without choices, nothing is replaced', async () => {
    const parts = [{ backup: 1, preview: preview({ plan: 'a', different: ['x', 'y'] }) }, { backup: 2, preview: preview({ plan: 'b', new: ['z'] }) }];
    const sent: unknown[] = [];
    const fake = async (url: string, init?: RequestInit) => (sent.push([url, JSON.parse(String(init?.body))]), json({ data: {} }));
    expect(await bringBackup(fake, parts, { addSameName: false, replace: true })).toEqual({ kind: 'ok' });
    expect(sent).toEqual([
      ['/api/products/import', { backup: 1, plan: 'a', sameName: 'SKIP', different: 'REPLACE', confirmReplace: 2 }],
      ['/api/products/import', { backup: 2, plan: 'b', sameName: 'SKIP', different: 'REPLACE', confirmReplace: 0 }],
    ]);
    sent.length = 0;
    await bringBackup(fake, parts, { addSameName: true, replace: false });
    expect(sent[0]).toEqual(['/api/products/import', { backup: 1, plan: 'a', sameName: 'ADD', different: 'KEEP', confirmReplace: 0 }]);
  });

  it('stops at the first part that fails and says whether something had been brought', async () => {
    const parts = [1, 2, 3].map((backup) => ({ backup, preview: preview() }));
    const failing = (at: number) => {
      let count = 0;
      return async () => ((count += 1), count === at ? json({ error: { code: 'IMPORT_CHANGED' } }, 409) : json({ data: {} }));
    };
    expect(await bringBackup(failing(1), parts, { addSameName: false, replace: false })).toEqual({ kind: 'changed', partial: false });
    expect(await bringBackup(failing(2), parts, { addSameName: false, replace: false })).toEqual({ kind: 'changed', partial: true });
  });
});

describe('the decision', () => {
  const view = (totals: Partial<Totals>, choices = { addSameName: false, replace: false }, confirmed = false) =>
    renderToStaticMarkup(createElement(DecideView, { totals: { ...NONE, ...totals }, choices, confirmed, dictionary: d, onChange: () => {}, onConfirm: () => {}, onBring: () => {}, onCancel: () => {} }));

  it('only new ones: how many, that the rest is not touched, and one button', () => {
    const html = view({ new: ['a', 'b'], same: ['c'] });
    expect(html).toContain('<button type="button" class="button button--main">Añadir 2 productos</button>');
    expect(html).toContain(b.mineUntouched);
    expect(html).not.toMatch(/type="(radio|checkbox)"/);
    expect(view({ new: ['a'] })).toContain('Añadir 1 producto<');
  });

  it('nothing to add: no button to add', () => {
    const html = view({ same: ['a'] });
    expect(html).toContain(b.nothingToAdd);
    expect(html.match(/<button/g)).toHaveLength(1);
  });

  it('different ones are kept by default; replacing asks for a confirmation with the number before the button works', () => {
    const kept = view({ different: ['a', 'b'], new: ['c'] });
    expect(kept).toMatch(/checked=""\/><span>Dejar los míos como están/);
    expect(kept).toContain('Añadir 1 producto<');
    const asked = view({ different: ['a', 'b'], new: ['c'] }, { addSameName: false, replace: true });
    expect(asked).toContain(b.confirmMany.replace('{0}', '2'));
    expect(asked).toContain('<button type="button" class="button button--solid-danger" disabled="">Añadir 1 y cambiar 2</button>');
    expect(asked).not.toContain(b.mineUntouched);
    expect(view({ different: ['a'] }, { addSameName: false, replace: true }, true)).toContain('<button type="button" class="button button--solid-danger">Cambiar 1 producto</button>');
  });

  it('says which rates lose their origin, and names are text', () => {
    expect(view({ unconfirmedRates: 3 })).toContain(b.unconfirmedMany.replace('{0}', '3'));
    expect(view({ sameName: ['<img src=x>'] })).toContain('<li>&lt;img src=x&gt;</li>');
  });
});

it('the page has both halves and shows no data on the server', () => {
  const html = renderToStaticMarkup(BackupPage());
  expect(html).toContain('<a class="button" href="/api/products/backup" download="">Descargar copia</a>');
  expect(html).toContain('<label class="field__label" for="copia">Archivo de la copia</label>');
  expect(html).not.toContain(b.previewTitle);
});
