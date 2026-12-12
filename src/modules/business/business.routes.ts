import { Router } from 'express';
import { z } from 'zod';
import { Conn, exec, pool, q, q1, withTx } from '../../db/pool';
import { notifyUsers } from '../../services/notify';
import { audit } from '../../utils/audit';
import { AppError, asyncHandler, notFound } from '../../utils/errors';
import { idParam } from '../../utils/http';
import { fromPaise } from '../../utils/money';
import { accrueLeadIncentive, holdIncentive, ownerIncentiveDues, partnerWallet, releaseIncentives, reverseIncentive } from '../incentives/incentive.service';
import { loadRules } from '../subretail/coins.service';
import { parentOf, planStatus } from '../subretail/relations';
import { conversionPct, mergeByPincode } from './business.calc';
import { fraudFlags, holdCoinEarning, reverseCoinEarning, runBusinessAlerts, setRewardHold, shopNames } from './business.service';

/*
 * Phase 4: the business admin panel and disputes.
 *   admin    (inside the admin router):  /admin/business/*   overview, retailers & hierarchy, listings, promotions, coins, holds,
 *                                                             disputes, fraud signals, pincode and performance reports
 *   retailer (inside the store router):  /store/disputes     raise and follow my disputes
 *   cron     (no login, CRON_SECRET):    /api/v1/cron/business-alerts
 */
export const adminBusinessRouter = Router();
export const retailerDisputesRouter = Router();
export const cronRouter = Router();

const money = (p: unknown) => fromPaise(Number(p ?? 0));
const reasonBody = z.object({ reason: z.string().trim().min(3).max(200) });
const daysQ = z.object({ days: z.coerce.number().int().min(1).max(365).default(30) });
const sinceOf = (days: number) => new Date(Date.now() - days * 86400_000);
/** Errors thrown by shared helpers as { status, code } become API errors. */
const asApi = (e: any) => (e?.status === 409 ? new AppError(409, e.code, e.message) : e);

// =============================================================================================
// Overview
// =============================================================================================

adminBusinessRouter.get('/business/overview', asyncHandler(async (req, res) => {
  const { days } = daysQ.parse(req.query); const since = sinceOf(days);
  const one = async (sql: string, args: unknown[] = []) => (await q1<any>(pool, sql, args))!;
  const shops = await one('SELECT COUNT(*) total, SUM(rr.child_retailer_id IS NOT NULL) subs FROM retailer_stores rs LEFT JOIN retailer_relationships rr ON rr.child_retailer_id = rs.retailer_id');
  const listings = await one("SELECT COUNT(*) n, COALESCE(SUM(kind = 'service'),0) services, (SELECT COUNT(*) FROM store_products WHERE admin_hidden_reason IS NOT NULL AND deleted_at IS NULL) hidden FROM store_products WHERE deleted_at IS NULL AND is_active = 1");
  const promos = await one("SELECT COUNT(*) n FROM promotions p JOIN promotion_versions v ON v.id = p.current_version_id WHERE p.status = 'active' AND v.valid_until > UTC_TIMESTAMP()");
  const partners = await one("SELECT COUNT(*) n, COUNT(DISTINCT partner_retailer_id) shops FROM promotion_partners WHERE status = 'active'");
  const leads = await one("SELECT COUNT(*) n, COALESCE(SUM(status = 'won'),0) won FROM promotion_leads WHERE created_at >= ?", [since]);
  const orders = await one("SELECT COUNT(*) n, COALESCE(SUM(status = 'earned'),0) earned, COALESCE(SUM(goods_paise),0) goods FROM order_attributions WHERE created_at >= ?", [since]);
  const inc = await one('SELECT COALESCE(SUM(amount_paise),0) v FROM partner_incentives WHERE created_at >= ?', [since]);
  const coins = await one('SELECT COALESCE(SUM(original_coins),0) issued FROM coin_earnings WHERE created_at >= ?', [since]);
  const redeemed = await one("SELECT COALESCE(SUM(coins),0) n FROM coin_redemptions WHERE status = 'redeemed' AND created_at >= ?", [since]);
  const ops = await one(`SELECT (SELECT COUNT(*) FROM business_disputes WHERE status = 'open') disputes, (SELECT COUNT(*) FROM reward_holds) holds,
    (SELECT COUNT(*) FROM incentive_dues_payments WHERE status = 'pending') dues_to_check, (SELECT COUNT(*) FROM incentive_payouts WHERE status = 'requested') payouts_to_send`);
  res.json({
    days, retailers: Number(shops.total) - Number(shops.subs ?? 0), sub_retailers: Number(shops.subs ?? 0), listings: Number(listings.n), services: Number(listings.services), hidden_listings: Number(listings.hidden),
    active_promotions: Number(promos.n), partner_joins: Number(partners.n), partner_shops: Number(partners.shops),
    leads: Number(leads.n), leads_won: Number(leads.won), lead_conversion_pct: conversionPct(Number(leads.won), Number(leads.n)),
    app_orders: Number(orders.n), app_orders_earned: Number(orders.earned), app_order_goods: money(orders.goods), incentives: money(inc.v),
    coins_issued: Number(coins.issued), coins_redeemed: Number(redeemed.n),
    open_disputes: Number(ops.disputes), reward_holds: Number(ops.holds), dues_to_check: Number(ops.dues_to_check), payouts_to_send: Number(ops.payouts_to_send),
  });
}));

// =============================================================================================
// Retailers and the Sub Retailer hierarchy
// =============================================================================================

const RETAILER_SQL = `SELECT rs.retailer_id id, rs.name shop, rs.code, rs.pincode, u.name owner, u.phone, u.is_active, rr.parent_retailer_id parent_id, ps.name parent_shop,
    (SELECT COUNT(*) FROM retailer_relationships x WHERE x.parent_retailer_id = rs.retailer_id) subs, h.reason held
  FROM retailer_stores rs JOIN users u ON u.id = rs.retailer_id LEFT JOIN retailer_relationships rr ON rr.child_retailer_id = rs.retailer_id
  LEFT JOIN retailer_stores ps ON ps.retailer_id = rr.parent_retailer_id LEFT JOIN reward_holds h ON h.retailer_id = rs.retailer_id`;
const presentRetailer = (r: any) => ({
  id: r.id, shop: r.shop, code: r.code, pincode: r.pincode, owner: r.owner, phone: r.phone, is_active: !!r.is_active,
  role: r.parent_id ? 'sub' : 'main', parent: r.parent_id ? { id: r.parent_id, shop: r.parent_shop } : null, subs: Number(r.subs), held: r.held ?? null,
});

