/** Author: Roberto Martin — www.getconnection.us */
import type { ReactNode } from 'react';

export type NoticeProps = {
  /** Accessible name of the notice region; pass dictionary copy (src/i18n). */
  label: string;
  /** Visible notice content; pass dictionary copy (src/i18n). */
  children: ReactNode;
  id?: string;
};

/** Generic informational notice. Presentation only: no buttons, no state, no side effects. */
export function Notice({ label, children, id }: NoticeProps) {
  return (
    <aside id={id} className="notice" aria-label={label}>
      <p className="notice__message">{children}</p>
    </aside>
  );
}
