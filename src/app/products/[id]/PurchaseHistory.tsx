/** Author: Roberto Martin — www.getconnection.us */
import { useState } from 'react';
import type { Dictionary } from '../../../i18n';
import { ErrorState, Loading } from '../../../ui';
import { PurchaseList } from '../../../ui/products';
import { loadPurchases, toPurchaseRows, type PurchasesResult } from '../model';

/** Every purchase of the product, closed until the reader wants to see them, and asked for only then. */
export function PurchaseHistory({ id, count, dictionary: d }: { id: string; count: number; dictionary: Dictionary }) {
  const [result, setResult] = useState<PurchasesResult | null>(null);
  const load = async () => {
    setResult(null);
    setResult(await loadPurchases(fetch, id));
  };
  return (
    <details
      className="panel product-history"
      onToggle={(event) => {
        if (event.currentTarget.open && result?.kind !== 'ok') void load();
      }}
    >
      <summary>{d.productStock.history.replace('{0}', String(count))}</summary>
      {result === null ? (
        <Loading message={d.backup.working} />
      ) : result.kind === 'error' ? (
        <ErrorState message={d.productStock.historyError} />
      ) : (
        <PurchaseList rows={toPurchaseRows(result.purchases, d)} corrected={d.productStock.corrected} noRate={null} />
      )}
    </details>
  );
}