adminBusinessRouter.get('/business/retailers', asyncHandler(async (req, res) => {
  const b = z.object({ q: z.string().trim().max(60).optional(), role: z.enum(['main', 'sub']).optional(), held: z.coerce.boolean().optional(), limit: z.coerce.number().int().min(1).max(200).default(50), offset: z.coerce.number().int().min(0).default(0) }).parse(req.query);
  const where: string[] = []; const args: unknown[] = [];
  if (b.q) { where.push('(rs.name LIKE ? OR rs.code = ? OR u.phone LIKE ? OR u.name LIKE ? OR rs.pincode = ?)'); args.push(`%${b.q}%`, b.q.toUpperCase(), `%${b.q}%`, `%${b.q}%`, b.q); }
  if (b.role === 'sub') where.push('rr.child_retailer_id IS NOT NULL'); else if (b.role === 'main') where.push('rr.child_retailer_id IS NULL');
  if (b.held) where.push('h.retailer_id IS NOT NULL');
  const rows = await q<any>(pool, `${RETAILER_SQL} ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY rs.retailer_id DESC LIMIT ? OFFSET ?`, [...args, b.limit, b.offset]);
  res.json({ retailers: rows.map(presentRetailer) });
}));

adminBusinessRouter.get('/business/retailers/:id', asyncHandler(async (req, res) => {
  const id = idParam(req);
  const r = await q1<any>(pool, `${RETAILER_SQL} WHERE rs.retailer_id = ?`, [id]);
  if (!r) throw notFound('Retailer');
  await releaseIncentives();
  const subs = await q<any>(pool, `${RETAILER_SQL} WHERE rr.parent_retailer_id = ? ORDER BY rs.name LIMIT 500`, [id]);
  const history = await q<any>(pool, `SELECT h.*, ps.name parent_shop FROM retailer_relationship_history h LEFT JOIN retailer_stores ps ON ps.retailer_id = h.parent_retailer_id
    WHERE h.child_retailer_id = ? OR h.parent_retailer_id = ? ORDER BY h.id DESC LIMIT 50`, [id, id]);
  const asOwner = (await q1<any>(pool, `SELECT (SELECT COUNT(*) FROM promotions WHERE owner_retailer_id = ?) promotions, COUNT(*) leads, COALESCE(SUM(status = 'won'),0) won FROM promotion_leads WHERE owner_retailer_id = ?`, [id, id]))!;
  const asPartner = (await q1<any>(pool, `SELECT (SELECT COUNT(*) FROM promotion_partners WHERE partner_retailer_id = ? AND status = 'active') joined, COUNT(*) leads, COALESCE(SUM(status = 'won'),0) won FROM promotion_leads WHERE partner_retailer_id = ?`, [id, id]))!;
  const orders = (await q1<any>(pool, "SELECT COUNT(*) n, COALESCE(SUM(status = 'cancelled'),0) cancelled FROM order_attributions WHERE partner_retailer_id = ?", [id]))!;
  const w = await partnerWallet(pool, id); const d = await ownerIncentiveDues(pool, id);
  const rules = await loadRules(pool, id);
  const listings = (await q1<any>(pool, "SELECT COUNT(*) n, COALESCE(SUM(admin_hidden_reason IS NOT NULL),0) hidden FROM store_products WHERE retailer_id = ? AND deleted_at IS NULL", [id]))!;
  const disputes = (await q1<any>(pool, "SELECT COALESCE(SUM(raised_by = ?),0) raised, COALESCE(SUM(against_retailer_id = ?),0) against FROM business_disputes WHERE raised_by = ? OR against_retailer_id = ?", [id, id, id, id]))!;
  res.json({
    ...presentRetailer(r), plan: await planStatus(pool, id), subs_list: subs.map(presentRetailer),
    history: history.map((h) => ({ id: h.id, child_id: h.child_retailer_id, parent_id: h.parent_retailer_id, parent_shop: h.parent_shop, action: h.action, note: h.note, at: h.created_at })),
    coin_rules: { enabled: rules.enabled, coins_per_100: rules.coins_per_100, coin_value: money(rules.coin_value_paise), hold_days: rules.hold_days, expiry_days: rules.expiry_days },
    as_owner: { promotions: Number(asOwner.promotions), leads: Number(asOwner.leads), won: Number(asOwner.won), conversion_pct: conversionPct(Number(asOwner.won), Number(asOwner.leads)), owed: money(d.owed), outstanding: money(d.outstanding) },
    as_partner: { offers_joined: Number(asPartner.joined), leads: Number(asPartner.leads), won: Number(asPartner.won), conversion_pct: conversionPct(Number(asPartner.won), Number(asPartner.leads)), app_orders: Number(orders.n), cancelled_orders: Number(orders.cancelled), earned: money(w.earned), available: money(w.available), held: money(w.held), withdrawn: money(w.withdrawn) },
    listings: { total: Number(listings.n), hidden: Number(listings.hidden) }, disputes: { raised: Number(disputes.raised), against: Number(disputes.against) },
  });
}));

