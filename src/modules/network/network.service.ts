import { Conn, exec, pool, q, q1 } from '../../db/pool';
import { notifyUsers } from '../../services/notify';
import { fromPaise } from '../../utils/money';
import { parentOf, planActive } from '../subretail/relations';
import { afterRefund, coveredByPayments, Rate, rateFor, splitOrder } from './network.calc';

/*
 * Customer network commission: who owns a customer, what a cross-store order owes, and the two wallets
 * (the owner's earnings, and the seller's commission dues to the company). The money rules themselves are in network.calc.ts.
 */

export interface NetworkSettings { enabled: boolean; total_bps: number; owner_bps: number; min_order_paise: number; hold_days: number; min_payout_paise: number }

export async function loadSettings(c: Conn): Promise<NetworkSettings> {
  const s = await q1<any>(c, 'SELECT * FROM network_commission_settings WHERE id = 1');
  return {
    enabled: !!(s?.enabled ?? 1), total_bps: Number(s?.total_bps ?? 400), owner_bps: Number(s?.owner_bps ?? 150),
    min_order_paise: Number(s?.min_order_paise ?? 0), hold_days: Number(s?.hold_days ?? 7), min_payout_paise: Number(s?.min_payout_paise ?? 10000),
  };
}

export async function loadRates(c: Conn): Promise<Map<string, Rate>> {
  const rows = await q<any>(c, 'SELECT category, total_bps, owner_bps FROM network_commission_rates');
  return new Map(rows.map((r) => [String(r.category).trim().toLowerCase(), { total_bps: Number(r.total_bps), owner_bps: Number(r.owner_bps) }]));
}

// ---------------------------------------------------------------------------------------------
// Ownership
// ---------------------------------------------------------------------------------------------

/** Records the owner unless the customer already has one (first valid claim wins). Returns true when this call made the claim. */
export async function claimOwner(c: Conn, customerId: number, retailerId: number, source: 'qr_signup' | 'retailer_added' | 'qr_scan'): Promise<boolean> {
  const r = await exec(c, 'INSERT IGNORE INTO customer_owners (customer_id, owner_retailer_id, source) VALUES (?,?,?)', [customerId, retailerId, source]);
  return r.affectedRows === 1;
}

/**
 * At sign-up: the store whose QR the customer used, else the retailer who had already added this phone number
 * to their customer list (by hand, at the counter, or by QR) first. Customers who only ORDERED from a store are not claimed by it.
 */
export async function ownerOnSignup(c: Conn, customerId: number, phone: string, qrRetailerId: number | null) {
  if (qrRetailerId) return claimOwner(c, customerId, qrRetailerId, 'qr_signup');
  const first = await q1<any>(c, "SELECT retailer_id FROM store_customers WHERE phone = ? AND source IN ('manual','counter','qr') ORDER BY id LIMIT 1", [phone]);
  return first ? claimOwner(c, customerId, Number(first.retailer_id), 'retailer_added') : false;
}

export const ownerOf = async (c: Conn, customerId: number) =>
  (await q1<any>(c, 'SELECT owner_retailer_id FROM customer_owners WHERE customer_id = ?', [customerId]))?.owner_retailer_id as number | undefined;

/**
 * When an order is placed: is it a network order, and at what rates? Null when the switch is off, the customer has no owner,
 * or the customer is buying from their own owner's store.
 */
export async function orderSnapshot(c: Conn, customerId: number, sellerId: number) {
  const s = await loadSettings(c);
  if (!s.enabled) return null;
  const owner = await ownerOf(c, customerId);
  if (!owner || Number(owner) === Number(sellerId)) return null;
  // a Sub Retailer's customer buying from its own Main Retailer earns the Sub Retailer coins instead (subretail/coins.service.ts)
  if ((await parentOf(c, Number(owner))) === Number(sellerId)) return null;
  const rates = await loadRates(c);
  return { ownerId: Number(owner), rateOf: (category: string | null) => rateFor(category, rates, { total_bps: s.total_bps, owner_bps: s.owner_bps }) };
}

// ---------------------------------------------------------------------------------------------
// Accrual, refunds, release
// ---------------------------------------------------------------------------------------------

const event = (c: Conn, id: number, kind: string, total: number, owner: number, note: string | null, actor: number | null = null) =>
  exec(c, 'INSERT INTO network_commission_events (commission_id, kind, total_delta_paise, owner_delta_paise, note, actor_id) VALUES (?,?,?,?,?,?)', [id, kind, total, owner, note, actor]);

/**
 * Called whenever an online order may have become delivered AND paid. Runs inside the caller's transaction, with the
 * order row already locked; safe to call any number of times (one commission per order, by a unique key).
 */
