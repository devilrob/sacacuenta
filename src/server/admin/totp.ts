/** Author: Roberto Martin — www.getconnection.us */
import { createHmac, timingSafeEqual } from 'node:crypto';

/** Six-digit codes that change every 30 seconds (TOTP, RFC 6238, with SHA-1 as every authenticator application uses it). */
const STEP_MS = 30_000;

/** The number of the 30-second step an instant belongs to. */
export const totpStep = (ms: number): number => Math.floor(ms / STEP_MS);

/** RFC 4226: the code of one step. */
export function totpCode(secret: Buffer, step: number): string {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const digest = createHmac('sha1', secret).update(counter).digest();
  const offset = (digest[19] as number) & 0x0f;
  return String((digest.readUInt32BE(offset) & 0x7fffffff) % 1_000_000).padStart(6, '0');
}

/** The step whose code this is, among the current one and its two neighbours (a clock a little off, a slow hand), or `null`. Every one is compared. */
export function matchTotp(secret: Buffer, code: string, now: number): number | null {
  const typed = code.replace(/\s/g, '');
  if (!/^[0-9]{6}$/.test(typed)) return null;
  const current = totpStep(now);
  let match: number | null = null;
  for (const step of [current - 1, current, current + 1]) if (timingSafeEqual(Buffer.from(typed), Buffer.from(totpCode(secret, step)))) match = step;
  return match;
}