/** Moves a Sub Retailer to another Main Retailer, makes a retailer a Sub Retailer, or frees one (parent_code null). On the record, with a reason. */
adminBusinessRouter.put('/business/retailers/:id/parent', asyncHandler(async (req, res) => {
  const b = z.object({ parent_code: z.string().trim().max(20).nullable(), reason: z.string().trim().min(5).max(200) }).parse(req.body);
  const id = idParam(req); const actor = req.auth!.userId;
  const out = await withTx(async (c) => {
    const child = await q1<any>(c, 'SELECT rs.retailer_id FROM retailer_stores rs WHERE rs.retailer_id = ? FOR UPDATE', [id]);
    if (!child) throw notFound('Retailer');
    let parent: any = null;
    if (b.parent_code) {
      parent = await q1<any>(c, 'SELECT retailer_id, name FROM retailer_stores WHERE code = ?', [b.parent_code.toUpperCase()]);
      if (!parent) throw new AppError(404, 'PARENT_NOT_FOUND', 'No store has this code');
      if (Number(parent.retailer_id) === id) throw new AppError(409, 'SELF_PARENT', 'A store cannot be its own Main Retailer');
      if (await parentOf(c, Number(parent.retailer_id))) throw new AppError(409, 'PARENT_IS_SUB', 'That store is itself a Sub Retailer');
      if (Number((await q1<any>(c, 'SELECT COUNT(*) n FROM retailer_relationships WHERE parent_retailer_id = ?', [id]))!.n) > 0) throw new AppError(409, 'HAS_SUBS', 'This store has its own Sub Retailers. Move them first.');
    }
    const cur = await q1<any>(c, 'SELECT parent_retailer_id FROM retailer_relationships WHERE child_retailer_id = ? FOR UPDATE', [id]);
    if (cur && parent && Number(cur.parent_retailer_id) === Number(parent.retailer_id)) throw new AppError(409, 'SAME_PARENT', 'Already under this Main Retailer');
    if (!cur && !parent) throw new AppError(409, 'NO_PARENT', 'This store has no Main Retailer');
    if (cur) {
      await exec(c, 'DELETE FROM retailer_relationships WHERE child_retailer_id = ?', [id]);
      await exec(c, "INSERT INTO retailer_relationship_history (child_retailer_id, parent_retailer_id, action, actor_id, note) VALUES (?,?,'removed',?,?)", [id, cur.parent_retailer_id, actor, `AAYME: ${b.reason}`]);
    }
    if (parent) {
      await exec(c, 'INSERT INTO retailer_relationships (child_retailer_id, parent_retailer_id, created_by) VALUES (?,?,?)', [id, parent.retailer_id, actor]);
      await exec(c, "INSERT INTO retailer_relationship_history (child_retailer_id, parent_retailer_id, action, actor_id, note) VALUES (?,?,'linked',?,?)", [id, parent.retailer_id, actor, `AAYME: ${b.reason}`]);
    }
    return { from: cur ? Number(cur.parent_retailer_id) : null, to: parent ? Number(parent.retailer_id) : null, toName: parent?.name ?? null };
  });
  await audit(actor, 'business.parent_change', 'user', id, { ...out, reason: b.reason });
  notifyUsers([id], 'Main Retailer changed', out.to ? `Your store is now under ${out.toName}.` : 'Your store is no longer under a Main Retailer. It needs its own AAYME plan.', { type: 'network' });
  if (out.from) notifyUsers([out.from], 'Sub Retailer moved', 'AAYME moved one of your Sub Retailers.', { type: 'network' });
  if (out.to) notifyUsers([out.to], 'New Sub Retailer', 'AAYME added a Sub Retailer to your network.', { type: 'network' });
  res.json({ parent_id: out.to });
}));

/** Freeze or free all of a retailer's rewards (incentives and coins). */
adminBusinessRouter.post('/business/retailers/:id/hold', asyncHandler(async (req, res) => {
  const { reason } = reasonBody.parse(req.body); const id = idParam(req);
  if (!(await q1(pool, 'SELECT 1 FROM retailer_stores WHERE retailer_id = ?', [id]))) throw notFound('Retailer');
  await withTx((c) => setRewardHold(c, id, reason, req.auth!.userId));
  await audit(req.auth!.userId, 'business.reward_hold', 'user', id, { reason });
  notifyUsers([id], 'Rewards on hold', `AAYME is checking your incentives and coins: ${reason}`, { type: 'partner_incentive' });
  res.json({ held: reason });
}));
adminBusinessRouter.delete('/business/retailers/:id/hold', asyncHandler(async (req, res) => {
  const id = idParam(req);
  await withTx((c) => setRewardHold(c, id, null, req.auth!.userId));
  await releaseIncentives();
  await audit(req.auth!.userId, 'business.reward_release', 'user', id, {});
  notifyUsers([id], 'Rewards released', 'The hold on your incentives and coins has been lifted.', { type: 'partner_incentive' });
  res.json({ held: null });
}));

// =============================================================================================
// Listings (products and services)
// =============================================================================================

adminBusinessRouter.get('/business/listings', asyncHandler(async (req, res) => {
  const b = z.object({ q: z.string().trim().max(60).optional(), kind: z.enum(['product', 'service']).optional(), hidden: z.coerce.boolean().optional(), retailer_id: z.coerce.number().int().positive().optional(), limit: z.coerce.number().int().min(1).max(200).default(50), offset: z.coerce.number().int().min(0).default(0) }).parse(req.query);
  const where = ['p.deleted_at IS NULL']; const args: unknown[] = [];
  if (b.q) { where.push('(p.name LIKE ? OR p.category LIKE ? OR rs.name LIKE ?)'); args.push(`%${b.q}%`, `%${b.q}%`, `%${b.q}%`); }
  if (b.kind) { where.push('p.kind = ?'); args.push(b.kind); }
  if (b.hidden) where.push('p.admin_hidden_reason IS NOT NULL');
  if (b.retailer_id) { where.push('p.retailer_id = ?'); args.push(b.retailer_id); }
  const rows = await q<any>(pool, `SELECT p.id, p.retailer_id, p.name, p.kind, p.category, p.price_paise, p.mrp_paise, p.image_url, p.is_active, p.admin_hidden_reason, p.created_at, rs.name shop, rs.pincode
    FROM store_products p JOIN retailer_stores rs ON rs.retailer_id = p.retailer_id WHERE ${where.join(' AND ')} ORDER BY p.id DESC LIMIT ? OFFSET ?`, [...args, b.limit, b.offset]);
  res.json({ listings: rows.map((p) => ({ id: p.id, retailer_id: p.retailer_id, shop: p.shop, pincode: p.pincode, name: p.name, kind: p.kind, category: p.category, price: money(p.price_paise), mrp: p.mrp_paise == null ? null : money(p.mrp_paise), image_url: p.image_url, is_active: !!p.is_active, hidden_reason: p.admin_hidden_reason, created_at: p.created_at })) });
}));
adminBusinessRouter.post('/business/listings/:id/hide', asyncHandler(async (req, res) => {
  const { reason } = reasonBody.parse(req.body); const id = idParam(req);
  const p = await q1<any>(pool, 'SELECT id, retailer_id, name FROM store_products WHERE id = ? AND deleted_at IS NULL', [id]);
  if (!p) throw notFound('Listing');
  await exec(pool, 'UPDATE store_products SET is_active = 0, admin_hidden_reason = ? WHERE id = ?', [reason, id]);
  await audit(req.auth!.userId, 'business.listing_hide', 'store_products', id, { reason });
  notifyUsers([Number(p.retailer_id)], 'Listing taken down', `${p.name}: ${reason}`, { type: 'store_product', id });
  res.json({ hidden: true });
}));
adminBusinessRouter.post('/business/listings/:id/unhide', asyncHandler(async (req, res) => {
  const id = idParam(req);
  const p = await q1<any>(pool, 'SELECT id, retailer_id, name FROM store_products WHERE id = ? AND deleted_at IS NULL', [id]);
  if (!p) throw notFound('Listing');
  await exec(pool, 'UPDATE store_products SET admin_hidden_reason = NULL WHERE id = ?', [id]);       // the retailer switches it back on
  await audit(req.auth!.userId, 'business.listing_unhide', 'store_products', id, {});
  notifyUsers([Number(p.retailer_id)], 'Listing allowed again', `${p.name} can be switched on again from your products.`, { type: 'store_product', id });
  res.json({ hidden: false });
}));

