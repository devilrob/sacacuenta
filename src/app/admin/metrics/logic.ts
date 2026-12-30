/** Author: Roberto Martin — www.getconnection.us */
import { formatWhole } from '../../../i18n/number';

/** Texts and drawing of the usage figures. Pure. */

export const FEW_BROWSERS = 'Menos de 5 navegadores usaron «Mis productos» en 30 días. Con tan pocos, un total hablaría de una sola persona, así que no se muestra ninguno.';

export const count = formatWhole;

type Day = { readonly day: string; readonly value: number };

/** `2026-12-05` as `05/12`. */
export const day = (date: string): string => date.slice(5).split('-').reverse().join('/');

/** The bars in a drawing of 300 × 100. A day with something is never invisible. */
export function bars(days: readonly Day[]): readonly { readonly x: number; readonly y: number; readonly height: number; readonly title: string }[] {
  const most = Math.max(1, ...days.map(({ value }) => value));
  return days.map(({ day: date, value }, index) => {
    const height = value === 0 ? 0 : Math.max(2, Math.round((value / most) * 100));
    return { x: index * 10 + 1, y: 100 - height, height, title: `${day(date)}: ${count(value)}` };
  });
}

export function chartLabel(days: readonly Day[]): string {
  const values = days.map(({ value }) => value);
  return `Cálculos por día en los últimos ${days.length} días, de ${count(Math.min(...values))} a ${count(Math.max(...values))}`;
}
