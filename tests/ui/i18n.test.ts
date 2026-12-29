/** Author: Roberto Martin — www.getconnection.us */
import { describe, expect, it } from 'vitest';
import { defaultLocale, dictionaries, getDictionary } from '../../src/i18n';
import { es } from '../../src/i18n/es';

/** Wording approved by the project for the consumer UI, byte for byte. */
const OQ_009_NOTICE =
  'Usamos una cookie estrictamente necesaria para mantener tu sesión y permitir que la aplicación funcione. Esta cookie no se utiliza para publicidad ni seguimiento.';

function leaves(value: unknown): string[] {
  return typeof value === 'string' ? [value] : Object.values(value as object).flatMap(leaves);
}

describe('i18n scaffold', () => {
  it('Spanish is the default and only registered locale', () => {
    expect(defaultLocale).toBe('es');
    expect(Object.keys(dictionaries)).toEqual(['es']);
    expect(getDictionary()).toBe(es);
    expect(getDictionary('es')).toBe(es);
  });

  it('The privacy notice is the exact project-approved wording', () => {
    expect(getDictionary().privacy.notice).toBe(OQ_009_NOTICE);
  });

  it('provides the shared-component and shell copy as non-empty dictionary strings', () => {
    const d = getDictionary();
    for (const value of [d.app.name, d.app.skipToContent, d.navigation.label, d.navigation.labelMobile, d.navigation.calculator, d.navigation.products, d.navigation.rates, d.navigation.privacy]) {
      expect(value.trim()).not.toBe('');
    }
    for (const value of [d.states.loading, d.states.empty, d.states.error, d.privacy.title, d.privacy.products]) expect(value.trim()).not.toBe('');
    for (const value of leaves(es)) expect(typeof value).toBe('string');
  });

  it('keeps the product name expected by the existing smoke test', () => {
    expect(getDictionary().app.name).toBe('SacaCuenta');
  });
});
