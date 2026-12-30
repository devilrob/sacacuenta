/** Author: Roberto Martin — www.getconnection.us */
import Link from 'next/link';

/**
 * Presentational pieces of the product screens (ARC-UX-1/2, ARC-COST-1/5). They receive display-ready view
 * models and dictionary copy; they compute nothing, hold no state and fetch nothing. A value that is null is rendered
 * as the dictionary's "no disponible", never as zero.
 */

export type ProductRateStatus = 'FRESH' | 'STALE' | 'EXPIRED' | 'UNAVAILABLE';

export type RateChipProps = { status: ProductRateStatus | null; label: string; mock: string | null; fallback: string | null };

const TONES: Readonly<Record<ProductRateStatus, string>> = { FRESH: 'ok', STALE: 'warn', EXPIRED: 'bad', UNAVAILABLE: 'bad' };

/** The rate-state chip: the status as text (color only reinforces it), plus mock / fallback markers. A recent rate from its usual source needs no remark. */
export function RateChip({ status, label, mock, fallback }: RateChipProps) {
  if ((status === null || status === 'FRESH') && mock === null && fallback === null) return null;
  return (
    <span className="product-chips">
      <span className={`tag tag--${status === null ? 'neutral' : TONES[status]}`} data-status={status ?? undefined}>
        {label}
      </span>
      {mock === null ? null : <span className="tag tag--warn product-chip--mock">{mock}</span>}
      {fallback === null ? null : <span className="tag tag--warn product-chip--fallback">{fallback}</span>}
    </span>
  );
}

export type Change = { readonly text: string; readonly tone: 'up' | 'down' | 'none' };

/** How much the cost has moved: a rise is something to look at, a fall is good news. */
export function ChangeTag({ change: { text, tone } }: { change: Change }) {
  return tone === 'none' ? <span>{text}</span> : <span className={`tag tag--${tone === 'up' ? 'warn' : 'ok'}`}>{text}</span>;
}

export type ProductRowProps = {
  href: string;
  name: string;
  quantity: string;
  cost: string | null;
  /** Why there is no cost: the rate that is missing. */
  missing: string | null;
  price: string | null;
  priceValue: string | null;
  /** The price in the currency the reader chose; the one in CUP stays under it. */
  equivalent?: { readonly text: string; readonly value: string } | null;
  change: Change | null;
  chip: RateChipProps;
  labels: { quantity: string; cost: string; price: string; change: string };
  noValue: string;
};

/** One product in the list. */
export function ProductRow({ href, name, quantity, cost, missing, price, priceValue, equivalent = null, change, chip, labels, noValue }: ProductRowProps) {
  const none = <span className="product-unavailable">{noValue}</span>;
  return (
    <tr className="product-card">
      <th scope="row">
        <Link className="product-card__link" href={href} prefetch={false}>
          {name}
        </Link>
        <RateChip {...chip} />
      </th>
      <td className="table__number">
        <span className="table__label">{labels.quantity}</span>
        <span className="number">{quantity}</span>
      </td>
      <td className="table__number">
        <span className="table__label">{labels.cost}</span>
        <span className="number">{cost ?? missing ?? none}</span>
      </td>
      <td className="table__number">
        <span className="table__label">{labels.price}</span>
        {equivalent === null ? (
          <strong className="number">{price === null || priceValue === null ? none : <data value={priceValue}>{price}</data>}</strong>
        ) : (
          <span className="table__value">
            <strong className="number">
              <data value={equivalent.value}>{equivalent.text}</data>
            </strong>
            <small className="number">{price}</small>
          </span>
        )}
      </td>
      <td>
        <span className="table__label">{labels.change}</span>
        {change === null ? none : <ChangeTag change={change} />}
      </td>
    </tr>
  );
}

/** The three figures a seller looks for first. */
export function ProductSummary({ facts, noValue }: { facts: readonly { readonly label: string; readonly text: string | null; readonly value?: string | null; readonly notes?: readonly string[] }[]; noValue: string }) {
  return (
    <dl className="product-summary">
      {facts.map(({ label, text, value, notes = [] }) => (
        <div key={label} className="product-summary__item">
          <dt>{label}</dt>
          <dd className="number">{text === null ? <span className="product-unavailable">{noValue}</span> : value ? <data value={value}>{text}</data> : text}</dd>
          {notes.map((note) => (
            <dd key={note} className="product-summary__note">
              {note}
            </dd>
          ))}
        </div>
      ))}
    </dl>
  );
}

/** The canonical attribution of a provider rate: the text around the one link, and the link. */
export type ProductAttribution = { readonly before: string; readonly name: string; readonly url: string; readonly after: string };

function SourceAttribution({ attribution, className }: { attribution: ProductAttribution; className: string }) {
  return (
    <span className={className}>
      {attribution.before}
      <a href={attribution.url} rel="noreferrer">
        {attribution.name}
      </a>
      {attribution.after}
    </span>
  );
}

/** A term/definition pair whose value may be unavailable. */
function Fact({
  term,
  value,
  noValue,
  machineValue,
  attribution,
}: {
  term: string;
  value: string | null;
  noValue: string;
  machineValue?: string | null;
  attribution?: ProductAttribution | null;
}) {
  return (
    <div className="product-facts__item">
      <dt>{term}</dt>
      <dd>
        {value === null ? (
          <span className="product-unavailable">{noValue}</span>
        ) : machineValue === undefined || machineValue === null ? (
          value
        ) : (
          <data value={machineValue}>{value}</data>
        )}
        {value !== null && attribution ? (
          <>
            {' '}
            <SourceAttribution attribution={attribution} className="product-attribution" />
          </>
        ) : null}
      </dd>
    </div>
  );
}

