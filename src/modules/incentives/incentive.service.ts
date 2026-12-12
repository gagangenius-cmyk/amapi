import crypto from 'crypto';
import { Conn, exec, pool, q, q1 } from '../../db/pool';
import { notifyUsers } from '../../services/notify';
import { fromPaise } from '../../utils/money';
import { coveredFifo, incentiveAfterRefund, orderIncentive } from './incentive.calc';

/*
 * Partner incentives (Phase 3): which partner an app order belongs to, the incentive ledger, the partner's wallet and the
 * promotion owner's dues. Money rules are in incentive.calc.ts. Everything here is lazy and idempotent, like Network Income:
 * maturing happens right before a wallet is read, so no scheduler is needed.
 */

export interface IncentiveSettings { hold_days: number; min_payout_paise: number }
export async function loadIncentiveSettings(c: Conn): Promise<IncentiveSettings> {
  const s = await q1<any>(c, 'SELECT * FROM incentive_settings WHERE id = 1');
  return { hold_days: Number(s?.hold_days ?? 7), min_payout_paise: Number(s?.min_payout_paise ?? 10000) };
}

/** A standing admin hold on this retailer's rewards, if any. */
export const holdOf = async (c: Conn, retailerId: number) => ((await q1<any>(c, 'SELECT reason FROM reward_holds WHERE retailer_id = ?', [retailerId]))?.reason as string | undefined) ?? null;

const txnId = () => 'PI' + crypto.randomBytes(9).toString('hex').toUpperCase();
const money = (p: unknown) => fromPaise(Number(p ?? 0));

async function event(c: Conn, incentiveId: number, kind: string, delta: number, note: string | null, actor: number | null = null) {
  await exec(c, 'INSERT INTO partner_incentive_events (incentive_id, kind, delta_paise, note, actor_id) VALUES (?,?,?,?,?)', [incentiveId, kind, delta, note, actor]);
}

// ---------------------------------------------------------------------------------------------
// Attribution: fixed when the order is placed
// ---------------------------------------------------------------------------------------------

export interface Attribution {
  promotion_id: number; version_id: number; partner_id: number; partner_retailer_id: number; owner_retailer_id: number;
  lead_id: number | null; source: 'referral_code' | 'lead'; product_id: number; qty: number; goods_paise: number; incentive_paise: number;
}

/**
 * Who brought this order, if anyone. A valid referral code wins (the partner's own link); otherwise an open lead a partner
 * brought for this customer on a promotion of this shop. A code that does not fit (wrong shop, ended offer, product not in
 * the order) is ignored: it never blocks the order. Runs inside the order transaction.
 */