// =============================================================================================
// Promotions
// =============================================================================================

adminBusinessRouter.get('/business/promotions', asyncHandler(async (req, res) => {
  const b = z.object({ status: z.enum(['active', 'paused', 'ended']).optional(), pincode: z.string().trim().regex(/^\d{6}$/).optional(), q: z.string().trim().max(60).optional(), limit: z.coerce.number().int().min(1).max(200).default(50), offset: z.coerce.number().int().min(0).default(0) }).parse(req.query);
  const where: string[] = []; const args: unknown[] = [];
  if (b.status) { where.push('p.status = ?'); args.push(b.status); }
  if (b.pincode) { where.push('(p.main_pincode = ? OR EXISTS (SELECT 1 FROM promotion_pincodes pp WHERE pp.promotion_id = p.id AND pp.pincode = ?))'); args.push(b.pincode, b.pincode); }
  if (b.q) { where.push('(p.title LIKE ? OR rs.name LIKE ?)'); args.push(`%${b.q}%`, `%${b.q}%`); }
  const rows = await q<any>(pool, `SELECT p.id, p.title, p.status, p.target_method, p.main_pincode, p.district, p.state, p.created_at, rs.name owner_shop, p.owner_retailer_id,
      v.price_paise, v.lead_incentive_paise, v.sale_incentive_paise, v.valid_until,
      (SELECT COUNT(*) FROM promotion_partners x WHERE x.promotion_id = p.id AND x.status = 'active') partners,
      (SELECT COUNT(*) FROM promotion_leads l WHERE l.promotion_id = p.id) leads, (SELECT COUNT(*) FROM promotion_leads l WHERE l.promotion_id = p.id AND l.status = 'won') won,
      (SELECT COUNT(*) FROM order_attributions a WHERE a.promotion_id = p.id AND a.status = 'earned') orders
    FROM promotions p LEFT JOIN promotion_versions v ON v.id = p.current_version_id LEFT JOIN retailer_stores rs ON rs.retailer_id = p.owner_retailer_id
    ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY p.id DESC LIMIT ? OFFSET ?`, [...args, b.limit, b.offset]);
  res.json({ promotions: rows.map((p) => ({
    id: p.id, title: p.title, status: p.status, owner_id: p.owner_retailer_id, owner_shop: p.owner_shop, target: p.target_method, pincode: p.main_pincode, district: p.district, state: p.state,
    price: money(p.price_paise), lead_incentive: money(p.lead_incentive_paise), sale_incentive: money(p.sale_incentive_paise), valid_until: p.valid_until,
    partners: Number(p.partners), leads: Number(p.leads), won: Number(p.won), app_orders: Number(p.orders), created_at: p.created_at,
  })) });
}));

adminBusinessRouter.post('/business/promotions/:id/status', asyncHandler(async (req, res) => {
  const b = z.object({ status: z.enum(['active', 'paused', 'ended']), reason: z.string().trim().min(3).max(200) }).parse(req.body);
  const id = idParam(req);
  const p = await q1<any>(pool, 'SELECT id, owner_retailer_id, title, status FROM promotions WHERE id = ?', [id]);
  if (!p) throw notFound('Promotion');
  if (p.status === 'ended') throw new AppError(409, 'ENDED', 'An ended promotion cannot change');
  await exec(pool, 'UPDATE promotions SET status = ? WHERE id = ?', [b.status, id]);
  await audit(req.auth!.userId, 'business.promotion_status', 'promotions', id, { from: p.status, to: b.status, reason: b.reason });
  notifyUsers([Number(p.owner_retailer_id)], b.status === 'active' ? 'Offer running again' : b.status === 'paused' ? 'Offer paused by AAYME' : 'Offer ended by AAYME', `${p.title}: ${b.reason}`, { type: 'promotion', id });
  res.json({ status: b.status });
}));

/** Pincode-wise control: pause every running offer based in, or aimed at, a pincode. */
adminBusinessRouter.post('/business/pincodes/:pincode/pause-promotions', asyncHandler(async (req, res) => {
  const { reason } = reasonBody.parse(req.body);
  const pin = String(req.params.pincode);
  if (!/^\d{6}$/.test(pin)) throw new AppError(400, 'BAD_PINCODE', 'Enter a 6-digit pincode');
  const rows = await q<any>(pool, `SELECT id, owner_retailer_id, title FROM promotions p WHERE p.status = 'active'
    AND (p.main_pincode = ? OR EXISTS (SELECT 1 FROM promotion_pincodes pp WHERE pp.promotion_id = p.id AND pp.pincode = ?))`, [pin, pin]);
  if (rows.length) await exec(pool, "UPDATE promotions SET status = 'paused' WHERE id IN (?)", [rows.map((r) => r.id)]);
  await audit(req.auth!.userId, 'business.pincode_pause', 'promotions', null, { pincode: pin, reason, ids: rows.map((r) => r.id) });
  for (const r of rows) notifyUsers([Number(r.owner_retailer_id)], 'Offer paused by AAYME', `${r.title}: ${reason}`, { type: 'promotion', id: r.id });
  res.json({ paused: rows.length });
}));

// =============================================================================================
// Coins and incentives: ledgers and per-entry corrections
// =============================================================================================