export async function accrueIfDue(c: Conn, orderId: number): Promise<{ id: number; owner: number; total: number } | null> {
  const o = await q1<any>(c, 'SELECT * FROM store_orders WHERE id = ?', [orderId]);
  if (!o || o.channel !== 'online' || o.status !== 'delivered' || o.payment_status !== 'paid' || !o.owner_retailer_id || !o.customer_id) return null;
  if (Number(o.owner_retailer_id) === Number(o.retailer_id)) return null;
  if (await q1(c, 'SELECT 1 FROM network_commissions WHERE order_id = ?', [orderId])) return null;
  const items = await q<any>(c, 'SELECT line_total_paise, gst_rate_bps, commission_bps, owner_bps FROM store_order_items WHERE order_id = ?', [orderId]);
  const s = await loadSettings(c);
  const split = splitOrder(items.map((i) => ({ line_total_paise: Number(i.line_total_paise), gst_rate_bps: i.gst_rate_bps == null ? null : Number(i.gst_rate_bps), commission_bps: i.commission_bps == null ? null : Number(i.commission_bps), owner_bps: i.owner_bps == null ? null : Number(i.owner_bps) })), Number(o.discount_paise));
  if (split.total <= 0 || split.base < s.min_order_paise) return null;
  // the owner earns only while their AAYME plan is on (a Sub Retailer's comes from its Main Retailer); otherwise the seller is not charged the owner's part
  const ownerActive = await planActive(c, Number(o.owner_retailer_id));
  const owner = ownerActive ? split.owner : 0;
  const total = ownerActive ? split.total : split.company;
  if (total <= 0) return null;
  const r = await exec(c, `INSERT INTO network_commissions (order_id, seller_retailer_id, owner_retailer_id, customer_id, base_paise, original_total_paise, original_owner_paise, total_paise, owner_paise, company_paise, owner_status, forfeit_reason, release_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?, UTC_TIMESTAMP() + INTERVAL ? DAY)`,
    [orderId, o.retailer_id, o.owner_retailer_id, o.customer_id, split.base, total, owner, total, owner, total - owner, ownerActive ? 'pending' : 'forfeited', ownerActive ? null : 'Owner subscription not active', s.hold_days]);
  await event(c, r.insertId, 'accrued', total, owner, ownerActive ? null : 'owner share forfeited: subscription not active');
  return { id: r.insertId, owner, total };
}

/** Tells the owner they earned something (outside the transaction). */
export async function announceAccrual(orderId: number) {
  const row = await q1<any>(pool, 'SELECT nc.owner_paise, nc.owner_retailer_id, rs.name store FROM network_commissions nc JOIN retailer_stores rs ON rs.retailer_id = nc.seller_retailer_id WHERE nc.order_id = ?', [orderId]);
  if (row && Number(row.owner_paise) > 0) notifyUsers([Number(row.owner_retailer_id)], 'Network earning', `₹${fromPaise(Number(row.owner_paise))} from your customer's order at ${row.store}`, { type: 'network_earning' });
}

/** A refund on a delivered order (goods only) shrinks its commission in proportion. Caller holds the order lock. */
export async function applyRefund(c: Conn, order: any, refundedTotalPaise: number, actor: number) {
  const nc = await q1<any>(c, 'SELECT * FROM network_commissions WHERE order_id = ? FOR UPDATE', [order.id]);
  if (!nc) return null;
  const goods = Number(order.subtotal_paise) - Number(order.discount_paise);
  const next = afterRefund({ total: Number(nc.original_total_paise), owner: Number(nc.original_owner_paise) }, goods, refundedTotalPaise);
  const status = (nc.owner_status === 'pending' || nc.owner_status === 'available') && next.owner === 0 && Number(nc.original_owner_paise) > 0 && !nc.payout_id ? 'reversed' : nc.owner_status;
  await exec(c, 'UPDATE network_commissions SET total_paise = ?, owner_paise = ?, company_paise = ?, owner_status = ? WHERE id = ?', [next.total, next.owner, next.company, status, nc.id]);
  await event(c, nc.id, 'refund', next.total - Number(nc.total_paise), next.owner - Number(nc.owner_paise), `refunded ₹${fromPaise(refundedTotalPaise)} in all`, actor);
  return next;
}

/**
 * Moves owner shares from pending to available once the hold period has passed AND the seller has paid the commission
 * (oldest commissions are covered first). Cheap and idempotent: called before any wallet is read, so no scheduler is needed.
 */