export async function findAttribution(c: Conn, a: { customerId: number; phone: string; sellerId: number; lines: { product_id: number; qty: number; price_paise: number }[]; referralCode?: string | null }): Promise<Attribution | null> {
  const lineOf = (pid: number | null) => (pid ? a.lines.find((l) => Number(l.product_id) === Number(pid)) : undefined);
  if (a.referralCode) {
    const r = await q1<any>(c, `SELECT pp.id partner_id, pp.partner_retailer_id, pp.version_id, p.id promotion_id, p.owner_retailer_id, p.store_product_id, p.status, v.allow_direct, v.sale_incentive_paise, cv.valid_until
      FROM promotion_partners pp JOIN promotions p ON p.id = pp.promotion_id JOIN promotion_versions v ON v.id = pp.version_id JOIN promotion_versions cv ON cv.id = p.current_version_id
      WHERE pp.referral_code = ? AND pp.status = 'active'`, [a.referralCode.trim().toUpperCase()]);
    const line = r ? lineOf(r.store_product_id) : undefined;
    if (r && line && r.status === 'active' && Number(r.owner_retailer_id) === a.sellerId && Number(r.partner_retailer_id) !== a.sellerId && Number(r.allow_direct) && new Date(r.valid_until).getTime() > Date.now()) {
      // the same partner's open lead for this customer is closed by this order, so it can never be paid twice
      const lead = await q1<any>(c, `SELECT id FROM promotion_leads WHERE promotion_id = ? AND partner_retailer_id = ? AND status IN ('new','contacted') AND expires_at > UTC_TIMESTAMP()
        AND (customer_id = ? OR customer_phone = ?) ORDER BY id DESC LIMIT 1`, [r.promotion_id, r.partner_retailer_id, a.customerId, a.phone]);
      return {
        promotion_id: Number(r.promotion_id), version_id: Number(r.version_id), partner_id: Number(r.partner_id), partner_retailer_id: Number(r.partner_retailer_id), owner_retailer_id: a.sellerId,
        lead_id: lead ? Number(lead.id) : null, source: 'referral_code', product_id: Number(line.product_id), qty: line.qty, goods_paise: line.price_paise * line.qty,
        incentive_paise: orderIncentive(Number(r.sale_incentive_paise), line.qty),
      };
    }
  }
  const ids = a.lines.map((l) => l.product_id);
  const lead = await q1<any>(c, `SELECT l.id, l.kind, l.partner_id, l.partner_retailer_id, l.version_id, l.promotion_id, p.store_product_id, v.lead_incentive_paise, v.sale_incentive_paise
    FROM promotion_leads l JOIN promotions p ON p.id = l.promotion_id JOIN promotion_versions v ON v.id = l.version_id
    WHERE l.owner_retailer_id = ? AND l.status IN ('new','contacted') AND l.expires_at > UTC_TIMESTAMP() AND (l.customer_id = ? OR l.customer_phone = ?) AND p.store_product_id IN (?)
    ORDER BY l.id DESC LIMIT 1`, [a.sellerId, a.customerId, a.phone, ids]);
  const line = lead ? lineOf(lead.store_product_id) : undefined;
  if (!lead || !line || Number(lead.partner_retailer_id) === a.sellerId) return null;
  return {
    promotion_id: Number(lead.promotion_id), version_id: Number(lead.version_id), partner_id: Number(lead.partner_id), partner_retailer_id: Number(lead.partner_retailer_id), owner_retailer_id: a.sellerId,
    lead_id: Number(lead.id), source: 'lead', product_id: Number(line.product_id), qty: line.qty, goods_paise: line.price_paise * line.qty,
    // a lead pays its flat amount, as when the owner marks it sold
    incentive_paise: Number(lead.kind === 'direct' ? lead.sale_incentive_paise : lead.lead_incentive_paise),
  };
}

export async function saveAttribution(c: Conn, orderId: number, a: Attribution) {
  await exec(c, `INSERT INTO order_attributions (order_id, promotion_id, version_id, partner_id, partner_retailer_id, owner_retailer_id, lead_id, source, product_id, qty, goods_paise, incentive_paise)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`, [orderId, a.promotion_id, a.version_id, a.partner_id, a.partner_retailer_id, a.owner_retailer_id, a.lead_id, a.source, a.product_id, a.qty, a.goods_paise, a.incentive_paise]);
}

/** An order called off before delivery earns nothing. */
export async function cancelAttribution(c: Conn, orderId: number) {
  await exec(c, "UPDATE order_attributions SET status = 'cancelled' WHERE order_id = ? AND status = 'open'", [orderId]);
}

// ---------------------------------------------------------------------------------------------
// Earning
// ---------------------------------------------------------------------------------------------

/**
 * Once an attributed order is delivered AND paid, the partner earns its incentive (held for the return window).
 * Caller holds the order lock; safe to call any number of times.
 */