adminBusinessRouter.get('/business/coins', asyncHandler(async (req, res) => {
  const b = z.object({ retailer_id: z.coerce.number().int().positive().optional(), status: z.enum(['pending', 'available', 'expired', 'reversed']).optional(), held: z.coerce.boolean().optional(), limit: z.coerce.number().int().min(1).max(200).default(50), offset: z.coerce.number().int().min(0).default(0) }).parse(req.query);
  const where: string[] = []; const args: unknown[] = [];
  if (b.retailer_id) { where.push('(ce.holder_retailer_id = ? OR ce.parent_retailer_id = ?)'); args.push(b.retailer_id, b.retailer_id); }
  if (b.status) { where.push('ce.status = ?'); args.push(b.status); }
  if (b.held) where.push('ce.held_reason IS NOT NULL');
  const rows = await q<any>(pool, `SELECT ce.*, hs.name holder_shop, ps.name parent_shop FROM coin_earnings ce LEFT JOIN retailer_stores hs ON hs.retailer_id = ce.holder_retailer_id
    LEFT JOIN retailer_stores ps ON ps.retailer_id = ce.parent_retailer_id ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY ce.id DESC LIMIT ? OFFSET ?`, [...args, b.limit, b.offset]);
  res.json({ coins: rows.map((e) => ({ id: e.id, txn_id: e.txn_id, order_id: e.order_id, holder_id: e.holder_retailer_id, holder_shop: e.holder_shop, parent_id: e.parent_retailer_id, parent_shop: e.parent_shop,
    coins: Number(e.coins), original_coins: Number(e.original_coins), expired_coins: Number(e.expired_coins), status: e.status, held_reason: e.held_reason, release_at: e.release_at, expires_at: e.expires_at, created_at: e.created_at })) });
}));
adminBusinessRouter.post('/business/coins/:id/reverse', asyncHandler(async (req, res) => {
  const { reason } = reasonBody.parse(req.body); const id = idParam(req);
  const e = await withTx(async (c) => { try { return await reverseCoinEarning(c, id, reason, req.auth!.userId); } catch (x) { throw asApi(x); } });
  if (!e) throw notFound('Coins');
  await audit(req.auth!.userId, 'business.coins_reverse', 'coin_earnings', id, { coins: e.coins, reason });
  notifyUsers([Number(e.holder_retailer_id)], 'Coins taken back', `${e.coins} coins from order #${e.order_id}: ${reason}`, { type: 'coins' });
  res.json({ status: 'reversed' });
}));
adminBusinessRouter.post('/business/:what(coins|incentives)/:id/hold', asyncHandler(async (req, res) => {
  const b = z.object({ reason: z.string().trim().min(3).max(200).nullable() }).parse(req.body);
  const id = idParam(req); const coins = req.params.what === 'coins';
  const ok = await withTx((c) => (coins ? holdCoinEarning(c, id, b.reason) : holdIncentive(c, id, b.reason)));
  if (!ok) throw notFound(coins ? 'Coins' : 'Incentive');
  if (!b.reason) await releaseIncentives();
  await audit(req.auth!.userId, b.reason ? `business.${req.params.what}_hold` : `business.${req.params.what}_release`, coins ? 'coin_earnings' : 'partner_incentives', id, { reason: b.reason });
  res.json({ held: b.reason });
}));

/** The full trail of one financial entry: its own events and the audit log. */
async function historyOf(c: Conn, entity: 'incentive' | 'coin' | 'lead' | 'order', id: number) {
  const auditRows = (table: string) => q<any>(c, 'SELECT a.action, a.meta, a.created_at, u.name actor FROM audit_log a LEFT JOIN users u ON u.id = a.actor_id WHERE a.entity = ? AND a.entity_id = ? ORDER BY a.id DESC LIMIT 50', [table, id]);
  if (entity === 'incentive') {
    const row = await q1<any>(c, 'SELECT * FROM partner_incentives WHERE id = ?', [id]);
    const events = await q<any>(c, 'SELECT e.kind, e.delta_paise, e.note, e.created_at, u.name actor FROM partner_incentive_events e LEFT JOIN users u ON u.id = e.actor_id WHERE e.incentive_id = ? ORDER BY e.id', [id]);
    return { entry: row && { id: row.id, txn_id: row.txn_id, source: row.source, lead_id: row.lead_id, order_id: row.order_id, partner_id: row.partner_retailer_id, owner_id: row.owner_retailer_id, original: money(row.original_paise), amount: money(row.amount_paise), status: row.status, held_reason: row.held_reason, paid_out: !!row.payout_id },
      events: events.map((e) => ({ kind: e.kind, amount: money(e.delta_paise), note: e.note, actor: e.actor, at: e.created_at })), audit: await auditRows('partner_incentives') };
  }
  if (entity === 'coin') {
    const row = await q1<any>(c, 'SELECT * FROM coin_earnings WHERE id = ?', [id]);
    const events = await q<any>(c, 'SELECT e.kind, e.coins, e.note, e.created_at, u.name actor FROM coin_events e LEFT JOIN users u ON u.id = e.actor_id WHERE e.earning_id = ? ORDER BY e.id', [id]);
    return { entry: row && { id: row.id, txn_id: row.txn_id, order_id: row.order_id, holder_id: row.holder_retailer_id, parent_id: row.parent_retailer_id, coins: Number(row.coins), original_coins: Number(row.original_coins), status: row.status, held_reason: row.held_reason },
      events: events.map((e) => ({ kind: e.kind, coins: Number(e.coins), note: e.note, actor: e.actor, at: e.created_at })), audit: await auditRows('coin_earnings') };
  }
  if (entity === 'lead') {
    const row = await q1<any>(c, 'SELECT l.*, p.title FROM promotion_leads l JOIN promotions p ON p.id = l.promotion_id WHERE l.id = ?', [id]);
    const events = await q<any>(c, 'SELECT e.status, e.note, e.created_at, u.name actor FROM promotion_lead_events e LEFT JOIN users u ON u.id = e.actor_id WHERE e.lead_id = ? ORDER BY e.id', [id]);
    const inc = await q1<any>(c, 'SELECT id FROM partner_incentives WHERE lead_id = ?', [id]);
    return { entry: row && { id: row.id, promotion: row.title, kind: row.kind, source: row.source, customer: row.customer_name, phone: row.customer_phone, consent: row.consent_text, consent_at: row.consent_at, status: row.status, incentive: money(row.incentive_paise), sale_amount: row.sale_amount_paise == null ? null : money(row.sale_amount_paise), partner_id: row.partner_retailer_id, owner_id: row.owner_retailer_id, created_at: row.created_at, incentive_id: inc?.id ?? null },
      events: events.map((e) => ({ kind: e.status, note: e.note, actor: e.actor, at: e.created_at })), audit: await auditRows('promotion_leads') };
  }
  const o = await q1<any>(c, 'SELECT id, retailer_id, customer_name, customer_phone, status, payment_status, total_paise, refunded_paise, created_at FROM store_orders WHERE id = ?', [id]);
  const att = await q1<any>(c, 'SELECT * FROM order_attributions WHERE order_id = ?', [id]);
  const inc = await q1<any>(c, 'SELECT id, amount_paise, status FROM partner_incentives WHERE order_id = ?', [id]);
  const coin = await q1<any>(c, 'SELECT id, coins, status FROM coin_earnings WHERE order_id = ?', [id]);
  return { entry: o && { id: o.id, seller_id: o.retailer_id, customer: o.customer_name, phone: o.customer_phone, status: o.status, payment: o.payment_status, total: money(o.total_paise), refunded: money(o.refunded_paise), created_at: o.created_at,
      partner: att ? { partner_id: att.partner_retailer_id, via: att.source, lead_id: att.lead_id, incentive: money(att.incentive_paise), status: att.status } : null,
      incentive: inc ? { id: inc.id, amount: money(inc.amount_paise), status: inc.status } : null, coins: coin ? { id: coin.id, coins: Number(coin.coins), status: coin.status } : null },
    events: [], audit: await auditRows('store_orders') };
}

