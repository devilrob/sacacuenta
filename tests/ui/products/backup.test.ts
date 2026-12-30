/** Author: Roberto Martin — www.getconnection.us */
import { gunzipSync } from 'node:zlib';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { effectOf, packed, type Preview } from '../../../src/app/backup-copy';
import { bringBackup, openBackup } from '../../../src/app/products/backup/model';
import { DecideView } from '../../../src/app/products/backup/OpenBackup';
import BackupPage from '../../../src/app/products/backup/page';
import { getDictionary } from '../../../src/i18n';

/** The copy screen: how a file is sent, always whole, what each refusal says, and that nothing is replaced without being asked twice. */

const d = getDictionary();
const b = d.backup;
const NONE: Preview = { plan: 'p', new: [], same: [], different: [], sameName: [], unconfirmedRates: 0 };
const preview = (over: Partial<Preview> = {}): Preview => ({ ...NONE, ...over });
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

afterEach(() => vi.unstubAllGlobals());

describe('a large copy', () => {
  it('is compressed when it is worth it and the browser can', async () => {
    expect(await packed('{}')).toEqual({ body: '{}', headers: {} });
    const large = JSON.stringify('ñ'.repeat(60_000)); // in bytes, not in characters
    const sent = await packed(large);
    expect(sent.headers).toEqual({ 'content-encoding': 'gzip' });
    expect(gunzipSync(await (sent.body as Blob).bytes()).toString()).toBe(large);
    vi.stubGlobal('CompressionStream', undefined);
    expect(await packed(large)).toEqual({ body: large, headers: {} });
  });

  it('goes in parts, one after another, and is asked about by its name; the first refusal ends it', async () => {
    const file = { format: 'x', products: Array.from({ length: 30 }, (_, id) => ({ id, purchases: [], additionalCosts: [], notes: 'n'.repeat(90_000) })) };
    vi.stubGlobal('CompressionStream', undefined);
    const sent: [string, Record<string, unknown>][] = [];
    const fake = (failAt?: number) => async (url: string, init?: RequestInit) => {
      sent.push([url, JSON.parse(String(init?.body)) as Record<string, unknown>]);
      if (sent.length === failAt) return json({ error: { code: 'VALIDATION_FAILED', details: { fields: [] } } }, 400);
      return json({ data: url.endsWith('/parts') ? { upload: 'name' } : preview() });
    };
    expect(await openBackup(fake(), JSON.stringify(file))).toEqual({ kind: 'ok', opened: { source: { upload: 'name' }, preview: preview() } });
    expect(sent.map(([, { transfer }]) => transfer !== undefined)).toEqual([true, false, false, false, false]);
    expect(sent[0]?.[1]['transfer']).toEqual({ parts: 4, products: 30, bytes: expect.any(Number), sha256: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect(sent.map(([url, { upload, position }]) => [url, upload, position])).toEqual([
      ['/api/products/import/parts', null, 0],
      ['/api/products/import/parts', 'name', 1],
      ['/api/products/import/parts', 'name', 2],
      ['/api/products/import/parts', 'name', 3],
      ['/api/products/import/preview', 'name', undefined],
    ]);
    sent.length = 0;
    expect(await openBackup(fake(2), JSON.stringify(file))).toEqual({ kind: 'invalid' });
    expect(sent).toHaveLength(2);
    // The connection breaks while the parts go.
    expect(await openBackup(async () => Promise.reject(new Error('offline')), JSON.stringify(file))).toEqual({ kind: 'interrupted' });
    // Over HTTP on a private network the browser has no `crypto.subtle`: the first request announces the same.
    const announced = sent[0]?.[1]['transfer'];
    sent.length = 0;
    vi.stubGlobal('crypto', {});
    await openBackup(fake(), JSON.stringify(file));
    expect(sent[0]?.[1]['transfer']).toEqual(announced);
    expect(announced).toMatchObject({ sha256: expect.stringMatching(/^[0-9a-f]{64}$/) });
  });

  it('counts what the choices do', () => {
    const all = preview({ new: ['a', 'b'], different: ['c'], sameName: ['d'] });
    expect(effectOf(all, { addSameName: false, replace: false })).toEqual({ add: 2, replace: 0 });
    expect(effectOf(all, { addSameName: true, replace: true })).toEqual({ add: 3, replace: 1 });
  });
});

describe('opening and bringing', () => {
  it.each([
    ['not JSON', 'hola', null, 'notBackup'],
    ['another JSON', '{}', json({ error: { code: 'VALIDATION_FAILED', details: { fields: [{ path: 'backup.format', code: 'INVALID_FORMAT' }] } } }, 400), 'notBackup'],
    ['a newer version', '{}', json({ error: { code: 'UNSUPPORTED_VERSION' } }, 400), 'version'],
    ['a wrong value', '{}', json({ error: { code: 'VALIDATION_FAILED', details: { fields: [{ path: 'backup.products[0].name', code: 'TOO_LONG' }] } } }, 400), 'invalid'],
    ['too large', '{}', json({ error: { code: 'PAYLOAD_TOO_LARGE' } }, 413), 'invalid'],
    ['too large for the proxy, which answers with a page', '{}', new Response('<html>', { status: 413 }), 'invalid'],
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

  it('is one request, that confirms the number of products to replace; without choices, nothing is replaced', async () => {
    const opened = { source: { backup: 1 }, preview: preview({ plan: 'a', different: ['x', 'y'], new: ['z'] }) };
    const sent: unknown[] = [];
    const fake = async (url: string, init?: RequestInit) => (sent.push([url, JSON.parse(String(init?.body))]), json({ data: {} }));
    expect(await bringBackup(fake, opened, { addSameName: false, replace: true })).toEqual({ kind: 'ok' });
    expect(await bringBackup(fake, opened, { addSameName: true, replace: false })).toEqual({ kind: 'ok' });
    expect(sent).toEqual([
      ['/api/products/import', { backup: 1, plan: 'a', sameName: 'SKIP', different: 'REPLACE', confirmReplace: 2 }],
      ['/api/products/import', { backup: 1, plan: 'a', sameName: 'ADD', different: 'KEEP', confirmReplace: 0 }],
    ]);
  });

  it('an import without an answer is not taken for one that failed', async () => {
    const opened = { source: { backup: 1 }, preview: preview() };
    const safe = { addSameName: false, replace: false };
    expect(await bringBackup(async () => json({ error: { code: 'IMPORT_CHANGED' } }, 409), opened, safe)).toEqual({ kind: 'changed' });
    for (const [code, kind] of [['UPLOAD_INTERRUPTED', 'interrupted'], ['UPLOAD_USED', 'lost']] as const) expect(await bringBackup(async () => json({ error: { code } }, 409), opened, safe)).toEqual({ kind });
    expect(await bringBackup(async () => json({ error: { code: 'INTERNAL_ERROR' } }, 500), opened, safe)).toEqual({ kind: 'error' });
    for (const none of [async () => Promise.reject(new Error('offline')), async () => new Response('<html>', { status: 504 })]) expect(await bringBackup(none, opened, safe)).toEqual({ kind: 'lost' });
  });
});

describe('the decision', () => {
  const view = (over: Partial<Preview>, choices = { addSameName: false, replace: false }, confirmed = false) =>
    renderToStaticMarkup(createElement(DecideView, { preview: preview(over), choices, confirmed, dictionary: d, onChange: () => {}, onConfirm: () => {}, onBring: () => {}, onCancel: () => {} }));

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