export async function accrueIncentiveIfDue(c: Conn, orderId: number): Promise<{ partner: number; amount: number } | null> {
  const o = await q1<any>(c, 'SELECT id, status, payment_status, total_paise FROM store_orders WHERE id = ?', [orderId]);
  if (!o || o.status !== 'delivered' || o.payment_status !== 'paid') return null;
  const a = await q1<any>(c, "SELECT * FROM order_attributions WHERE order_id = ? AND status = 'open' FOR UPDATE", [orderId]);
  if (!a) return null;
  await exec(c, "UPDATE order_attributions SET status = 'earned' WHERE id = ?", [a.id]);
  if (a.lead_id) {
    // the order closes the lead it came from
    const l = await q1<any>(c, 'SELECT status FROM promotion_leads WHERE id = ? FOR UPDATE', [a.lead_id]);
    if (l && ['new', 'contacted'].includes(l.status)) {
      await exec(c, "UPDATE promotion_leads SET status = 'won', incentive_paise = ?, sale_amount_paise = ?, outcome_note = ?, closed_at = UTC_TIMESTAMP() WHERE id = ?", [a.incentive_paise, a.goods_paise, `App order #${orderId}`, a.lead_id]);
      await exec(c, 'INSERT INTO promotion_lead_events (lead_id, status, note, actor_id) VALUES (?,?,?,NULL)', [a.lead_id, 'won', `App order #${orderId}`]);
    }
    if (await q1(c, 'SELECT 1 FROM partner_incentives WHERE lead_id = ?', [a.lead_id])) return null;     // already paid on the lead
  }
  const amount = Number(a.incentive_paise);
  if (amount <= 0) return null;
  const s = await loadIncentiveSettings(c);
  const r = await exec(c, `INSERT INTO partner_incentives (txn_id, source, lead_id, order_id, promotion_id, partner_retailer_id, owner_retailer_id, original_paise, amount_paise, release_at, held_reason)
    VALUES (?,?,?,?,?,?,?,?,?, UTC_TIMESTAMP() + INTERVAL ? DAY, ?)`, [txnId(), 'order', a.lead_id, orderId, a.promotion_id, a.partner_retailer_id, a.owner_retailer_id, amount, amount, s.hold_days, await holdOf(c, Number(a.partner_retailer_id))]);
  await event(c, r.insertId, 'accrued', amount, `order #${orderId}`);
  return { partner: Number(a.partner_retailer_id), amount };
}

/** A lead the owner marked sold. Nothing if an app order already paid on this lead. */
export async function accrueLeadIncentive(c: Conn, lead: { id: number; promotion_id: number; partner_retailer_id: number; owner_retailer_id: number }, amount: number, actor: number) {
  if (amount <= 0) return null;
  if (await q1(c, 'SELECT 1 FROM partner_incentives WHERE lead_id = ?', [lead.id])) return null;
  const s = await loadIncentiveSettings(c);
  const r = await exec(c, `INSERT INTO partner_incentives (txn_id, source, lead_id, order_id, promotion_id, partner_retailer_id, owner_retailer_id, original_paise, amount_paise, release_at, held_reason)
    VALUES (?,?,?,NULL,?,?,?,?,?, UTC_TIMESTAMP() + INTERVAL ? DAY, ?)`, [txnId(), 'lead', lead.id, lead.promotion_id, lead.partner_retailer_id, lead.owner_retailer_id, amount, amount, s.hold_days, await holdOf(c, lead.partner_retailer_id)]);
  await event(c, r.insertId, 'accrued', amount, `lead #${lead.id}`, actor);
  return { id: r.insertId as number, amount };
}

export async function announceIncentive(orderId: number) {
  const row = await q1<any>(pool, 'SELECT pi.amount_paise, pi.partner_retailer_id, rs.name store FROM partner_incentives pi LEFT JOIN retailer_stores rs ON rs.retailer_id = pi.owner_retailer_id WHERE pi.order_id = ?', [orderId]);
  if (row && Number(row.amount_paise) > 0) notifyUsers([Number(row.partner_retailer_id)], 'Incentive earned', `₹${money(row.amount_paise)} on a sale you brought to ${row.store ?? 'a shop'}`, { type: 'partner_incentive' });
}

