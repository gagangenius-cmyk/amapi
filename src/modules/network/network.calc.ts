/*
 * Pure money rules of the network commission. No database here, so every rule is unit-tested on its own.
 * All amounts are integer paise; rates are basis points (100 bps = 1%).
 */

export interface Rate { total_bps: number; owner_bps: number }
export interface Line { line_total_paise: number; gst_rate_bps: number | null; commission_bps: number | null; owner_bps: number | null }
export interface Split { base: number; total: number; owner: number; company: number }

export const MAX_TOTAL_BPS = 2000;   // 20%: a guard against typing 40 instead of 4

/** Checks a rate an admin typed in. */
export function rateProblem(r: Rate): string | null {
  if (!Number.isInteger(r.total_bps) || !Number.isInteger(r.owner_bps)) return 'Rates must be whole basis points';
  if (r.total_bps < 0 || r.owner_bps < 0) return 'Rates cannot be negative';
  if (r.total_bps > MAX_TOTAL_BPS) return `Total commission cannot be above ${MAX_TOTAL_BPS / 100}%`;
  if (r.owner_bps > r.total_bps) return 'The customer owner share cannot be more than the total commission';
  return null;
}

/** The rate for a product category: the category's own, else the default. Matching ignores case and outer spaces. */
export function rateFor(category: string | null | undefined, byCategory: Map<string, Rate>, fallback: Rate): Rate {
  const key = String(category ?? '').trim().toLowerCase();
  return (key && byCategory.get(key)) || fallback;
}

/** Store prices include GST: the value without it. */
export const withoutGst = (paise: number, gstBps: number | null) => Math.round((paise * 10000) / (10000 + Math.max(0, gstBps ?? 0)));

/**
 * The commission on an order. Base = goods only: GST taken out, order discount spread over the lines by value,
 * delivery fee never included. Each line uses the rate snapshotted on it when the order was placed.
 * The owner share is rounded down and the company gets the remainder, so owner + company = total exactly.
 */
export function splitOrder(lines: Line[], discountPaise = 0): Split {
  const gross = lines.reduce((t, l) => t + l.line_total_paise, 0);
  const discount = Math.min(Math.max(0, discountPaise), gross);
  let base = 0; let total = 0; let owner = 0; let discLeft = discount;
  lines.forEach((l, i) => {
    // the last line takes whatever rounding left over, so the whole discount is used exactly once
    const share = i === lines.length - 1 ? discLeft : gross ? Math.round((discount * l.line_total_paise) / gross) : 0;
    discLeft -= share;
    if (l.commission_bps == null) return;
    const b = withoutGst(Math.max(0, l.line_total_paise - share), l.gst_rate_bps);
    base += b;
    const t = Math.round((b * l.commission_bps) / 10000);
    total += t;
    owner += Math.min(t, Math.floor((b * (l.owner_bps ?? 0)) / 10000));
  });
  return { base, total, owner, company: total - owner };
}

/**
 * After a refund: the commission shrinks in the same proportion as the goods value. Always computed from the ORIGINAL
 * amounts and the total refunded so far, so several partial refunds never drift by a paisa.
 */
export function afterRefund(original: { total: number; owner: number }, goodsPaise: number, refundedPaise: number) {
  if (goodsPaise <= 0) return { total: 0, owner: 0, company: 0 };
  const kept = Math.max(0, goodsPaise - Math.min(refundedPaise, goodsPaise));
  const total = Math.round((original.total * kept) / goodsPaise);
  const owner = Math.min(total, Math.floor((original.owner * kept) / goodsPaise));
  return { total, owner, company: total - owner };
}

/**
 * Which of a seller's commissions are covered by what the seller has paid, oldest first.
 * Returns the ids that are fully paid.
 */
export function coveredByPayments(commissions: { id: number; total_paise: number }[], paidPaise: number): Set<number> {
  const out = new Set<number>(); let left = paidPaise;
  for (const c of [...commissions].sort((a, b) => a.id - b.id)) {
    if (c.total_paise > left) break;
    left -= c.total_paise; out.add(c.id);
  }
  return out;
}
