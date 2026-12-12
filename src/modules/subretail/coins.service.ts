import crypto from 'crypto';
import { Conn, exec, pool, q, q1 } from '../../db/pool';
import { notifyUsers } from '../../services/notify';
import { AppError } from '../../utils/errors';
import { fromPaise } from '../../utils/money';
import { ownerOf } from '../network/network.service';
import { CoinRules, coinsAfterRefund, coinsFor, coinValue, DEFAULT_RULES, expireFifo } from './coins.calc';
import { parentOf } from './relations';

/*
 * The Main Retailer's coins: earned by a Sub Retailer when the Sub Retailer's customers buy the Main Retailer's goods online,
 * spent only at the Main Retailer's shop. Lots (coin_earnings) and spends (coin_redemptions) are separate tables, and every
 * change is written to coin_events. The money rules themselves are in coins.calc.ts.
 */

export const RESERVE_MINUTES = 30;
export const txnId = (prefix: 'CE' | 'CR') => prefix + crypto.randomBytes(9).toString('hex').toUpperCase();

export async function loadRules(c: Conn, parentId: number): Promise<CoinRules> {
  const r = await q1<any>(c, 'SELECT * FROM coin_rules WHERE retailer_id = ?', [parentId]);
  if (!r) return { ...DEFAULT_RULES };
  return {
    enabled: !!r.enabled, coins_per_100: Number(r.coins_per_100), coin_value_paise: Number(r.coin_value_paise), hold_days: Number(r.hold_days),
    expiry_days: r.expiry_days == null ? null : Number(r.expiry_days), min_redeem_coins: Number(r.min_redeem_coins),
  };
}

const event = (c: Conn, e: { parent: number; holder: number; earning?: number | null; redemption?: number | null; kind: string; coins: number; note?: string | null; actor?: number | null }) =>
  exec(c, 'INSERT INTO coin_events (parent_retailer_id, holder_retailer_id, earning_id, redemption_id, kind, coins, note, actor_id) VALUES (?,?,?,?,?,?,?,?)',
    [e.parent, e.holder, e.earning ?? null, e.redemption ?? null, e.kind, e.coins, e.note ?? null, e.actor ?? null]);

// ---------------------------------------------------------------------------------------------
// Earning
// ---------------------------------------------------------------------------------------------

/**
 * When an order is placed: does it earn coins, and at what rate? Only when the customer belongs to a Sub Retailer of the
 * selling shop and that shop has coins switched on.
 */
export async function coinSnapshot(c: Conn, customerId: number, sellerId: number): Promise<{ earnerId: number; per100: number } | null> {
  const owner = await ownerOf(c, customerId);
  if (!owner || Number(owner) === Number(sellerId)) return null;
  if ((await parentOf(c, Number(owner))) !== Number(sellerId)) return null;
  const rules = await loadRules(c, sellerId);
  return rules.enabled ? { earnerId: Number(owner), per100: rules.coins_per_100 } : null;
}

/**
 * Called whenever an online order may have become delivered AND paid (same places as the network commission). Runs in the
 * caller's transaction with the order row locked; safe to call any number of times (one lot per order, by a unique key).
 */
export async function accrueCoinsIfDue(c: Conn, orderId: number): Promise<{ holder: number; coins: number } | null> {
  const o = await q1<any>(c, 'SELECT * FROM store_orders WHERE id = ?', [orderId]);
  if (!o || o.channel !== 'online' || o.status !== 'delivered' || o.payment_status !== 'paid' || !o.coin_earner_id || !o.coins_per_100) return null;
  if (await q1(c, 'SELECT 1 FROM coin_earnings WHERE order_id = ?', [orderId])) return null;
  const items = await q<any>(c, 'SELECT line_total_paise, coin_eligible FROM store_order_items WHERE order_id = ?', [orderId]);
  const { base, coins } = coinsFor(items.map((i) => ({ line_total_paise: Number(i.line_total_paise), coin_eligible: Number(i.coin_eligible ?? 0) })), Number(o.discount_paise), Number(o.coins_per_100));
  if (coins <= 0) return null;
  const rules = await loadRules(c, Number(o.retailer_id));
  const hold = (await q1<any>(c, 'SELECT reason FROM reward_holds WHERE retailer_id = ?', [o.coin_earner_id]))?.reason ?? null;     // an admin hold on this Sub Retailer
  const r = await exec(c, `INSERT INTO coin_earnings (txn_id, order_id, parent_retailer_id, holder_retailer_id, customer_id, base_paise, original_coins, coins, release_at, held_reason)
    VALUES (?,?,?,?,?,?,?,?, UTC_TIMESTAMP() + INTERVAL ? DAY, ?)`, [txnId('CE'), orderId, o.retailer_id, o.coin_earner_id, o.customer_id, base, coins, coins, rules.hold_days, hold]);
  await event(c, { parent: Number(o.retailer_id), holder: Number(o.coin_earner_id), earning: r.insertId, kind: 'earned', coins, note: `order #${orderId}` });
  return { holder: Number(o.coin_earner_id), coins };
}

