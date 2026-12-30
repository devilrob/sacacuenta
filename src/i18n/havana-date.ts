/** Author: Roberto Martin — www.getconnection.us */

const FORMAT = new Intl.DateTimeFormat('en-GB', { timeZone: 'America/Havana', hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });

/** An instant as its readers in Cuba write it, whatever the time zone of the server or the browser: `26/12/2026` and `16:32`. */
export function havanaDate(instant: string): { readonly date: string; readonly time: string } {
  const part = Object.fromEntries(FORMAT.formatToParts(new Date(instant)).map(({ type, value }) => [type, value]));
  return { date: `${part['day']}/${part['month']}/${part['year']}`, time: `${part['hour']}:${part['minute']}` };
}

/** The instant of a date and time written as those of Cuba (`2026-12-26T16:32`), or `null` if it is not one. */
export function havanaInstant(local: string): string | null {
  const wall = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(local) ? Date.parse(`${local}:00.000Z`) : Number.NaN;
  if (Number.isNaN(wall)) return null;
  // Cuba is 4 hours behind UTC in summer and 5 in winter. An hour that happens twice is the first one; one that the change skips is an hour later.
  const summer = new Date(wall + 4 * 3_600_000).toISOString();
  return havanaLocal(summer) === local ? summer : new Date(wall + 5 * 3_600_000).toISOString();
}

/** An instant as a date and time field takes it, with the hour of Cuba. */
export function havanaLocal(instant: string): string {
  return `${havanaDay(new Date(instant))}T${havanaDate(instant).time}`;
}

/** The calendar day in Cuba as a date field takes it: `2026-12-26`. */
export function havanaDay(now: Date): string {
  const { date } = havanaDate(now.toISOString());
  return date.split('/').reverse().join('-');
}