adminBusinessRouter.get('/business/history/:entity(incentive|coin|lead|order)/:id', asyncHandler(async (req, res) => {
  const h = await historyOf(pool, req.params.entity as any, idParam(req));
  if (!h.entry) throw notFound('Entry');
  res.json(h);
}));

// =============================================================================================
// Disputes
// =============================================================================================

const DISPUTE_SQL = `SELECT d.*, rs.name raised_shop, xs.name against_shop FROM business_disputes d LEFT JOIN retailer_stores rs ON rs.retailer_id = d.raised_by LEFT JOIN retailer_stores xs ON xs.retailer_id = d.against_retailer_id`;
const presentDispute = (d: any) => ({
  id: d.id, kind: d.kind, ref_id: d.ref_id, message: d.message, status: d.status, resolution: d.resolution, action: d.action,
  raised_by: d.raised_by, raised_shop: d.raised_shop ?? undefined, against_id: d.against_retailer_id, against_shop: d.against_shop ?? undefined, created_at: d.created_at, resolved_at: d.resolved_at,
});

/** Which retailer a claim is against, after checking the caller is part of it. */
async function disputeParty(me: number, kind: string, ref: number | null): Promise<number | null> {
  if (kind === 'other' || ref == null) return null;
  const pair = async (sql: string, a: string, b: string) => {
    const r = await q1<any>(pool, sql, [ref]);
    if (!r || (Number(r[a]) !== me && Number(r[b]) !== me)) throw notFound(kind === 'coin' ? 'Coins' : kind[0].toUpperCase() + kind.slice(1));
    return Number(r[a]) === me ? Number(r[b]) : Number(r[a]);
  };
  if (kind === 'lead') return pair('SELECT partner_retailer_id p, owner_retailer_id o FROM promotion_leads WHERE id = ?', 'p', 'o');
  if (kind === 'incentive') return pair('SELECT partner_retailer_id p, owner_retailer_id o FROM partner_incentives WHERE id = ?', 'p', 'o');
  if (kind === 'coin') return pair('SELECT holder_retailer_id p, parent_retailer_id o FROM coin_earnings WHERE id = ?', 'p', 'o');
  return pair('SELECT o.retailer_id o, COALESCE(a.partner_retailer_id, ce.holder_retailer_id) p FROM store_orders o LEFT JOIN order_attributions a ON a.order_id = o.id LEFT JOIN coin_earnings ce ON ce.order_id = o.id WHERE o.id = ?', 'p', 'o');
}

retailerDisputesRouter.post('/disputes', asyncHandler(async (req, res) => {
  const b = z.object({ kind: z.enum(['lead', 'incentive', 'order', 'coin', 'other']), ref_id: z.number().int().positive().nullable().optional(), message: z.string().trim().min(10, 'Tell us what went wrong in a few words').max(1000) }).parse(req.body);
  const me = req.auth!.userId;
  if (b.kind !== 'other' && !b.ref_id) throw new AppError(400, 'REF_REQUIRED', 'Pick the lead, incentive, order or coins this is about');
  const against = await disputeParty(me, b.kind, b.ref_id ?? null);
  if (await q1(pool, "SELECT 1 FROM business_disputes WHERE raised_by = ? AND kind = ? AND ref_id <=> ? AND status = 'open'", [me, b.kind, b.ref_id ?? null])) throw new AppError(409, 'ALREADY_OPEN', 'You already have an open claim about this');
  const r = await exec(pool, 'INSERT INTO business_disputes (raised_by, kind, ref_id, against_retailer_id, message) VALUES (?,?,?,?,?)', [me, b.kind, b.ref_id ?? null, against, b.message]);
  await audit(me, 'business.dispute_raised', 'business_disputes', r.insertId, { kind: b.kind, ref: b.ref_id ?? null });
  if (against) notifyUsers([against], 'A claim was raised', 'A shop asked AAYME to check a lead, sale or reward with you. AAYME will look into it.', { type: 'dispute', id: r.insertId });
  res.status(201).json({ id: r.insertId, status: 'open' });
}));
retailerDisputesRouter.get('/disputes', asyncHandler(async (req, res) => {
  const me = req.auth!.userId;
  const rows = await q<any>(pool, `${DISPUTE_SQL} WHERE d.raised_by = ? OR d.against_retailer_id = ? ORDER BY d.id DESC LIMIT 100`, [me, me]);
  res.json({ disputes: rows.map((d) => ({ ...presentDispute(d), mine: Number(d.raised_by) === me, raised_by: undefined, against_id: undefined })) });
}));

adminBusinessRouter.get('/business/disputes', asyncHandler(async (req, res) => {
  const { status } = z.object({ status: z.enum(['open', 'resolved', 'rejected']).default('open') }).parse(req.query);
  res.json({ disputes: (await q<any>(pool, `${DISPUTE_SQL} WHERE d.status = ? ORDER BY d.id ${status === 'open' ? 'ASC' : 'DESC'} LIMIT 200`, [status])).map(presentDispute) });
}));
adminBusinessRouter.get('/business/disputes/:id', asyncHandler(async (req, res) => {
  const d = await q1<any>(pool, `${DISPUTE_SQL} WHERE d.id = ?`, [idParam(req)]);
  if (!d) throw notFound('Dispute');
  const entity = ({ lead: 'lead', incentive: 'incentive', order: 'order', coin: 'coin' } as const)[d.kind as 'lead'];
  res.json({ ...presentDispute(d), history: entity && d.ref_id ? await historyOf(pool, entity, Number(d.ref_id)) : null });
}));

