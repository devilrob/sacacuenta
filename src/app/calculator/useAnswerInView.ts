/** Author: Roberto Martin — www.getconnection.us */
import { useCallback, useState } from 'react';

/** Room that the bottom navigation covers on a phone. */
const COVERED = '0px 0px -61px 0px';

/**
 * Tells whether the answer is still further down the page, so that a phone can repeat it at the bottom while the reader types.
 * `ref` goes on the answer; `show` takes the reader to it.
 */
export function useAnswerInView(): { readonly ref: (node: HTMLElement | null) => (() => void) | undefined; readonly below: boolean; readonly show: () => void } {
  const [below, setBelow] = useState(false);
  const [target, setTarget] = useState<HTMLElement | null>(null);
  const ref = useCallback((node: HTMLElement | null) => {
    if (node === null) return undefined;
    setTarget(node);
    const observer = new IntersectionObserver(([entry]) => setBelow(entry !== undefined && !entry.isIntersecting && entry.boundingClientRect.top > 0), { rootMargin: COVERED });
    observer.observe(node);
    return () => {
      observer.disconnect();
      setTarget(null);
      setBelow(false);
    };
  }, []);
  return { ref, below, show: () => target?.closest('section')?.scrollIntoView({ block: 'end' }) };
}
