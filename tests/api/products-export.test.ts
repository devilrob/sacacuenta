/** Author: Roberto Martin — www.getconnection.us */
import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { getDictionary } from '../../src/i18n';
import { productsCsv, type CsvLabels, type ExportedProduct } from '../../src/server/inventory/export-csv';
import type { ApiRate } from '../../src/server/rates/http';

/** The CSV report: what a spreadsheet reads in it, the text it must not run, and the rates it has to explain. Rates are TEST DATA. */

const d = getDictionary();
const labels: CsvLabels = { ...d.productCsv, column: d.productCsvColumn, source: d.productCsvSource, basis: d.productBasis, method: d.calculatorMarginMode, status: d.rateStatus, attribution: 'Fuente: elTOQUE · Tasas referenciales' };
const rate = (code: string, over: Partial<ApiRate> = {}): ApiRate => ({ code, cupPerUnit: '500.00', status: 'FRESH', ageSeconds: 60, freshness: 'FRESH', observedAt: '2030-01-15T12:00:00.000Z', source: 'eltoque', isMock: false, isFallback: false, calculation: null, notPublished: false, ...over });

type Over = Partial<Omit<ExportedProduct, 'valuation'>> & { historical?: Partial<ExportedProduct['valuation']['historical']>; current?: Partial<ExportedProduct['valuation']['current']> };
const product = ({ historical = {}, current = {}, ...over }: Over = {}): ExportedProduct => ({
  name: 'Café',
  notes: null,
  quantityOnHand: 3,
  marginMode: 'MARKUP_ON_COST',
  marginPercent: '30',
  additionalCosts: [],
  ...over,
  valuation: {
    historical: { purchaseAmount: '2.5', purchaseCurrency: 'USD', amountBasis: 'PER_UNIT', quantityPurchased: 4, purchasedAt: '2030-01-10', rateSnapshot: null, purchase: 1, revision: 1, historicalBasisCup: null, ...historical },
    current: { status: 'OK', rates: [rate('USD')], unitCostCup: '333.333333333333', suggestedPrice: { price: '433', marginCup: '99.666666666667' }, ...current },
  },
});

/** A plain RFC 4180 reader; `separator` is the one the spreadsheet decided to use. */
function read(csv: string, separator = ','): string[][] {
  const lines: string[][] = [[]];
  let cell = '';
  let quoted = false;
  const body = csv.replace(/^\uFEFF/, '');
  for (let at = 0; at < body.length; at += 1) {
    const char = body[at] as string;
    if (quoted) {
      if (char !== '"') cell += char;
      else if (body[at + 1] === '"') {
        cell += '"';
        at += 1;
      } else quoted = false;
    } else if (char === '"' && cell === '') quoted = true;
    else if (char === separator || char === '\n') {
      lines.at(-1)!.push(cell.replace(/\r$/, ''));
      cell = '';
      if (char === '\n') lines.push([]);
    } else cell += char;
  }
  return lines.slice(0, -1);
}
function table(products: readonly ExportedProduct[], rates: readonly ApiRate[] = [], currency: string | null = null) {
  const [headers = [], ...rows] = read(productsCsv(products, rates, currency, labels));
  const keys = new Map(Object.entries(d.productCsvColumn).map(([key, label]) => [label, key]));
  return rows.map((cells) => Object.fromEntries(cells.map((cell, index) => [keys.get(headers[index] as string), cell])));
}

describe('figures', () => {
  it('are the ones of the engine, with every digit, and the totals come from them', () => {
    expect(table([product()])[0]).toMatchObject({ name: 'Café', quantity: '3', purchaseAmount: '2.5', unitCost: '333.333333333333', price: '433', unitProfit: '99.666666666667', marginPercent: '30', stockCost: '999.999999999999', stockSale: '1299', stockProfit: '299.000000000001', state: d.productCsv.priced });
  });

  it('the file: UTF-8 mark, CRLF, the same number of cells on every line and nothing after the products but the source', () => {
    const csv = productsCsv([product(), product({ name: 'Té' })], [], null, labels);
    expect(csv.startsWith('\uFEFF"Producto",')).toBe(true);
    expect(csv.replaceAll('\r\n', '')).not.toMatch(/[\r\n]/);
    const lines = read(csv);
    expect(lines.slice(0, 3).map((line) => line.length)).toEqual([25, 25, 25]);
    expect(lines.slice(3)).toEqual([[''], ['Fuente: elTOQUE · Tasas referenciales']]);
    expect(read(productsCsv([], [], null, labels))).toHaveLength(1);
  });

  it('prices in the chosen currency, from the price in CUP, with the rate behind them', () => {
    const [row] = table([product()], [rate('EUR', { cupPerUnit: '600', status: 'STALE', source: 'manual' })], 'EUR');
    expect(row).toMatchObject({ chosen: 'EUR', chosenPrice: '0.721666666667', chosenSale: '2.165', chosenRate: '600', chosenSource: 'Tasa manual', chosenState: 'Desactualizada', chosenDate: '2030-01-15T12:00:00.000Z', price: '433' });
    expect(table([product()], [], 'CUP')[0]).not.toHaveProperty('chosen');
  });

  it.each([
    ['none at all', undefined, '', ''],
    ['expired', rate('EUR', { status: 'EXPIRED' }), '500.00', 'elTOQUE'],
    ['without a value', rate('EUR', { status: 'UNAVAILABLE', cupPerUnit: null, source: null, observedAt: null }), '', ''],
  ])('a chosen currency without a usable rate (%s) has no price and says so', (_name, found, chosenRate, chosenSource) => {
    const [row] = table([product()], found === undefined ? [] : [found], 'EUR');
    expect(row).toMatchObject({ chosen: 'EUR', chosenPrice: '', chosenSale: '', chosenRate, chosenSource, chosenState: d.rateStatus[found?.status ?? 'UNAVAILABLE'] });
  });
});