/**
 * Settles a dispute, optionally correcting the money at the same time:
 *   award_lead         the lead becomes sold and the partner gets its incentive (the owner is charged)
 *   reverse_incentive  the incentive on this lead / order / incentive is cancelled
 *   reverse_coins      the coins on this order / coin lot are taken back
 *   hold / release     the incentive or coins wait (or stop waiting) while more is checked
 */
adminBusinessRouter.post('/business/disputes/:id/resolve', asyncHandler(async (req, res) => {
  const b = z.object({ status: z.enum(['resolved', 'rejected']), resolution: z.string().trim().min(3).max(1000), action: z.enum(['none', 'award_lead', 'reverse_incentive', 'reverse_coins', 'hold', 'release']).default('none') }).parse(req.body);
  const id = idParam(req); const actor = req.auth!.userId;
  const d = await withTx(async (c) => {
    const row = await q1<any>(c, 'SELECT * FROM business_disputes WHERE id = ? FOR UPDATE', [id]);
    if (!row) throw notFound('Dispute');
    if (row.status !== 'open') throw new AppError(409, 'ALREADY_DECIDED', `This dispute is already ${row.status}`);
    const ref = row.ref_id == null ? null : Number(row.ref_id);
    const need = (ok: boolean, msg: string) => { if (!ok) throw new AppError(409, 'BAD_ACTION', msg); };
    const incentiveId = async () => {
      if (row.kind === 'incentive') return ref;
      const col = row.kind === 'lead' ? 'lead_id' : row.kind === 'order' ? 'order_id' : null;
      return col && ref ? Number((await q1<any>(c, `SELECT id FROM partner_incentives WHERE ${col} = ?`, [ref]))?.id ?? 0) || null : null;
    };
    const coinId = async () => (row.kind === 'coin' ? ref : row.kind === 'order' && ref ? Number((await q1<any>(c, 'SELECT id FROM coin_earnings WHERE order_id = ?', [ref]))?.id ?? 0) || null : null);
    try {
      if (b.action === 'award_lead') {
        need(row.kind === 'lead' && !!ref, 'Only a lead can be awarded');
        const l = await q1<any>(c, 'SELECT * FROM promotion_leads WHERE id = ? FOR UPDATE', [ref]);
        need(!!l && l.status !== 'won', 'This lead is already sold');
        const v = (await q1<any>(c, 'SELECT lead_incentive_paise, sale_incentive_paise FROM promotion_versions WHERE id = ?', [l.version_id]))!;
        const amount = Number(l.kind === 'direct' ? v.sale_incentive_paise : v.lead_incentive_paise);
        await exec(c, "UPDATE promotion_leads SET status = 'won', incentive_paise = ?, outcome_note = ?, closed_at = UTC_TIMESTAMP() WHERE id = ?", [amount, `AAYME dispute #${id}`, ref]);
        await exec(c, 'INSERT INTO promotion_lead_events (lead_id, status, note, actor_id) VALUES (?,?,?,?)', [ref, 'won', `AAYME dispute #${id}: ${b.resolution}`.slice(0, 255), actor]);
        await accrueLeadIncentive(c, { id: ref!, promotion_id: Number(l.promotion_id), partner_retailer_id: Number(l.partner_retailer_id), owner_retailer_id: Number(l.owner_retailer_id) }, amount, actor);
      } else if (b.action === 'reverse_incentive') {
        const iid = await incentiveId(); need(!!iid, 'There is no incentive on this');
        await reverseIncentive(c, iid!, `dispute #${id}: ${b.resolution}`.slice(0, 255), actor);
      } else if (b.action === 'reverse_coins') {
        const cid = await coinId(); need(!!cid, 'There are no coins on this');
        await reverseCoinEarning(c, cid!, `dispute #${id}`, actor);
      } else if (b.action === 'hold' || b.action === 'release') {
        const reason = b.action === 'hold' ? `dispute #${id}` : null;
        const iid = await incentiveId(); const cid = await coinId();
        need(!!iid || !!cid, 'There is no incentive or coins on this');
        if (iid) await holdIncentive(c, iid, reason);
        if (cid) await holdCoinEarning(c, cid, reason);
      }
    } catch (e) { throw asApi(e); }
    await exec(c, 'UPDATE business_disputes SET status = ?, resolution = ?, action = ?, resolved_by = ?, resolved_at = UTC_TIMESTAMP() WHERE id = ?', [b.status, b.resolution, b.action, actor, id]);
    return row;
  });
  if (b.action === 'release') await releaseIncentives();
  await audit(actor, `business.dispute_${b.status}`, 'business_disputes', id, { action: b.action, resolution: b.resolution });
  const parties = [Number(d.raised_by), Number(d.against_retailer_id || 0)].filter(Boolean);
  notifyUsers(parties, b.status === 'resolved' ? 'Claim resolved' : 'Claim closed', b.resolution, { type: 'dispute', id });
  res.json({ status: b.status, action: b.action });
}));

// =============================================================================================
// Fraud signals and reports
// =============================================================================================

adminBusinessRouter.get('/business/fraud', asyncHandler(async (req, res) => {
  const { days } = daysQ.parse(req.query);
  res.json({ days, flags: await fraudFlags(days) });
}));

