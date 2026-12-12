/*
 * Partner incentive money rules (pure, unit-tested). Amounts are integer paise.
 */

/** Direct-sale incentive on an order: the version's per-unit sale incentive for each unit of the promoted product. */
export function orderIncentive(perUnitPaise: number, qty: number): number {
  if (!Number.isFinite(perUnitPaise) || perUnitPaise <= 0 || qty <= 0) return 0;
  return Math.round(perUnitPaise) * Math.floor(qty);
}

/**
 * What an incentive stands at after refunds on its order, worked out from the original amount and the total refunded
 * so far (never from the last value), so several partial refunds never drift. Rounded down: the partner never gets more.
 */
export function incentiveAfterRefund(originalPaise: number, goodsPaise: number, refundedPaise: number): number {
  if (goodsPaise <= 0 || originalPaise <= 0) return 0;
  const kept = Math.max(0, goodsPaise - Math.min(Math.max(0, refundedPaise), goodsPaise));
  return Math.floor((originalPaise * kept) / goodsPaise);
}

/** Which incentives an owner's payments cover, oldest first (stops at the first one not fully covered). */
export function coveredFifo(rows: { id: number; amount_paise: number }[], paidPaise: number): Set<number> {
  const out = new Set<number>(); let left = paidPaise;
  for (const r of [...rows].sort((a, b) => a.id - b.id)) {
    if (r.amount_paise > left) break;
    left -= r.amount_paise; out.add(r.id);
  }
  return out;
}

/** A withdrawal: what is sent after taking back any earlier over-payment, and whether it clears the minimum. */
export function withdrawal(availablePaise: number, toRecoverPaise: number, minPaise: number) {
  const recover = Math.min(Math.max(0, availablePaise), Math.max(0, toRecoverPaise));
  const amount = Math.max(0, availablePaise - recover);
  return { amount, recover, ok: amount > 0 && amount >= minPaise };
}

/**
 * App credit: a partner uses available incentive to pay its own incentive dues (as a promotion owner).
 * It can use at most what it can withdraw and at most what it still owes; no minimum applies.
 */
export function appCredit(withdrawablePaise: number, outstandingDuesPaise: number): number {
  return Math.max(0, Math.min(withdrawablePaise, outstandingDuesPaise));
}