/** A refund on a delivered order shrinks its incentive in proportion; a full refund reverses it. Caller holds the order lock. */
export async function applyIncentiveRefund(c: Conn, order: any, refundedTotalPaise: number, actor: number) {
  const pi = await q1<any>(c, 'SELECT * FROM partner_incentives WHERE order_id = ? FOR UPDATE', [order.id]);
  if (!pi || pi.status === 'reversed' && !pi.payout_id) return null;
  const goods = Number(order.subtotal_paise) - Number(order.discount_paise);
  const next = incentiveAfterRefund(Number(pi.original_paise), goods, refundedTotalPaise);
  const status = next === 0 && !pi.payout_id ? 'reversed' : pi.status;
  await exec(c, 'UPDATE partner_incentives SET amount_paise = ?, status = ? WHERE id = ?', [next, status, pi.id]);
  await event(c, Number(pi.id), status === 'reversed' ? 'reversed' : 'refund', next - Number(pi.amount_paise), `refunded ₹${money(refundedTotalPaise)} in all`, actor);
  return next;
}

// ---------------------------------------------------------------------------------------------
// Maturing, wallets, dues
// ---------------------------------------------------------------------------------------------

/** pending -> available once the hold has passed AND the owner's payments cover it (oldest first). Idempotent. */
export async function releaseIncentives(c: Conn = pool) {
  const owners = await q<any>(c, "SELECT DISTINCT owner_retailer_id o FROM partner_incentives WHERE status = 'pending' AND release_at <= UTC_TIMESTAMP()");
  for (const { o } of owners) {
    const paid = Number((await q1<any>(c, "SELECT COALESCE(SUM(amount_paise),0) p FROM incentive_dues_payments WHERE owner_retailer_id = ? AND status = 'confirmed'", [o]))!.p);
    const all = await q<any>(c, 'SELECT id, amount_paise FROM partner_incentives WHERE owner_retailer_id = ? ORDER BY id', [o]);
    const covered = coveredFifo(all.map((r) => ({ id: Number(r.id), amount_paise: Number(r.amount_paise) })), paid);
    const ready = await q<any>(c, "SELECT id FROM partner_incentives WHERE owner_retailer_id = ? AND status = 'pending' AND release_at <= UTC_TIMESTAMP() AND held_reason IS NULL", [o]);
    for (const r of ready.filter((r) => covered.has(Number(r.id)))) {
      const u = await exec(c, "UPDATE partner_incentives SET status = 'available' WHERE id = ? AND status = 'pending'", [r.id]);
      if (u.affectedRows) await event(c, Number(r.id), 'released', 0, null);
    }
  }
}

/** Paid out too much (a refund after the payout), not yet taken back. */
export async function incentiveToRecover(c: Conn, partnerId: number) {
  const over = Number((await q1<any>(c, `SELECT COALESCE(SUM(GREATEST(pi.paid_paise - pi.amount_paise, 0)),0) v FROM partner_incentives pi
    JOIN incentive_payouts p ON p.id = pi.payout_id AND p.status IN ('requested','paid') WHERE pi.partner_retailer_id = ?`, [partnerId]))!.v);
  const taken = Number((await q1<any>(c, "SELECT COALESCE(SUM(recovered_paise),0) v FROM incentive_payouts WHERE partner_retailer_id = ? AND status IN ('requested','paid')", [partnerId]))!.v);
  return Math.max(0, over - taken);
}

