/** Author: Roberto Martin — www.getconnection.us */

/** The first screen is the calculator. `/calculator`, its address before 1.1.0, still opens the same page. */
export { default, metadata } from './calculator/page';

// Current rates are read per request (never prerendered at build time).
export const dynamic = 'force-dynamic';