export type HistoricalBlockProps = {
  title: string;
  purchase: string;
  quantityPurchased: string;
  purchasedAt: string;
  snapshot: string | null;
  snapshotAttribution?: ProductAttribution | null;
  basis: string | null;
  basisValue: string | null;
  corrected: string | null;
  labels: { purchase: string; quantityPurchased: string; purchasedAt: string; snapshot: string; basis: string };
  noValue: string;
};

/** The purchase: the acquisition as recorded, never recomputed from current rates (ARC-COST-1). */
export function HistoricalBlock({ title, purchase, quantityPurchased, purchasedAt, snapshot, snapshotAttribution, basis, basisValue, corrected, labels, noValue }: HistoricalBlockProps) {
  return (
    <section className="panel product-block product-block--historical">
      <h2 className="section-title">{title}</h2>
      <dl className="product-facts">
        <Fact term={labels.purchase} value={purchase} noValue={noValue} />
        <Fact term={labels.quantityPurchased} value={quantityPurchased} noValue={noValue} />
        <Fact term={labels.purchasedAt} value={purchasedAt} noValue={noValue} />
        <Fact term={labels.snapshot} value={snapshot} attribution={snapshotAttribution} noValue={noValue} />
        <Fact term={labels.basis} value={basis} machineValue={basisValue} noValue={noValue} />
      </dl>
      {corrected === null ? null : <p className="product-block__note">{corrected}</p>}
    </section>
  );
}

export type PurchaseRow = { id: string; date: string; quantity: string; price: string; snapshot: string | null; attribution: ProductAttribution | null; corrected: boolean };

/** The purchases of a product, one line of facts each. */
export function PurchaseList({ rows, corrected, noRate }: { rows: readonly PurchaseRow[]; corrected: string; noRate: string | null }) {
  return (
    <ul className="product-purchases">
      {rows.map((row) => (
        <li key={row.id} className="product-purchases__item">
          <strong>{row.date}</strong> {row.corrected ? <span className="tag tag--neutral">{corrected}</span> : null}
          <span className="product-purchases__line">{`${row.quantity} · ${row.price}`}</span>
          <span className="product-purchases__line product-purchases__rate">
            {row.snapshot ?? noRate} {row.attribution === null ? null : <SourceAttribution attribution={row.attribution} className="product-attribution" />}
          </span>
        </li>
      ))}
    </ul>
  );
}

export type RateRow = { code: string; value: string | null; status: ProductRateStatus; tone: string; statusLabel: string; notes: readonly string[]; attribution?: ProductAttribution | null };

export type CurrentBlockProps = {
  title: string;
  message: string | null;
  totalCost: string | null;
  margin: string | null;
  variation: string | null;
  change: Change | null;
  rates: readonly RateRow[];
  labels: { totalCost: string; margin: string; variation: string; ratesUsed: string; noRateNeeded: string };
  /** `1 {0} = {1} CUP.` */
  rateLine: string;
  noValue: string;
};

/** Today: the figures of the API's current valuation, with every rate used, its source and its state. */
export function CurrentBlock({ title, message, totalCost, margin, variation, change, rates, labels, rateLine, noValue }: CurrentBlockProps) {
  return (
    <section className="panel product-block product-block--current">
      <h2 className="section-title">{title}</h2>
      {message === null ? null : <p className="product-block__message">{message}</p>}
      <dl className="product-facts">
        <Fact term={labels.totalCost} value={totalCost} noValue={noValue} />
        <Fact term={labels.margin} value={margin} noValue={noValue} />
        <div className="product-facts__item">
          <dt>{labels.variation}</dt>
          <dd>
            {change === null ? <span className="product-unavailable">{noValue}</span> : <ChangeTag change={change} />}
            {variation === null ? null : <span className="product-facts__detail number"> {variation}</span>}
          </dd>
        </div>
      </dl>
      <h3 className="product-block__subtitle">{labels.ratesUsed}</h3>
      {rates.length === 0 ? (
        <p className="product-block__note">{labels.noRateNeeded}</p>
      ) : (
        <ul className="product-rates">
          {rates.map((rate) => (
            <li key={rate.code} className="product-rate" data-code={rate.code}>
              {rate.value === null ? <strong>{rate.code}</strong> : <span className="number">{rateLine.replace('{0}', rate.code).replace('{1}', rate.value)}</span>}{' '}
              {rate.attribution ? <SourceAttribution attribution={rate.attribution} className="product-attribution" /> : null}
              {[rate.attribution ? '' : null, ...rate.notes].filter((note) => note !== null).join('. ')}{' '}
              <span className={`tag tag--${rate.tone}`} data-status={rate.status}>
                {rate.statusLabel}
              </span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

export type AdditionalCostRow = { id: string; label: string; amount: string; todayCup: string | null };

export type AdditionalCostsProps = { title: string; rows: readonly AdditionalCostRow[]; empty: string; todayLabel: string; noValue: string };

/** The additional-cost breakdown: each cost as entered and, when computed, its CUP total today. */
export function AdditionalCosts({ title, rows, empty, todayLabel, noValue }: AdditionalCostsProps) {
  return (
    <section className="panel product-block product-block--extras">
      <h2 className="section-title">{title}</h2>
      {rows.length === 0 ? (
        <p className="product-block__note">{empty}</p>
      ) : (
        <ul className="product-extras">
          {rows.map((row) => (
            <li key={row.id} className="product-extras__item">
              <span className="product-extras__label">{row.label}</span>
              <span className="product-extras__amount">{row.amount}</span>
              <span className="product-extras__today">
                <span className="product-extras__today-label">{todayLabel}</span>{' '}
                {row.todayCup === null ? <span className="product-unavailable">{noValue}</span> : row.todayCup}
              </span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
