/** Author: Roberto Martin — www.getconnection.us */

/** An admin API answered `401`: the session ended while the page was open, so go to login instead of leaving a page that cannot work. */
export function leaveIfSignedOut(status: number): void {
  if (status === 401) window.location.replace('/admin/login?status=expired');
}
