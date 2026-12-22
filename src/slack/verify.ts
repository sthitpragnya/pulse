import { createHmac, timingSafeEqual } from 'node:crypto';

/** Slack's v0 signature, over the body exactly as received. A timestamp over 5 minutes off is a replay. */
export function validSignature(secret: string, timestamp: string, signature: string, rawBody: Buffer): boolean {
  if (!/^\d{1,12}$/.test(timestamp) || Math.abs(Date.now() / 1000 - Number(timestamp)) > 300) return false;
  const expected = Buffer.from(`v0=${createHmac('sha256', secret).update(`v0:${timestamp}:`).update(rawBody).digest('hex')}`);
  const given = Buffer.from(signature);
  return given.length === expected.length && timingSafeEqual(given, expected);
}
