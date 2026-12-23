/** Author: Roberto Martin — www.getconnection.us */
import { useEffect, useState } from 'react';
import { loadProduct, type DetailResult } from '../model';

/**
 * Loads one product for the edit, correction and delete routes through the accepted loader (the existing
 * `GET /api/products/{id}`, which owns the anonymous identity, ARC-ID-7). `null` while loading; `retry` loads again.
 */
export function useProduct(id: string): { result: DetailResult | null; retry: () => void } {
  const [result, setResult] = useState<DetailResult | null>(null);
  /** Flipped by `retry` to run the load effect again. */
  const [attempt, setAttempt] = useState(false);

  useEffect(() => {
    let active = true;
    void loadProduct(fetch, id).then((loaded) => {
      if (active) setResult(loaded);
    });
    return () => {
      active = false;
    };
  }, [id, attempt]);

  return {
    result,
    retry: () => {
      setResult(null);
      setAttempt((value) => !value);
    },
  };
}
