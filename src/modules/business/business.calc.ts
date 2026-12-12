/*
 * Phase 4 rules that need no database (unit-tested): fraud thresholds, rates, merging report rows, alert keys.
 */

/** When a pattern is worth an admin's look. Kept here so they are easy to see and tune. */
export const FRAUD = {
  LEAD_BURST_PER_DAY: 20,          // leads one partner brings in a single day
  SHARED_CUSTOMER_PARTNERS: 3,     // different partners giving the same customer number
  REVERSAL_MIN_ORDERS: 5,          // app orders before the cancel / refund rate means anything
  REVERSAL_RATE: 0.5,              // share of a partner's app orders cancelled or fully refunded
  COLLUSION_WON_EACH_WAY: 3,       // two shops marking each other's leads sold
  FAST_WON_MINUTES: 10,            // a lead marked sold this soon after it was made
  FAST_WON_COUNT: 5,
} as const;

export type Severity = 'high' | 'medium' | 'low';

/** Won out of total, as a whole-number percent (0 when there is nothing to divide). */
export const conversionPct = (won: number, total: number) => (total > 0 ? Math.round((won * 100) / total) : 0);

/** Share of a partner's app orders that came to nothing, and whether that is suspicious. */
export function reversalFlag(orders: number, reversed: number): { rate: number; flagged: boolean } {
  const rate = orders > 0 ? reversed / orders : 0;
  return { rate: Math.round(rate * 100) / 100, flagged: orders >= FRAUD.REVERSAL_MIN_ORDERS && rate >= FRAUD.REVERSAL_RATE };
}

/** Pairs of shops that each marked the other's leads sold at least `min` times: a sign of trading fake leads. */
export function collusionPairs(won: { owner: number; partner: number; n: number }[], min: number = FRAUD.COLLUSION_WON_EACH_WAY): { a: number; b: number; ab: number; ba: number }[] {
  const m = new Map<string, number>();
  for (const w of won) m.set(`${w.owner}:${w.partner}`, (m.get(`${w.owner}:${w.partner}`) ?? 0) + w.n);
  const out: { a: number; b: number; ab: number; ba: number }[] = [];
  for (const [k, ab] of m) {
    const [a, b] = k.split(':').map(Number);
    if (a >= b) continue;                       // each pair once
    const ba = m.get(`${b}:${a}`) ?? 0;
    if (ab >= min && ba >= min) out.push({ a, b, ab, ba });
  }
  return out.sort((x, y) => y.ab + y.ba - (x.ab + x.ba));
}

export const severityOf = (type: string): Severity =>
  ['self_lead', 'self_order', 'self_coins', 'collusion'].includes(type) ? 'high' : ['fast_won', 'high_reversal'].includes(type) ? 'medium' : 'low';

/** Rows from several queries keyed by pincode, merged into one row per pincode with zeros filled in. */
export function mergeByPincode<K extends string>(keys: readonly K[], parts: Partial<Record<K, { pincode: string | null; n: number }[]>>): ({ pincode: string } & Record<K, number>)[] {
  const rows = new Map<string, Record<string, number>>();
  for (const k of keys) {
    for (const r of parts[k] ?? []) {
      if (!r.pincode) continue;
      const row = rows.get(r.pincode) ?? Object.fromEntries(keys.map((x) => [x, 0]));
      row[k] = (row[k] ?? 0) + Number(r.n);
      rows.set(r.pincode, row);
    }
  }
  return [...rows].map(([pincode, v]) => ({ pincode, ...(v as Record<K, number>) }));
}

/** Coins left on a lot after an admin reverses it: whatever already expired stays expired, the rest goes. */
export const coinsAfterReversal = (coins: number, expired: number) => Math.min(coins, Math.max(0, expired));

/** ISO-like week key (Monday start, IST) so a weekly reminder goes out once a week however often the job runs. */
export function weekKey(d: Date = new Date()): string {
  const ist = new Date(d.getTime() + 330 * 60_000);
  const day = (ist.getUTCDay() + 6) % 7;                         // Monday = 0
  const monday = new Date(Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), ist.getUTCDate() - day));
  return `W${monday.toISOString().slice(0, 10)}`;
}
/** Today's date in India, for the once-a-day alert key. */
export const istDay = (d: Date = new Date()) => new Date(d.getTime() + 330 * 60_000).toISOString().slice(0, 10);
