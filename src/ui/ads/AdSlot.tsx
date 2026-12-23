/** Author: Roberto Martin — www.getconnection.us */
import './ads.css';

/** A first-party creative as the server selected it: text or image, with the server-provided link destination. */
export type AdSlotCreative = {
  headline: string;
  body: string | null;
  /** https; present only for an image creative. */
  imageUrl: string | null;
  /** The same-origin route the server provides for this rendered ad; never computed here. */
  href: string;
};

export type AdSlotProps = {
  /** The slot key (ARC-ENT-12 `ad_slots.key`), exposed only as `data-ad-slot`. */
  slot: string;
  /** The server-authoritative flag, from the startup-fixed snapshot. */
  enabled: boolean;
  /** The visible disclosure ("Publicidad"), passed as dictionary copy (src/i18n). */
  label?: string;
  /** The creative the server selected, or `null` when none is eligible. */
  creative?: AdSlotCreative | null;
  /** One optional server-provided element rendered inside the slot, only when the slot itself renders. */
  children?: import('react').ReactNode;
};

/**
 * Ad slot (ARC-ADS-2/3/6). Off, without an eligible creative or without the label: `null`
 * — no element, wrapper, label or empty frame, and no child. On with a creative: one labelled region whose visible label
 * comes first, then one link to the server-provided same-origin destination with `rel="sponsored noopener"`,
 * holding either the image (its headline as `alt`) or the headline text, and the optional body, then the optional child.
 * All values are React text or attributes (escaped); there is no raw HTML, script, handler, storage or third-party resource.
 */
export function AdSlot({ slot, enabled, label, creative, children }: AdSlotProps) {
  if (!enabled || !creative || !label) return null;
  return (
    <aside className="ad-slot" data-ad-slot={slot} aria-label={label}>
      <p className="ad-slot__label">{label}</p>
      <a className="ad-slot__link" href={creative.href} rel="sponsored noopener">
        {creative.imageUrl === null ? (
          <span className="ad-slot__headline">{creative.headline}</span>
        ) : (
          // First-party creative with a stored https URL; next/image would need remote-host configuration.
          <img className="ad-slot__image" src={creative.imageUrl} alt={creative.headline} />
        )}
        {creative.body === null ? null : <span className="ad-slot__body">{creative.body}</span>}
      </a>
      {children}
    </aside>
  );
}
