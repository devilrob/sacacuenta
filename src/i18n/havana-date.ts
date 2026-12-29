/** Author: Roberto Martin — www.getconnection.us */

const FORMAT = new Intl.DateTimeFormat('en-GB', { timeZone: 'America/Havana', hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });

/** An instant as its readers in Cuba write it, whatever the time zone of the server or the browser: `26/12/2026` and `16:32`. */
export function havanaDate(instant: string): { readonly date: string; readonly time: string } {
  const part = Object.fromEntries(FORMAT.formatToParts(new Date(instant)).map(({ type, value }) => [type, value]));
  return { date: `${part['day']}/${part['month']}/${part['year']}`, time: `${part['hour']}:${part['minute']}` };
}

/** The calendar day in Cuba as a date field takes it: `2026-12-26`. */
export function havanaDay(now: Date): string {
  const { date } = havanaDate(now.toISOString());
  return date.split('/').reverse().join('-');
}
