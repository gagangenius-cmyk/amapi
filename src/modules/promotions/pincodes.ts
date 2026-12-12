import { Conn, exec, pool, q, q1 } from '../../db/pool';
import { env } from '../../config/env';
import { logger } from '../../utils/logger';

/*
 * District and state of an Indian pincode. Looked up once from the India Post directory (a public API; only the pincode is sent)
 * and kept in pincode_directory, so each pincode is fetched at most once. Never in tests: tests write the rows themselves.
 */

const BASE = process.env.PINCODE_API_URL ?? 'https://api.postalpincode.in/pincode';

export interface PinArea { district: string; state: string }

async function fetchArea(pincode: string): Promise<PinArea | null> {
  if (env.isTest && !process.env.PINCODE_API_URL) return null;
  try {
    const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), 4000);
    const res = await fetch(`${BASE}/${pincode}`, { signal: ctl.signal }).finally(() => clearTimeout(t));
    if (!res.ok) return null;
    const body: any = await res.json();
    const po = Array.isArray(body) ? body[0]?.PostOffice?.[0] : null;
    if (!po?.District || !po?.State) return null;
    return { district: String(po.District).trim().slice(0, 80), state: String(po.State).trim().slice(0, 80) };
  } catch (err) {
    logger.warn({ err, pincode }, 'pincode lookup failed');
    return null;
  }
}

/** The district and state of a pincode, from the kept copy or looked up now (null when the directory does not know it or is down). */
export async function areaOfPincode(pincode: string | null | undefined, c: Conn = pool): Promise<PinArea | null> {
  if (!pincode || !/^\d{6}$/.test(pincode)) return null;
  const row = await q1<any>(c, 'SELECT district, state FROM pincode_directory WHERE pincode = ?', [pincode]);
  if (row) return { district: row.district, state: row.state };
  const a = await fetchArea(pincode);
  if (a) await exec(pool, 'INSERT IGNORE INTO pincode_directory (pincode, district, state) VALUES (?,?,?)', [pincode, a.district, a.state]);
  return a;
}

/**
 * Before matching shops by district or state: look up shop pincodes not known yet, in the same postal circle (first two digits)
 * as the promotion. A few at a time, so a request never waits long; the rest are filled on later requests.
 */
export async function fillShopPincodes(mainPincode: string, max = 30) {
  const missing = await q<any>(pool, `SELECT DISTINCT rp.pincode FROM retailer_profiles rp LEFT JOIN pincode_directory pd ON pd.pincode = rp.pincode
    WHERE pd.pincode IS NULL AND rp.pincode LIKE ? LIMIT ?`, [`${mainPincode.slice(0, 2)}%`, max]);
  await Promise.all(missing.map((m) => areaOfPincode(String(m.pincode))));
}