/** By pincode: shops, offers, partners, leads, sales and incentive. Offers, leads and sales count where the offering shop is. */
adminBusinessRouter.get('/business/pincodes', asyncHandler(async (req, res) => {
  const { days } = daysQ.parse(req.query); const since = sinceOf(days);
  const keys = ['shops', 'sub_shops', 'offers', 'partner_joins', 'leads', 'won', 'app_orders', 'incentive_paise'] as const;
  const rows = mergeByPincode(keys, {
    shops: await q<any>(pool, 'SELECT pincode, COUNT(*) n FROM retailer_stores GROUP BY pincode'),
    sub_shops: await q<any>(pool, 'SELECT rs.pincode, COUNT(*) n FROM retailer_relationships rr JOIN retailer_stores rs ON rs.retailer_id = rr.child_retailer_id GROUP BY rs.pincode'),
    offers: await q<any>(pool, 'SELECT main_pincode pincode, COUNT(*) n FROM promotions WHERE created_at >= ? GROUP BY main_pincode', [since]),
    partner_joins: await q<any>(pool, 'SELECT rs.pincode, COUNT(*) n FROM promotion_partners pp JOIN retailer_stores rs ON rs.retailer_id = pp.partner_retailer_id WHERE pp.accepted_at >= ? GROUP BY rs.pincode', [since]),
    leads: await q<any>(pool, 'SELECT p.main_pincode pincode, COUNT(*) n FROM promotion_leads l JOIN promotions p ON p.id = l.promotion_id WHERE l.created_at >= ? GROUP BY p.main_pincode', [since]),
    won: await q<any>(pool, "SELECT p.main_pincode pincode, COUNT(*) n FROM promotion_leads l JOIN promotions p ON p.id = l.promotion_id WHERE l.created_at >= ? AND l.status = 'won' GROUP BY p.main_pincode", [since]),
    app_orders: await q<any>(pool, "SELECT p.main_pincode pincode, COUNT(*) n FROM order_attributions a JOIN promotions p ON p.id = a.promotion_id WHERE a.created_at >= ? AND a.status = 'earned' GROUP BY p.main_pincode", [since]),
    incentive_paise: await q<any>(pool, 'SELECT p.main_pincode pincode, SUM(pi.amount_paise) n FROM partner_incentives pi JOIN promotions p ON p.id = pi.promotion_id WHERE pi.created_at >= ? GROUP BY p.main_pincode', [since]),
  });
  const pins = rows.map((r) => r.pincode);
  const dir = pins.length ? await q<any>(pool, 'SELECT pincode, district, state FROM pincode_directory WHERE pincode IN (?)', [pins]) : [];
  const area = new Map(dir.map((d) => [String(d.pincode), d]));
  res.json({ days, pincodes: rows
    .map((r) => ({ ...r, incentive_paise: undefined, incentive: money(r.incentive_paise), conversion_pct: conversionPct(r.won, r.leads), district: area.get(r.pincode)?.district ?? null, state: area.get(r.pincode)?.state ?? null }))
    .sort((a, b) => b.leads - a.leads || b.shops - a.shops).slice(0, 300) });
}));

/** Who is doing well: top offering shops, top partners and top coin networks in the period. */
adminBusinessRouter.get('/business/performance', asyncHandler(async (req, res) => {
  const b = daysQ.extend({ limit: z.coerce.number().int().min(1).max(100).default(20) }).parse(req.query); const since = sinceOf(b.days);
  const owners = await q<any>(pool, `SELECT l.owner_retailer_id id, COUNT(*) leads, SUM(l.status = 'won') won, SUM(l.status IN ('new','contacted')) open,
      (SELECT COUNT(*) FROM promotions p WHERE p.owner_retailer_id = l.owner_retailer_id AND p.created_at >= ?) offers,
      (SELECT COALESCE(SUM(amount_paise),0) FROM partner_incentives pi WHERE pi.owner_retailer_id = l.owner_retailer_id AND pi.created_at >= ?) incentive
    FROM promotion_leads l WHERE l.created_at >= ? GROUP BY l.owner_retailer_id ORDER BY won DESC, leads DESC LIMIT ?`, [since, since, since, b.limit]);
  const partners = await q<any>(pool, `SELECT l.partner_retailer_id id, COUNT(*) leads, SUM(l.status = 'won') won,
      (SELECT COUNT(*) FROM order_attributions a WHERE a.partner_retailer_id = l.partner_retailer_id AND a.created_at >= ? AND a.status = 'earned') orders,
      (SELECT COALESCE(SUM(amount_paise),0) FROM partner_incentives pi WHERE pi.partner_retailer_id = l.partner_retailer_id AND pi.created_at >= ?) earned
    FROM promotion_leads l WHERE l.created_at >= ? GROUP BY l.partner_retailer_id ORDER BY earned DESC, won DESC LIMIT ?`, [since, since, since, b.limit]);
  const coinNets = await q<any>(pool, `SELECT ce.parent_retailer_id id, COUNT(DISTINCT ce.holder_retailer_id) subs, SUM(ce.original_coins) issued,
      (SELECT COALESCE(SUM(coins),0) FROM coin_redemptions r WHERE r.parent_retailer_id = ce.parent_retailer_id AND r.status = 'redeemed' AND r.created_at >= ?) redeemed
    FROM coin_earnings ce WHERE ce.created_at >= ? GROUP BY ce.parent_retailer_id ORDER BY issued DESC LIMIT ?`, [since, since, b.limit]);
  const names = await shopNames([...owners, ...partners, ...coinNets].map((r) => Number(r.id)));
  res.json({
    days: b.days,
    owners: owners.map((r) => ({ id: r.id, shop: names.get(Number(r.id)) ?? null, offers: Number(r.offers), leads: Number(r.leads), won: Number(r.won), open: Number(r.open), conversion_pct: conversionPct(Number(r.won), Number(r.leads)), incentive: money(r.incentive) })),
    partners: partners.map((r) => ({ id: r.id, shop: names.get(Number(r.id)) ?? null, leads: Number(r.leads), won: Number(r.won), conversion_pct: conversionPct(Number(r.won), Number(r.leads)), app_orders: Number(r.orders), earned: money(r.earned) })),
    coin_networks: coinNets.map((r) => ({ id: r.id, shop: names.get(Number(r.id)) ?? null, subs: Number(r.subs), issued: Number(r.issued), redeemed: Number(r.redeemed) })),
  });
}));

/** Runs the alerts now (also what the daily cron calls). */
adminBusinessRouter.post('/business/alerts/run', asyncHandler(async (req, res) => {
  const sent = await runBusinessAlerts();
  await audit(req.auth!.userId, 'business.alerts_run', 'business_alerts_sent', null, sent);
  res.json({ sent });
}));

// =============================================================================================
// Cron: Vercel calls this once a day with "Authorization: Bearer <CRON_SECRET>"
// =============================================================================================
cronRouter.get('/business-alerts', asyncHandler(async (req, res) => {
  const secret = process.env.CRON_SECRET;
  if (!secret || req.headers.authorization !== `Bearer ${secret}`) throw new AppError(401, 'UNAUTHORIZED', 'Not allowed');
  res.json({ sent: await runBusinessAlerts() });
}));