/** Tells the Sub Retailer they earned coins (outside the transaction). */
export async function announceCoins(orderId: number) {
  const row = await q1<any>(pool, 'SELECT ce.coins, ce.holder_retailer_id, rs.name store FROM coin_earnings ce JOIN retailer_stores rs ON rs.retailer_id = ce.parent_retailer_id WHERE ce.order_id = ?', [orderId]);
  if (row && Number(row.coins) > 0) notifyUsers([Number(row.holder_retailer_id)], 'Coins earned', `${row.coins} coins from your customer's order at ${row.store}`, { type: 'coins_earned' });
}

/** A refund on a delivered order shrinks its coins in proportion; a full refund reverses them. Caller holds the order lock. */
export async function applyCoinRefund(c: Conn, order: any, refundedTotalPaise: number, actor: number) {
  const ce = await q1<any>(c, 'SELECT * FROM coin_earnings WHERE order_id = ? FOR UPDATE', [order.id]);
  if (!ce || ce.status === 'reversed') return null;
  const goods = Number(order.subtotal_paise) - Number(order.discount_paise);
  const next = coinsAfterRefund(Number(ce.original_coins), goods, refundedTotalPaise);
  if (next === Number(ce.coins)) return next;
  const status = next <= 0 ? 'reversed' : ce.status;
  await exec(c, 'UPDATE coin_earnings SET coins = ?, expired_coins = LEAST(expired_coins, ?), status = ? WHERE id = ?', [next, next, status, ce.id]);
  await event(c, { parent: Number(ce.parent_retailer_id), holder: Number(ce.holder_retailer_id), earning: Number(ce.id), kind: 'refund', coins: next - Number(ce.coins), note: `refunded ₹${fromPaise(refundedTotalPaise)} on order #${order.id}`, actor });
  return next;
}

// ---------------------------------------------------------------------------------------------
// Keeping the books current (cheap and idempotent: run before any wallet is read or coins are spent, so no scheduler is needed)
// ---------------------------------------------------------------------------------------------

export async function settle(c: Conn, holder: number, parent: number) {
  // reservations nobody used go back
  for (const r of await q<any>(c, "SELECT id, coins FROM coin_redemptions WHERE holder_retailer_id = ? AND parent_retailer_id = ? AND status = 'reserved' AND expires_at <= UTC_TIMESTAMP()", [holder, parent])) {
    const u = await exec(c, "UPDATE coin_redemptions SET status = 'expired' WHERE id = ? AND status = 'reserved'", [r.id]);
    if (u.affectedRows) await event(c, { parent, holder, redemption: Number(r.id), kind: 'cancelled', coins: Number(r.coins), note: 'code not used in time' });
  }
  // lots past the hold period can be spent; the expiry clock starts now
  const rules = await loadRules(c, parent);
  for (const l of await q<any>(c, "SELECT id, coins FROM coin_earnings WHERE holder_retailer_id = ? AND parent_retailer_id = ? AND status = 'pending' AND release_at <= UTC_TIMESTAMP() AND held_reason IS NULL", [holder, parent])) {
    const u = await exec(c, `UPDATE coin_earnings SET status = 'available', expires_at = ${rules.expiry_days ? 'UTC_TIMESTAMP() + INTERVAL ? DAY' : 'NULL'} WHERE id = ? AND status = 'pending'`,
      rules.expiry_days ? [rules.expiry_days, l.id] : [l.id]);
    if (u.affectedRows) await event(c, { parent, holder, earning: Number(l.id), kind: 'released', coins: Number(l.coins) });
  }
  // unspent coins past their expiry date expire, oldest first
  const lots = await q<any>(c, "SELECT id, coins, expired_coins, expires_at FROM coin_earnings WHERE holder_retailer_id = ? AND parent_retailer_id = ? AND status IN ('available','expired')", [holder, parent]);
  if (!lots.some((l) => l.expires_at)) return;
  const spent = await spentCoins(c, holder, parent);
  const { expire } = expireFifo(lots.map((l) => ({ id: Number(l.id), coins: Number(l.coins), expired_coins: Number(l.expired_coins), expires_at: l.expires_at ? new Date(l.expires_at) : null })), spent, new Date());
  for (const e of expire) {
    await exec(c, "UPDATE coin_earnings SET expired_coins = expired_coins + ?, status = IF(coins - (expired_coins) <= 0, 'expired', status) WHERE id = ?", [e.coins, e.id]);
    await event(c, { parent, holder, earning: e.id, kind: 'expired', coins: -e.coins });
  }
}

