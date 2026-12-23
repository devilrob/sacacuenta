/** Author: Roberto Martin — www.getconnection.us */
import Link from 'next/link';

/**
 * Presentational pieces of the product screens (ARC-UX-1/2, ARC-COST-1/5). They receive display-ready view
 * models and dictionary copy; they compute nothing, hold no state and fetch nothing. A value that is null is rendered
 * as the dictionary's "no disponible", never as zero.
 */

export type ProductRateStatus = 'FRESH' | 'STALE' | 'EXPIRED' | 'UNAVAILABLE';

export type RateChipProps = { status: ProductRateStatus | null; label: string; mock: string | null; fallback: string | null };

/** The rate-state chip: the status as text (color only reinforces it), plus mock / fallback markers. */
export function RateChip({ status, label, mock, fallback }: RateChipProps) {
  return (
    <span className="product-chips">
      <span className={`product-chip product-chip--${status === null ? 'none' : status.toLowerCase()}`}>{label}</span>
      {mock === null ? null : <span className="product-chip product-chip--mock">{mock}</span>}
      {fallback === null ? null : <span className="product-chip product-chip--fallback">{fallback}</span>}
    </span>
  );
}

export type ProductCardProps = {
  href: string;
  name: string;
  quantity: string;
  price: string | null;
  priceValue: string | null;
  chip: RateChipProps;
  quantityLabel: string;
  priceLabel: string;
  noValue: string;
};

/** One product in the list: name (the link to its detail), quantity, current suggested price and rate state. */
export function ProductCard({ href, name, quantity, price, priceValue, chip, quantityLabel, priceLabel, noValue }: ProductCardProps) {
  return (
    <li className="product-card">
      <h2 className="product-card__name">
        <Link className="product-card__link" href={href}>
          {name}
        </Link>
      </h2>
      <dl className="product-facts">
        <div className="product-facts__item">
          <dt>{quantityLabel}</dt>
          <dd>{quantity}</dd>
        </div>
        <div className="product-facts__item">
          <dt>{priceLabel}</dt>
          <dd>{price === null || priceValue === null ? <span className="product-unavailable">{noValue}</span> : <data value={priceValue}>{price}</data>}</dd>
        </div>
      </dl>
      <RateChip {...chip} />
    </li>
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

/** "Costo original (histórico)": the acquisition as recorded, never recomputed from current rates (ARC-COST-1). */
export function HistoricalBlock({ title, purchase, quantityPurchased, purchasedAt, snapshot, snapshotAttribution, basis, basisValue, corrected, labels, noValue }: HistoricalBlockProps) {
  return (
    <section className="product-block product-block--historical">
      <h2 className="product-block__title">{title}</h2>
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

export type RateRow = { code: string; value: string | null; status: ProductRateStatus; statusLabel: string; notes: readonly string[]; attribution?: ProductAttribution | null };

export type CurrentBlockProps = {
  title: string;
  message: string | null;
  unitCost: string | null;
  totalCost: string | null;
  price: string | null;
  priceValue: string | null;
  margin: string | null;
  variation: string | null;
  rates: readonly RateRow[];
  labels: { unitCost: string; totalCost: string; price: string; margin: string; variation: string; ratesUsed: string; noRateNeeded: string };
  unit: string;
  noValue: string;
};

/** "Costo de reposición actual": today's figures from the API's current valuation, with every rate used and its state. */
export function CurrentBlock({ title, message, unitCost, totalCost, price, priceValue, margin, variation, rates, labels, unit, noValue }: CurrentBlockProps) {
  return (
    <section className="product-block product-block--current">
      <h2 className="product-block__title">{title}</h2>
      {message === null ? null : <p className="product-block__message">{message}</p>}
      <dl className="product-facts">
        <Fact term={labels.unitCost} value={unitCost} noValue={noValue} />
        <Fact term={labels.totalCost} value={totalCost} noValue={noValue} />
        <Fact term={labels.price} value={price} machineValue={priceValue} noValue={noValue} />
        <Fact term={labels.margin} value={margin} noValue={noValue} />
        <Fact term={labels.variation} value={variation} noValue={noValue} />
      </dl>
      <h3 className="product-block__subtitle">{labels.ratesUsed}</h3>
      {rates.length === 0 ? (
        <p className="product-block__note">{labels.noRateNeeded}</p>
      ) : (
        <ul className="product-rates">
          {rates.map((rate) => (
            <li key={rate.code} className={`product-rate product-rate--${rate.status.toLowerCase()}`}>
              <span className="product-rate__code">{rate.code}</span>{' '}
              {rate.value === null ? (
                <span className="product-unavailable">{noValue}</span>
              ) : (
                <span>
                  <data value={rate.value}>{rate.value}</data> {unit}
                </span>
              )}{' '}
              <span className={`product-chip product-chip--${rate.status.toLowerCase()}`}>{rate.statusLabel}</span>
              {rate.notes.map((note) => (
                <span key={note} className="product-rate__note">
                  {note}
                </span>
              ))}
              {rate.attribution ? <SourceAttribution attribution={rate.attribution} className="product-rate__note product-attribution" /> : null}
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
    <section className="product-block product-block--extras">
      <h2 className="product-block__title">{title}</h2>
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