describe('rates', () => {
  it('each purchase says the origin of its rate, and an unknown one stays unknown', () => {
    const origin = (source: string, isMock = false, observedAt?: string) => table([product({ historical: { rateSnapshot: { cupPerUnit: '410.50', source, isMock, ...(observedAt === undefined ? {} : { observedAt }) } } })])[0];
    expect(origin('eltoque', false, '2030-01-10T10:00:00.000Z')).toMatchObject({ purchaseRate: '410.50', purchaseRateSource: 'elTOQUE', purchaseRateDate: '2030-01-10T10:00:00.000Z' });
    expect(origin('eltoque', true)).toMatchObject({ purchaseRateSource: 'Datos de prueba' });
    expect(origin('manual')).toMatchObject({ purchaseRateSource: 'Tasa manual' });
    expect(origin('personal')).toMatchObject({ purchaseRateSource: 'Tasa personal' });
    expect(origin('user')).toMatchObject({ purchaseRateSource: 'Tasa registrada en la compra', purchaseRateDate: '' });
    expect(table([product()])[0]).toMatchObject({ purchaseRate: '', purchaseRateSource: d.productCsv.noPurchaseRate });
    expect(table([product({ historical: { purchaseCurrency: 'CUP' } })])[0]).toMatchObject({ purchaseRate: '', purchaseRateSource: '' });
  });

  it('a product without a price today has empty figures, never zeros, and names the rate', () => {
    const without = (status: string, found: ApiRate) => table([product({ current: { status, rates: [found], unitCostCup: undefined, suggestedPrice: undefined } })])[0];
    expect(without('RATES_UNAVAILABLE', rate('MXN', { status: 'UNAVAILABLE', cupPerUnit: null, source: null }))).toMatchObject({ state: 'Sin precio: falta la tasa de MXN', rates: 'MXN - · No disponible', unitCost: '', price: '', stockCost: '', stockSale: '', stockProfit: '' });
    expect(without('RATES_EXPIRED', rate('CAD', { status: 'EXPIRED' }))).toMatchObject({ state: 'Sin precio: venció la tasa de CAD', rates: 'CAD 500.00 · elTOQUE · Vencida' });
    expect(table([product({ current: { status: 'PRICE_NOT_POSITIVE', unitCostCup: undefined, suggestedPrice: undefined } })])[0]).toMatchObject({ state: d.productCsv.notPositive });
  });

  it('elTOQUE is named only when one of its rates is there', () => {
    const own = product({ current: { rates: [] }, historical: { rateSnapshot: { cupPerUnit: '1', source: 'user', isMock: false } } });
    expect(productsCsv([own], [], null, labels)).not.toContain('elTOQUE');
    expect(productsCsv([own], [rate('EUR')], 'EUR', labels)).toContain('Fuente: elTOQUE');
  });
});

describe('text that a spreadsheet could run', () => {
  const RUNS = /^\s*[=+\-@＝＋－＠]/;
  it.each(['=1+1', '+1', '-1', '@SUM(A1)', '\t=1', '\r=1', '  =1', '＝1+1', '＋1', 'a;=HYPERLINK("http://x")', 'a,=1', 'a\n=1', 'a\t@x', '"=1', 'a";=1;"', '=cmd|\' /C calc\'!A0'])('%j starts no cell, whichever separator is used, in any text field', (bad) => {
    const row = product({ name: bad, notes: bad, additionalCosts: [{ label: bad, amount: '1', currency: 'CUP', basis: 'PER_LOT', removedAt: null }], current: { rates: [], unitCostCup: '10', suggestedPrice: { price: '9', marginCup: '-1' } } });
    const csv = productsCsv([row], [], null, labels);
    for (const separator of [',', ';', '\t']) {
      const cells = read(csv, separator).flat();
      // Only the loss of this product, a number, may start with a sign.
      if (separator === ',') expect(cells.filter((cell) => RUNS.test(cell))).toEqual(['-1', '-3']);
      else for (const cell of cells) expect(cell).not.toMatch(RUNS);
    }
    // Nothing is lost: without the apostrophes it is what the reader wrote.
    expect(table([row])[0]!['name']!.replaceAll("'", '')).toBe(bad.replaceAll("'", ''));
  });

  it('ordinary text is not touched', () => {
    for (const name of ['Café 3-en-1', 'Jabón "Lux", 2 + 1', 'a@b', "D'Leche"]) expect(table([product({ name })])[0]!['name']).toBe(name);
  });

  it('random names never start a formula nor change the number of cells', () => {
    const alphabet = '=+-@;,"\'\t\r\n a|＝é';
    for (let round = 0; round < 300; round += 1) {
      const name = [...randomBytes(8)].map((byte) => alphabet[byte % alphabet.length]).join('');
      const [, cells = []] = read(productsCsv([product({ name })], [], null, labels));
      expect(cells, JSON.stringify(name)).toHaveLength(25);
      expect(cells[0], JSON.stringify(name)).not.toMatch(RUNS);
    }
  });
});
