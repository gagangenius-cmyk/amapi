import { Conn, exec, pool, q, q1 } from '../../db/pool';
import { notifyUsers } from '../../services/notify';
import { fromPaise } from '../../utils/money';
import { loadIncentiveSettings, releaseIncentives } from '../incentives/incentive.service';
import { maskPhone } from '../promotions/promo.service';
import { coinsAfterReversal, collusionPairs, FRAUD, istDay, reversalFlag, severityOf, Severity, weekKey } from './business.calc';

/*
 * Phase 4: fraud signals, admin corrections on coins, and the automated business alerts.
 */

const money = (p: unknown) => fromPaise(Number(p ?? 0));
export const shopNames = async (ids: number[]) => {
  const uniq = [...new Set(ids.filter(Boolean))];
  if (!uniq.length) return new Map<number, string>();
  const rows = await q<any>(pool, 'SELECT retailer_id, name FROM retailer_stores WHERE retailer_id IN (?)', [uniq]);
  return new Map<number, string>(rows.map((r) => [Number(r.retailer_id), String(r.name)]));
};

// ---------------------------------------------------------------------------------------------
// Fraud signals
// ---------------------------------------------------------------------------------------------

export interface Flag { type: string; severity: Severity; title: string; detail: string; retailers: { id: number; shop: string | null }[]; count: number; refs: number[] }

