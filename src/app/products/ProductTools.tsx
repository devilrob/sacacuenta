/** Author: Roberto Martin — www.getconnection.us */
import type { Dictionary } from '../../i18n';
import { formatDecimalText } from '../../i18n/number';
import { ProductSummary } from '../../ui/products';
import { RateSourceLine, RateTag } from '../../ui/rates/RateParts';
import { isFiltered, SHOW, toSummaryView, type DisplayCurrency, type Filters, type ListPage } from './model';

/** What the products are worth, for all the ones that match and not only the ones on the page, and which could not be counted. */
export function Totals({ page, display, dictionary: d }: { page: ListPage; display: DisplayCurrency; dictionary: Dictionary }) {
  const view = toSummaryView(page, display, d);
  if (view === null) return null;
  return (
    <>
      <ProductSummary facts={view.facts} noValue={d.products.noValue} />
      {view.incomplete === null ? null : (
        <div className="notice notice--warn products-incomplete" role="note">
          <p className="notice__message">{view.incomplete}</p>
        </div>
      )}
    </>
  );
}

type ToolsProps = {
  page: ListPage;
  filters: Filters;
  display: DisplayCurrency;
  onFilter: (filters: Filters) => void;
  onDisplay: (code: string) => void;
  dictionary: Dictionary;
};

/** The search and the filters, once there are enough products to need them, and the currency of the prices. */
export function ProductTools({ page, filters, display, onFilter, onDisplay, dictionary: d }: ToolsProps) {
  const p = d.products;
  const names: Readonly<Record<string, string>> = d.currencyName;
  const named = (code: string) => (Object.hasOwn(names, code) && names[code] !== code ? `${code} · ${names[code]}` : code);
  const filtered = isFiltered(filters);
  const searchable = page.total > 2 || filtered;
  return (
    <>
      <div className="products-tools">
        {searchable ? (
          <>
            <div className="field products-tools__search">
              <label className="field__label" htmlFor="buscar">
                {p.searchLabel}
              </label>
              <input id="buscar" className="input" type="search" maxLength={200} autoComplete="off" placeholder={p.searchPlaceholder} value={filters.search} onChange={(event) => onFilter({ ...filters, search: event.target.value })} />
            </div>
            <div className="field">
              <label className="field__label" htmlFor="mostrar">
                {p.showLabel}
              </label>
              <select id="mostrar" className="input" value={filters.show} onChange={(event) => onFilter({ ...filters, show: SHOW.find((option) => option === event.target.value) ?? 'ALL' })}>
                {SHOW.map((option) => (
                  <option key={option} value={option}>
                    {d.productShow[option]}
                  </option>
                ))}
              </select>
            </div>
          </>
        ) : null}
        {searchable && (page.purchaseCurrencies.length > 1 || filters.currency !== '') ? (
          <div className="field">
            <label className="field__label" htmlFor="comprados">
              {p.boughtInLabel}
            </label>
            <select id="comprados" className="input" value={filters.currency} onChange={(event) => onFilter({ ...filters, currency: event.target.value })}>
              <option value="">{p.anyCurrency}</option>
              {page.purchaseCurrencies.map((code) => (
                <option key={code} value={code}>
                  {named(code)}
                </option>
              ))}
            </select>
          </div>
        ) : null}
        <div className="field">
          <label className="field__label" htmlFor="ver-en">
            {p.viewInLabel}
          </label>
          <select id="ver-en" className="input" value={display.code} onChange={(event) => onDisplay(event.target.value)}>
            {display.options.map((code) => (
              <option key={code} value={code}>
                {named(code)}
              </option>
            ))}
            {/* What the reader chose, although today it has no rate: it is still theirs to change. */}
            {display.options.includes(display.code) ? null : <option value={display.code}>{p.viewInMissing.replace('{0}', display.code)}</option>}
          </select>
        </div>
      </div>
      <p className="products-count" role="status">
        {filtered && page.summary !== null ? p.filtered.replace('{0}', String(page.summary.products)).replace('{1}', String(page.total)) : null}
      </p>
      <DisplayRate display={display} dictionary={d} />
    </>
  );
}

/** The one rate behind every converted price, told once, or why there is none. */
function DisplayRate({ display: { code, options, rate }, dictionary: d }: { display: DisplayCurrency; dictionary: Dictionary }) {
  if (rate === null) return options.includes(code) ? null : <p className="products-rate">{d.products.viewInUnavailable.replace('{0}', code)}</p>;
  return (
    <p className="products-rate">
      <strong className="number">{d.calculator.rateLine.replace('{0}', code).replace('{1}', formatDecimalText(rate.cupPerUnit))}</strong> <RateSourceLine rate={rate} dictionary={d} /> {rate.ageSeconds === null ? null : <RateTag rate={rate} dictionary={d} />}
    </p>
  );
}
