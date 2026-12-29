/** Author: Roberto Martin — www.getconnection.us */

/** The drawings of the site, inline: no request and no icon font. They are decoration; the text beside them says what they mean. */

const PATHS = {
  calculator: 'M5 3h14v18H5zM8 7h8M8 12h.01M12 12h.01M16 12h.01M8 16h.01M12 16h.01M16 16h.01',
  products: 'M4 8l8-4 8 4v8l-8 4-8-4zM4 8l8 4 8-4M12 12v8',
  rates: 'M4 8h13l-3-3M20 16H7l3 3',
} as const;

export type IconName = keyof typeof PATHS;

export function Icon({ name }: { name: IconName }) {
  return (
    <svg className="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={PATHS[name]} />
    </svg>
  );
}

export function Logo() {
  return (
    <svg className="logo" viewBox="0 0 32 32" aria-hidden="true">
      <rect width="32" height="32" rx="8" fill="#0b5d46" />
      <path d="M8 12h16M8 20h9" stroke="#ffffff" strokeWidth="3.5" strokeLinecap="round" />
      <circle cx="23" cy="20" r="2.4" fill="#f3bd4e" />
    </svg>
  );
}