const spentCoins = async (c: Conn, holder: number, parent: number) =>
  Number((await q1<any>(c, "SELECT COALESCE(SUM(coins),0) v FROM coin_redemptions WHERE holder_retailer_id = ? AND parent_retailer_id = ? AND status IN ('reserved','redeemed')", [holder, parent]))!.v);

export interface Wallet { pending: number; available: number; to_recover: number; reserved: number; redeemed: number; expired: number; reversed: number; earned: number; coin_value_paise: number; available_value_paise: number }

/** A Sub Retailer's coins at one Main Retailer. Call settle() first. */
export async function wallet(c: Conn, holder: number, parent: number): Promise<Wallet> {
  const e = (await q1<any>(c, `SELECT
      COALESCE(SUM(CASE WHEN status = 'pending' THEN coins END),0) pending,
      COALESCE(SUM(CASE WHEN status IN ('available','expired') THEN coins - expired_coins END),0) usable,
      COALESCE(SUM(expired_coins),0) expired,
      COALESCE(SUM(original_coins - coins),0) reversed,
      COALESCE(SUM(original_coins),0) earned
    FROM coin_earnings WHERE holder_retailer_id = ? AND parent_retailer_id = ?`, [holder, parent]))!;
  const r = (await q1<any>(c, `SELECT COALESCE(SUM(CASE WHEN status = 'reserved' THEN coins END),0) reserved, COALESCE(SUM(CASE WHEN status = 'redeemed' THEN coins END),0) redeemed
    FROM coin_redemptions WHERE holder_retailer_id = ? AND parent_retailer_id = ?`, [holder, parent]))!;
  const rules = await loadRules(c, parent);
  const balance = Number(e.usable) - Number(r.reserved) - Number(r.redeemed);
  const available = Math.max(0, balance);
  return {
    pending: Number(e.pending), available, to_recover: Math.max(0, -balance), reserved: Number(r.reserved), redeemed: Number(r.redeemed),
    expired: Number(e.expired), reversed: Number(e.reversed), earned: Number(e.earned), coin_value_paise: rules.coin_value_paise, available_value_paise: coinValue(available, rules.coin_value_paise),
  };
}

// ---------------------------------------------------------------------------------------------
// Spending
// ---------------------------------------------------------------------------------------------

/** The Sub Retailer sets coins aside and gets a 6-digit code to show at the Main Retailer's counter. Runs in a transaction. */
export async function reserve(c: Conn, holder: number, parent: number, coins: number) {
  await q1(c, 'SELECT id FROM users WHERE id = ? FOR UPDATE', [holder]);          // one spend at a time per Sub Retailer: no double spending
  await settle(c, holder, parent);
  const rules = await loadRules(c, parent);
  const w = await wallet(c, holder, parent);
  if (coins < rules.min_redeem_coins) throw new AppError(409, 'BELOW_MINIMUM', `Spend at least ${rules.min_redeem_coins} coins at a time`);
  if (coins > w.available) throw new AppError(409, 'NOT_ENOUGH_COINS', `You have ${w.available} coins to spend`);
  for (let tries = 0; tries < 8; tries++) {
    const code = String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
    if (await q1(c, "SELECT 1 FROM coin_redemptions WHERE parent_retailer_id = ? AND code = ? AND status = 'reserved'", [parent, code])) continue;
    const r = await exec(c, `INSERT INTO coin_redemptions (txn_id, parent_retailer_id, holder_retailer_id, code, coins, value_paise, expires_at)
      VALUES (?,?,?,?,?,?, UTC_TIMESTAMP() + INTERVAL ? MINUTE)`, [txnId('CR'), parent, holder, code, coins, coinValue(coins, rules.coin_value_paise), RESERVE_MINUTES]);
    await event(c, { parent, holder, redemption: r.insertId, kind: 'reserved', coins: -coins, actor: holder });
    return (await q1<any>(c, 'SELECT * FROM coin_redemptions WHERE id = ?', [r.insertId]))!;
  }
  throw new AppError(503, 'TRY_AGAIN', 'Could not make a code. Try again.');
}

export const presentRedemption = (r: any, extra: Record<string, unknown> = {}) => ({
  id: r.id, txn_id: r.txn_id, code: r.code, coins: Number(r.coins), value: fromPaise(Number(r.value_paise)), status: r.status,
  expires_at: r.expires_at, redeemed_at: r.redeemed_at, note: r.note, created_at: r.created_at, ...extra,
});

export const presentEarning = (e: any, extra: Record<string, unknown> = {}) => ({
  id: e.id, txn_id: e.txn_id, order_id: e.order_id, coins: Number(e.coins), original_coins: Number(e.original_coins), expired_coins: Number(e.expired_coins),
  base: fromPaise(Number(e.base_paise)), status: e.status, release_at: e.release_at, expires_at: e.expires_at, created_at: e.created_at, ...extra,
});