/** Patterns worth an admin's look in the last `days` days. Each is a hint, not a verdict: the admin decides. */
export async function fraudFlags(days: number): Promise<Flag[]> {
  const since = new Date(Date.now() - days * 86400_000);
  const raw: Omit<Flag, 'retailers' | 'severity'>[] & { ids?: number[] }[] = [];
  const add = (type: string, title: string, detail: string, ids: number[], count: number, refs: number[] = []) => (raw as any[]).push({ type, title, detail, ids, count, refs });

  // a partner giving its own number, or the owner's, as the customer
  for (const r of await q<any>(pool, `SELECT l.partner_retailer_id p, l.owner_retailer_id o, COUNT(*) n, GROUP_CONCAT(l.id ORDER BY l.id DESC) ids FROM promotion_leads l
      JOIN users pu ON pu.id = l.partner_retailer_id JOIN users ou ON ou.id = l.owner_retailer_id
      WHERE l.created_at >= ? AND (l.customer_phone = pu.phone OR l.customer_phone = ou.phone) GROUP BY l.partner_retailer_id, l.owner_retailer_id`, [since])) {
    add('self_lead', 'Lead with the shop’s own number', `${r.n} lead(s) where the customer number is the partner’s or the owner’s own`, [Number(r.p), Number(r.o)], Number(r.n), String(r.ids).split(',').slice(0, 20).map(Number));
  }
  // an app order with a partner code, placed from the partner's own number
  for (const r of await q<any>(pool, `SELECT a.partner_retailer_id p, a.owner_retailer_id o, COUNT(*) n, GROUP_CONCAT(a.order_id ORDER BY a.order_id DESC) ids FROM order_attributions a
      JOIN store_orders so ON so.id = a.order_id JOIN users pu ON pu.id = a.partner_retailer_id
      WHERE a.created_at >= ? AND so.customer_phone = pu.phone GROUP BY a.partner_retailer_id, a.owner_retailer_id`, [since])) {
    add('self_order', 'Partner ordered with own code', `${r.n} app order(s) placed from the partner’s own number`, [Number(r.p), Number(r.o)], Number(r.n), String(r.ids).split(',').slice(0, 20).map(Number));
  }
  // coins earned on orders placed from the Sub Retailer's own number
  for (const r of await q<any>(pool, `SELECT ce.holder_retailer_id h, ce.parent_retailer_id p, COUNT(*) n, GROUP_CONCAT(ce.id ORDER BY ce.id DESC) ids FROM coin_earnings ce
      JOIN store_orders so ON so.id = ce.order_id JOIN users hu ON hu.id = ce.holder_retailer_id
      WHERE ce.created_at >= ? AND so.customer_phone = hu.phone GROUP BY ce.holder_retailer_id, ce.parent_retailer_id`, [since])) {
    add('self_coins', 'Coins on own purchases', `${r.n} coin lot(s) from orders placed with the Sub Retailer’s own number`, [Number(r.h), Number(r.p)], Number(r.n), String(r.ids).split(',').slice(0, 20).map(Number));
  }
  // two shops marking each other's leads sold
  const won = await q<any>(pool, "SELECT owner_retailer_id owner, partner_retailer_id partner, COUNT(*) n FROM promotion_leads WHERE status = 'won' AND closed_at >= ? GROUP BY owner_retailer_id, partner_retailer_id", [since]);
  for (const p of collusionPairs(won.map((w) => ({ owner: Number(w.owner), partner: Number(w.partner), n: Number(w.n) })))) {
    add('collusion', 'Shops selling each other’s leads', `${p.ab} and ${p.ba} leads marked sold both ways`, [p.a, p.b], p.ab + p.ba);
  }
  // leads marked sold within minutes of being made
  for (const r of await q<any>(pool, `SELECT owner_retailer_id o, partner_retailer_id p, COUNT(*) n, GROUP_CONCAT(id ORDER BY id DESC) ids FROM promotion_leads
      WHERE status = 'won' AND closed_at >= ? AND TIMESTAMPDIFF(MINUTE, created_at, closed_at) < ? GROUP BY owner_retailer_id, partner_retailer_id HAVING n >= ?`, [since, FRAUD.FAST_WON_MINUTES, FRAUD.FAST_WON_COUNT])) {
    add('fast_won', 'Leads sold within minutes', `${r.n} leads marked sold less than ${FRAUD.FAST_WON_MINUTES} minutes after they were made`, [Number(r.o), Number(r.p)], Number(r.n), String(r.ids).split(',').slice(0, 20).map(Number));
  }
  // partners whose app orders mostly come to nothing
  for (const r of await q<any>(pool, `SELECT a.partner_retailer_id p, COUNT(*) n,
      SUM(a.status = 'cancelled' OR (pi.id IS NOT NULL AND pi.status = 'reversed')) bad FROM order_attributions a LEFT JOIN partner_incentives pi ON pi.order_id = a.order_id
      WHERE a.created_at >= ? AND a.status <> 'open' GROUP BY a.partner_retailer_id HAVING n >= ?`, [since, FRAUD.REVERSAL_MIN_ORDERS])) {
    const f = reversalFlag(Number(r.n), Number(r.bad));
    if (f.flagged) add('high_reversal', 'Many cancelled or refunded orders', `${r.bad} of ${r.n} app orders cancelled or fully refunded (${Math.round(f.rate * 100)}%)`, [Number(r.p)], Number(r.bad));
  }
  // too many leads in one day
  for (const r of await q<any>(pool, `SELECT partner_retailer_id p, DATE(created_at + INTERVAL 330 MINUTE) d, COUNT(*) n FROM promotion_leads WHERE created_at >= ?
      GROUP BY partner_retailer_id, d HAVING n >= ? ORDER BY n DESC LIMIT 50`, [since, FRAUD.LEAD_BURST_PER_DAY])) {
    add('lead_burst', 'Very many leads in a day', `${r.n} leads on ${String(r.d instanceof Date ? r.d.toISOString().slice(0, 10) : r.d)}`, [Number(r.p)], Number(r.n));
  }
  // one customer number given by several partners
  for (const r of await q<any>(pool, `SELECT customer_phone ph, COUNT(DISTINCT partner_retailer_id) partners, GROUP_CONCAT(DISTINCT partner_retailer_id) ids FROM promotion_leads WHERE created_at >= ?
      GROUP BY customer_phone HAVING partners >= ? ORDER BY partners DESC LIMIT 50`, [since, FRAUD.SHARED_CUSTOMER_PARTNERS])) {
    add('shared_customer', 'Same customer from many partners', `Customer ${maskPhone(String(r.ph))} given by ${r.partners} different shops`, String(r.ids).split(',').map(Number), Number(r.partners));
  }

  const names = await shopNames((raw as any[]).flatMap((f) => f.ids));
  const order: Record<Severity, number> = { high: 0, medium: 1, low: 2 };
  return (raw as any[]).map((f) => ({
    type: f.type, severity: severityOf(f.type), title: f.title, detail: f.detail, count: f.count, refs: f.refs,
    retailers: [...new Set<number>(f.ids)].map((id) => ({ id, shop: names.get(id) ?? null })),
  })).sort((a, b) => order[a.severity] - order[b.severity] || b.count - a.count);
}