export async function partnerWallet(c: Conn, partnerId: number) {
  const s = (await q1<any>(c, `SELECT
      COALESCE(SUM(CASE WHEN status = 'pending' THEN amount_paise END),0) pending,
      COALESCE(SUM(CASE WHEN status = 'available' AND payout_id IS NULL AND held_reason IS NULL THEN amount_paise END),0) available,
      COALESCE(SUM(CASE WHEN held_reason IS NOT NULL AND status <> 'reversed' AND payout_id IS NULL THEN amount_paise END),0) held,
      COALESCE(SUM(original_paise - amount_paise),0) reversed,
      COALESCE(SUM(CASE WHEN created_at >= DATE_FORMAT(UTC_TIMESTAMP() + INTERVAL 330 MINUTE, '%Y-%m-01') - INTERVAL 330 MINUTE THEN amount_paise END),0) this_month,
      COALESCE(SUM(amount_paise),0) earned, COUNT(*) sales
    FROM partner_incentives WHERE partner_retailer_id = ?`, [partnerId]))!;
  const p = (await q1<any>(c, `SELECT COALESCE(SUM(CASE WHEN status = 'paid' AND kind = 'upi' THEN amount_paise END),0) withdrawn,
      COALESCE(SUM(CASE WHEN status = 'paid' AND kind = 'app_credit' THEN amount_paise END),0) credited,
      COALESCE(SUM(CASE WHEN status = 'requested' THEN amount_paise END),0) requested FROM incentive_payouts WHERE partner_retailer_id = ?`, [partnerId]))!;
  const open = (await q1<any>(c, "SELECT COUNT(*) n, COALESCE(SUM(incentive_paise),0) v FROM order_attributions WHERE partner_retailer_id = ? AND status = 'open'", [partnerId]))!;
  const recover = await incentiveToRecover(c, partnerId);
  const available = Number(s.available);
  return {
    pending: Number(s.pending), available, held: Number(s.held), withdrawable: Math.max(0, available - recover), to_recover: recover, in_payout: Number(p.requested),
    withdrawn: Number(p.withdrawn), credited: Number(p.credited), reversed: Number(s.reversed), this_month: Number(s.this_month), earned: Number(s.earned), sales: Number(s.sales),
    open_orders: Number(open.n), open_orders_value: Number(open.v),
  };
}

export async function ownerIncentiveDues(c: Conn, ownerId: number) {
  const owed = Number((await q1<any>(c, 'SELECT COALESCE(SUM(amount_paise),0) v FROM partner_incentives WHERE owner_retailer_id = ?', [ownerId]))!.v);
  const pay = (await q1<any>(c, `SELECT COALESCE(SUM(CASE WHEN status = 'confirmed' THEN amount_paise END),0) paid, COALESCE(SUM(CASE WHEN status = 'pending' THEN amount_paise END),0) checking
    FROM incentive_dues_payments WHERE owner_retailer_id = ?`, [ownerId]))!;
  const paid = Number(pay.paid);
  return { owed, paid, checking: Number(pay.checking), outstanding: Math.max(0, owed - paid), credit: Math.max(0, paid - owed) };
}

// ---------------------------------------------------------------------------------------------
// Admin corrections (disputes, fraud)
// ---------------------------------------------------------------------------------------------

/** Cancels an incentive that should not stand (before it is paid out). Returns the row as it was. */
export async function reverseIncentive(c: Conn, id: number, reason: string, actor: number) {
  const r = await q1<any>(c, 'SELECT * FROM partner_incentives WHERE id = ? FOR UPDATE', [id]);
  if (!r) return null;
  if (r.payout_id) throw Object.assign(new Error('This incentive is already in a payout'), { status: 409, code: 'PAID_OUT' });
  if (r.status === 'reversed') throw Object.assign(new Error('Already reversed'), { status: 409, code: 'ALREADY_REVERSED' });
  await exec(c, "UPDATE partner_incentives SET amount_paise = 0, status = 'reversed' WHERE id = ?", [id]);
  await event(c, id, 'reversed', -Number(r.amount_paise), reason, actor);
  return r;
}

/** Puts an incentive on hold (reason) or lifts the hold (null). */
export async function holdIncentive(c: Conn, id: number, reason: string | null) {
  const u = await exec(c, "UPDATE partner_incentives SET held_reason = ? WHERE id = ? AND status <> 'reversed'", [reason, id]);
  return u.affectedRows > 0;
}
