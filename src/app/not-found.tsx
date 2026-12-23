/** Author: Roberto Martin — www.getconnection.us */
import Link from 'next/link';
import { getDictionary } from '../i18n';

const dictionary = getDictionary();

/**
 * Without this file Next.js
 * PRERENDERS its default 404 page, whose two inline bootstrap scripts then carry no CSP nonce (and whose inline `<style>` the CSP refuses),
 * so every 404 page broke the ARC-SEC-9 policy. A page that carries the per-response nonce is rendered per request; prerendered HTML cannot.
 *
 * It adds no copy of its own: the text is the existing approved `states.empty` and the link label the existing `navigation.home`
 * (it has no dedicated wording). The 404 status is set by Next.js, not by this component.
 */
export const dynamic = 'force-dynamic';

export default function NotFound() {
  return (
    <section>
      <p>{dictionary.states.empty}</p>
      <p>
        <Link href="/">{dictionary.navigation.home}</Link>
      </p>
    </section>
  );
}