// ---------------------------------------------------------------------------------------------
// Coins: admin corrections
// ---------------------------------------------------------------------------------------------

/** Takes back the unspent coins of one lot (fraud or a dispute). Spent coins already given show as "to recover" in the wallet. */
export async function reverseCoinEarning(c: Conn, id: number, reason: string, actor: number) {
  const e = await q1<any>(c, 'SELECT * FROM coin_earnings WHERE id = ? FOR UPDATE', [id]);
  if (!e) return null;
  if (!['pending', 'available'].includes(e.status)) throw Object.assign(new Error(`These coins are already ${e.status}`), { status: 409, code: 'NOT_REVERSIBLE' });
  const left = coinsAfterReversal(Number(e.coins), Number(e.expired_coins));
  await exec(c, "UPDATE coin_earnings SET coins = ?, status = 'reversed' WHERE id = ?", [left, id]);
  await exec(c, 'INSERT INTO coin_events (parent_retailer_id, holder_retailer_id, earning_id, kind, coins, note, actor_id) VALUES (?,?,?,?,?,?,?)',
    [e.parent_retailer_id, e.holder_retailer_id, id, 'refund', left - Number(e.coins), `reversed by AAYME: ${reason}`, actor]);
  return e;
}

export async function holdCoinEarning(c: Conn, id: number, reason: string | null) {
  const u = await exec(c, "UPDATE coin_earnings SET held_reason = ? WHERE id = ? AND status IN ('pending','available')", [reason, id]);
  return u.affectedRows > 0;
}

/** Freezes (reason) or frees (null) all of a retailer's rewards that are not yet paid out, and every new one while the hold stands. */
export async function setRewardHold(c: Conn, retailerId: number, reason: string | null, actor: number) {
  if (reason) {
    await exec(c, 'INSERT INTO reward_holds (retailer_id, reason, held_by) VALUES (?,?,?) ON DUPLICATE KEY UPDATE reason = VALUES(reason), held_by = VALUES(held_by)', [retailerId, reason, actor]);
    await exec(c, "UPDATE partner_incentives SET held_reason = ? WHERE partner_retailer_id = ? AND status IN ('pending','available') AND payout_id IS NULL", [reason, retailerId]);
    await exec(c, "UPDATE coin_earnings SET held_reason = ? WHERE holder_retailer_id = ? AND status = 'pending'", [reason, retailerId]);
  } else {
    await exec(c, 'DELETE FROM reward_holds WHERE retailer_id = ?', [retailerId]);
    await exec(c, 'UPDATE partner_incentives SET held_reason = NULL WHERE partner_retailer_id = ? AND held_reason IS NOT NULL', [retailerId]);
    await exec(c, 'UPDATE coin_earnings SET held_reason = NULL WHERE holder_retailer_id = ? AND held_reason IS NOT NULL', [retailerId]);
  }
}

// ---------------------------------------------------------------------------------------------
// Automated alerts (once a day: Vercel cron, or node-cron on a long-running server)
// ---------------------------------------------------------------------------------------------

/** Sends `title/body` to `user` unless this alert already went out for this key. */
async function once(kind: string, user: number, ref: string, title: string, body: string, data: Record<string, unknown>) {
  const r = await exec(pool, 'INSERT IGNORE INTO business_alerts_sent (kind, user_id, ref, day) VALUES (?,?,?,?)', [kind, user, ref, istDay()]);
  if (!r.affectedRows) return 0;
  await notifyUsers([user], title, body, data);
  return 1;
}

