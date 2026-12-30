/** Author: Roberto Martin — www.getconnection.us */
'use client';

import { useEffect, useRef, type ReactNode } from 'react';

/** A panel that replaces what the reader was using takes the focus to its title, so that nobody is left on something that is gone. */
export function FocusedPanel({ title, className, children }: { title: string; className: string; children: ReactNode }) {
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => heading.current?.focus(), []);
  return (
    <section className={`panel ${className}`}>
      <h2 ref={heading} className="section-title" tabIndex={-1}>
        {title}
      </h2>
      {children}
    </section>
  );
}
