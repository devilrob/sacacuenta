/** Author: Roberto Martin — www.getconnection.us */
import { es } from './es';

/**
 * Minimal dictionary-based i18n scaffold. Spanish is the only and default locale. A later locale
 * is added by writing another dictionary with the same shape and registering it in `dictionaries`; there is no
 * runtime locale detection, remote loading or persisted preference.
 */

/** Shape every locale dictionary must satisfy: the Spanish dictionary's keys, with string values. */
export type Dictionary = { readonly [S in keyof typeof es]: { readonly [K in keyof (typeof es)[S]]: string } };

export const dictionaries = { es } satisfies Record<string, Dictionary>;

export type Locale = keyof typeof dictionaries;

export const defaultLocale: Locale = 'es';

export function getDictionary(locale: Locale = defaultLocale): Dictionary {
  return dictionaries[locale];
}