export async function runBusinessAlerts() {
  const week = weekKey();
  const sent: Record<string, number> = {};
  const count = (k: string, n: number) => { sent[k] = (sent[k] ?? 0) + n; };

  // owners: leads nobody has called for a day, and leads about to expire
  for (const r of await q<any>(pool, "SELECT owner_retailer_id o, COUNT(*) n FROM promotion_leads WHERE status = 'new' AND created_at <= UTC_TIMESTAMP() - INTERVAL 1 DAY AND expires_at > UTC_TIMESTAMP() GROUP BY owner_retailer_id")) {
    count('leads_waiting', await once('leads_waiting', Number(r.o), '', 'Leads waiting', `${r.n} customer${Number(r.n) > 1 ? 's are' : ' is'} waiting for your call. Call them before the lead expires.`, { type: 'business_lead' }));
  }
  for (const r of await q<any>(pool, "SELECT owner_retailer_id o, COUNT(*) n FROM promotion_leads WHERE status IN ('new','contacted') AND expires_at > UTC_TIMESTAMP() AND expires_at <= UTC_TIMESTAMP() + INTERVAL 2 DAY GROUP BY owner_retailer_id")) {
    count('leads_expiring', await once('leads_expiring', Number(r.o), '', 'Leads expiring soon', `${r.n} lead${Number(r.n) > 1 ? 's' : ''} expire in 2 days. Mark them sold or not sold.`, { type: 'business_lead' }));
  }
  // owners: offers ending in 3 days
  for (const r of await q<any>(pool, `SELECT p.id, p.owner_retailer_id o, p.title FROM promotions p JOIN promotion_versions v ON v.id = p.current_version_id
      WHERE p.status = 'active' AND v.valid_until > UTC_TIMESTAMP() AND v.valid_until <= UTC_TIMESTAMP() + INTERVAL 3 DAY`)) {
    count('promo_ending', await once('promo_ending', Number(r.o), `p${r.id}`, 'Offer ending soon', `"${r.title}" ends in 3 days. Edit it to run longer.`, { type: 'promotion', id: r.id }));
  }
  // owners: partners waiting for their incentive because the owner has not paid (weekly)
  await releaseIncentives();
  for (const r of await q<any>(pool, `SELECT owner_retailer_id o, COUNT(DISTINCT partner_retailer_id) partners, SUM(amount_paise) v FROM partner_incentives
      WHERE status = 'pending' AND held_reason IS NULL AND release_at <= UTC_TIMESTAMP() GROUP BY owner_retailer_id`)) {
    count('dues_reminder', await once('dues_reminder', Number(r.o), week, 'Partners are waiting', `${r.partners} partner shop${Number(r.partners) > 1 ? 's are' : ' is'} waiting for ₹${money(r.v)} of incentive. Pay your dues to release it.`, { type: 'incentive_dues' }));
  }
  // partners: money ready to withdraw (weekly)
  const s = await loadIncentiveSettings(pool);
  for (const r of await q<any>(pool, `SELECT pi.partner_retailer_id p, SUM(pi.amount_paise) v FROM partner_incentives pi
      WHERE pi.status = 'available' AND pi.payout_id IS NULL AND pi.held_reason IS NULL
        AND NOT EXISTS (SELECT 1 FROM incentive_payouts x WHERE x.partner_retailer_id = pi.partner_retailer_id AND x.status = 'requested')
      GROUP BY pi.partner_retailer_id HAVING v >= ?`, [s.min_payout_paise])) {
    count('can_withdraw', await once('can_withdraw', Number(r.p), week, 'Incentive ready', `₹${money(r.v)} is ready to withdraw to your UPI.`, { type: 'partner_incentive' }));
  }
  // Sub Retailers: coins expiring within a week (weekly)
  for (const r of await q<any>(pool, `SELECT holder_retailer_id h, parent_retailer_id p, SUM(coins - expired_coins) n FROM coin_earnings
      WHERE status = 'available' AND expires_at > UTC_TIMESTAMP() AND expires_at <= UTC_TIMESTAMP() + INTERVAL 7 DAY GROUP BY holder_retailer_id, parent_retailer_id HAVING n > 0`)) {
    count('coins_expiring', await once('coins_expiring', Number(r.h), `${week}:${r.p}`, 'Coins expiring', `Up to ${r.n} coins expire this week if not used.`, { type: 'coins' }));
  }
  return sent;
}
