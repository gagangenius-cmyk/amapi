import { env } from '../config/env';
import { logger } from '../utils/logger';

/**
 * One-time codes by SMS, through MSG91's Flow API (the usual route for OTP SMS in India: the message must match a
 * DLT-registered template, which MSG91 holds as a "flow"). Configure with:
 *   MSG91_AUTH_KEY      - the account's auth key
 *   MSG91_OTP_TEMPLATE  - the flow / template id of the approved OTP message
 *   MSG91_OTP_VAR       - the variable name used for the code in that template (default "otp", e.g. "Your AAYME code is ##otp##")
 *   MSG91_BASE_URL      - only to point tests at a fake server (default https://control.msg91.com)
 * Without MSG91_AUTH_KEY and MSG91_OTP_TEMPLATE, SMS is off: nothing is sent and codes go by email only.
 * Under test (and no key) messages are captured in `testSmsOutbox`.
 */
export interface Sms { to: string; code: string }
export const testSmsOutbox: Sms[] = [];

/** Indian mobile numbers are stored as 10 digits; MSG91 wants the country code in front. */
export const msisdn = (phone: string) => {
  const d = phone.replace(/\D/g, '');
  return d.length === 10 ? `91${d}` : d;
};

/** Send a one-time code to a mobile number. Throws when the provider refuses, so the caller can fall back to email. */
export async function sendOtpSms(phone: string, code: string): Promise<void> {
  if (!/^\d{10}$/.test(phone.replace(/\D/g, '').slice(-10))) throw new Error('Not a mobile number');
  const key = process.env.MSG91_AUTH_KEY;
  const template = process.env.MSG91_OTP_TEMPLATE;
  if (!key || !template) {
    if (env.isTest) { testSmsOutbox.push({ to: phone, code }); return; }
    logger.warn({ phone: phone.slice(-4) }, 'SMS not configured (MSG91_AUTH_KEY / MSG91_OTP_TEMPLATE); code not sent by SMS');
    if (process.env.NODE_ENV === 'development') console.log(`[sms:dev] to ${phone}: code ${code}`);
    return;
  }
  const base = process.env.MSG91_BASE_URL ?? 'https://control.msg91.com';
  const res = await fetch(`${base}/api/v5/flow`, {
    method: 'POST',
    headers: { authkey: key, 'Content-Type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({ template_id: template, short_url: '0', recipients: [{ mobiles: msisdn(phone), [process.env.MSG91_OTP_VAR || 'otp']: code }] }),
    signal: AbortSignal.timeout(15_000),
  });
  const body = await res.text();
  // MSG91 answers 200 with {"type":"error",...} for some failures, so the body is checked too
  let parsed: any = null;
  try { parsed = JSON.parse(body); } catch { /* not JSON */ }
  if (!res.ok || parsed?.type === 'error') throw new Error(`MSG91 ${res.status}: ${body.slice(0, 200)}`);
}