export async function releaseMatured(c: Conn = pool) {
  const sellers = await q<any>(c, "SELECT DISTINCT seller_retailer_id s FROM network_commissions WHERE owner_status = 'pending' AND release_at <= UTC_TIMESTAMP()");
  for (const { s } of sellers) {
    const paid = Number((await q1<any>(c, "SELECT COALESCE(SUM(amount_paise),0) p FROM network_dues_payments WHERE seller_retailer_id = ? AND status = 'confirmed'", [s]))!.p);
    const all = await q<any>(c, 'SELECT id, total_paise FROM network_commissions WHERE seller_retailer_id = ? ORDER BY id', [s]);
    const covered = coveredByPayments(all.map((r) => ({ id: Number(r.id), total_paise: Number(r.total_paise) })), paid);
    const ready = await q<any>(c, "SELECT id, owner_paise FROM network_commissions WHERE seller_retailer_id = ? AND owner_status = 'pending' AND release_at <= UTC_TIMESTAMP()", [s]);
    for (const r of ready.filter((r) => covered.has(Number(r.id)))) {
      const u = await exec(c, "UPDATE network_commissions SET owner_status = 'available' WHERE id = ? AND owner_status = 'pending'", [r.id]);
      if (u.affectedRows) await event(c, Number(r.id), 'released', 0, 0, null);
    }
  }
}

// ---------------------------------------------------------------------------------------------
// Wallets
// ---------------------------------------------------------------------------------------------

/** What an owner has been paid too much after later refunds, not yet taken back from a payout. */
export async function toRecover(c: Conn, ownerId: number) {
  const over = Number((await q1<any>(c, `SELECT COALESCE(SUM(GREATEST(nc.paid_owner_paise - nc.owner_paise, 0)),0) v FROM network_commissions nc
    JOIN network_payouts p ON p.id = nc.payout_id AND p.status IN ('requested','paid') WHERE nc.owner_retailer_id = ?`, [ownerId]))!.v);
  const taken = Number((await q1<any>(c, "SELECT COALESCE(SUM(recovered_paise),0) v FROM network_payouts WHERE owner_retailer_id = ? AND status IN ('requested','paid')", [ownerId]))!.v);
  return Math.max(0, over - taken);
}

export async function ownerWallet(c: Conn, ownerId: number) {
  const s = (await q1<any>(c, `SELECT
      COALESCE(SUM(CASE WHEN owner_status = 'pending' THEN owner_paise END),0) pending,
      COALESCE(SUM(CASE WHEN owner_status = 'available' AND payout_id IS NULL THEN owner_paise END),0) available,
      COALESCE(SUM(CASE WHEN owner_status <> 'forfeited' THEN original_owner_paise - owner_paise END),0) reversed,
      COALESCE(SUM(CASE WHEN owner_status = 'forfeited' THEN 1 END),0) forfeited_orders,
      COALESCE(SUM(CASE WHEN owner_status <> 'forfeited' AND created_at >= DATE_FORMAT(UTC_TIMESTAMP() + INTERVAL 330 MINUTE, '%Y-%m-01') - INTERVAL 330 MINUTE THEN owner_paise END),0) this_month,
      COUNT(*) orders
    FROM network_commissions WHERE owner_retailer_id = ?`, [ownerId]))!;
  const p = (await q1<any>(c, `SELECT COALESCE(SUM(CASE WHEN status = 'paid' THEN amount_paise END),0) withdrawn, COALESCE(SUM(CASE WHEN status = 'requested' THEN amount_paise END),0) requested
    FROM network_payouts WHERE owner_retailer_id = ?`, [ownerId]))!;
  const recover = await toRecover(c, ownerId);
  const available = Number(s.available);
  return {
    pending: Number(s.pending), available, withdrawable: Math.max(0, available - recover), to_recover: recover, in_payout: Number(p.requested),
    withdrawn: Number(p.withdrawn), reversed: Number(s.reversed), this_month: Number(s.this_month), cross_store_orders: Number(s.orders), forfeited_orders: Number(s.forfeited_orders),
  };
}

export async function sellerDues(c: Conn, sellerId: number) {
  const owed = Number((await q1<any>(c, 'SELECT COALESCE(SUM(total_paise),0) v FROM network_commissions WHERE seller_retailer_id = ?', [sellerId]))!.v);
  const pay = (await q1<any>(c, `SELECT COALESCE(SUM(CASE WHEN status = 'confirmed' THEN amount_paise END),0) paid, COALESCE(SUM(CASE WHEN status = 'pending' THEN amount_paise END),0) checking
    FROM network_dues_payments WHERE seller_retailer_id = ?`, [sellerId]))!;
  const paid = Number(pay.paid);
  return { owed, paid, checking: Number(pay.checking), outstanding: Math.max(0, owed - paid), credit: Math.max(0, paid - owed) };
}

export const pct = (bps: number) => Number((bps / 100).toFixed(2));
