import bcrypt from 'bcryptjs';
import { Router } from 'express';
import { z } from 'zod';
import { exec, pool, q, q1, withTx } from '../../db/pool';
import { notifyUsers } from '../../services/notify';
import { audit } from '../../utils/audit';
import { AppError, asyncHandler, notFound } from '../../utils/errors';
import { idParam } from '../../utils/http';
import { fromPaise, toPaise } from '../../utils/money';
import { ensureStore, money, presentProduct, presentStore } from '../store/store.service';
import { CoinRules, rulesProblem } from './coins.calc';
import { loadRules, presentEarning, presentRedemption, reserve, settle, wallet, Wallet } from './coins.service';
import { parentOf, planStatus } from './relations';

/*
 * Business Network, phase 1, mounted inside the store router (so the caller is a signed-in retailer):
 *   Main Retailer:  /store/subs/*   (Sub Retailers)   and  /store/coins/*  (coin rules, taking a coin code at the counter)
 *   Sub Retailer:   /store/main-retailer/*  (the shop they sit under, their coins there, spending them)
 */
export const subRetailRouter = Router();

const presentWallet = (w: Wallet) => ({ ...w, coin_value: fromPaise(w.coin_value_paise), available_value: fromPaise(w.available_value_paise) });
const presentRules = (r: CoinRules) => ({ ...r, coin_value: fromPaise(r.coin_value_paise) });

async function mustBeMain(me: number) {
  if (await parentOf(pool, me)) throw new AppError(403, 'SUB_RETAILER', 'A Sub Retailer cannot add Sub Retailers of their own');
}
async function mySub(me: number, id: number) {
  const r = await q1<any>(pool, 'SELECT 1 FROM retailer_relationships WHERE child_retailer_id = ? AND parent_retailer_id = ?', [id, me]);
  if (!r) throw notFound('Sub Retailer');
}

// =============================================================================================
// Main Retailer: Sub Retailers
// =============================================================================================

subRetailRouter.get('/subs', asyncHandler(async (req, res) => {
  const me = req.auth!.userId;
  const isSub = !!(await parentOf(pool, me));
  const rows = await q<any>(pool, `SELECT u.id, u.name, u.phone, u.is_active, rr.created_at linked_at, rp.shop_name, rp.pincode, rs.code store_code,
      (SELECT COUNT(*) FROM customer_owners co WHERE co.owner_retailer_id = u.id) customers,
      (SELECT COALESCE(SUM(ce.original_coins),0) FROM coin_earnings ce WHERE ce.holder_retailer_id = u.id AND ce.parent_retailer_id = rr.parent_retailer_id) coins_earned,
      (SELECT COALESCE(SUM(ce.base_paise),0) FROM coin_earnings ce WHERE ce.holder_retailer_id = u.id AND ce.parent_retailer_id = rr.parent_retailer_id AND ce.status <> 'reversed') sales_paise
    FROM retailer_relationships rr JOIN users u ON u.id = rr.child_retailer_id JOIN retailer_profiles rp ON rp.user_id = u.id
    LEFT JOIN retailer_stores rs ON rs.retailer_id = u.id WHERE rr.parent_retailer_id = ? ORDER BY rr.created_at DESC`, [me]);
  res.json({
    can_add: !isSub, rules: presentRules(await loadRules(pool, me)),
    subs: rows.map((r) => ({ id: r.id, name: r.name, phone: r.phone, shop_name: r.shop_name, pincode: r.pincode, store_code: r.store_code, is_active: !!r.is_active, linked_at: r.linked_at,
      customers: Number(r.customers), coins_earned: Number(r.coins_earned), sales_through_customers: money(r.sales_paise) })),
  });
}));

const newSub = z.object({
  name: z.string().trim().min(2).max(120), phone: z.string().regex(/^\d{10}$/, 'Enter a 10-digit mobile number'), shop_name: z.string().trim().min(2).max(190),
  pincode: z.string().regex(/^\d{6}$/, 'Enter a 6-digit pincode'), address: z.string().trim().max(255).optional(), email: z.string().trim().email().max(190).optional(),
  password: z.string().min(8, 'Password must be at least 8 characters').max(100),
});

/** A Main Retailer adds a Sub Retailer: a full retailer login (own shop), free under the Main Retailer's plan. */
subRetailRouter.post('/subs', asyncHandler(async (req, res) => {
  const me = req.auth!.userId;
  await mustBeMain(me);
  const b = newSub.parse(req.body);
  const hash = await bcrypt.hash(b.password, 10);
  let id: number;
  try {
    id = await withTx(async (c) => {
      if (await q1(c, 'SELECT id FROM users WHERE phone = ?', [b.phone])) throw new AppError(409, 'PHONE_TAKEN', 'This mobile number already has an AAYME account. Each shop needs its own number.');
      if (b.email) {
        await exec(c, 'UPDATE users SET email = NULL WHERE email = ? AND email_verified_at IS NULL', [b.email]);
        if (await q1(c, 'SELECT id FROM users WHERE email = ?', [b.email])) throw new AppError(409, 'EMAIL_TAKEN', 'Email already registered');
      }
      const u = await exec(c, "INSERT INTO users (role, phone, email, name, password_hash, created_by) VALUES ('retailer',?,?,?,?,?)", [b.phone, b.email ?? null, b.name, hash, me]);
      await exec(c, 'INSERT INTO retailer_profiles (user_id, shop_name, pincode, address) VALUES (?,?,?,?)', [u.insertId, b.shop_name, b.pincode, b.address ?? null]);
      await exec(c, 'INSERT INTO retailer_relationships (child_retailer_id, parent_retailer_id, created_by) VALUES (?,?,?)', [u.insertId, me, me]);
      await exec(c, "INSERT INTO retailer_relationship_history (child_retailer_id, parent_retailer_id, action, actor_id) VALUES (?,?,'linked',?)", [u.insertId, me, me]);
      await ensureStore(c, u.insertId);
      return u.insertId as number;
    });
  } catch (e: any) {
    if (e?.code === 'ER_DUP_ENTRY') throw new AppError(409, String(e.message).includes('uq_users_email') ? 'EMAIL_TAKEN' : 'PHONE_TAKEN', 'Phone or email already registered');
    throw e;
  }
  await audit(me, 'network.sub_retailer_created', 'user', id, { phone: b.phone });
  const store = await q1<any>(pool, 'SELECT code FROM retailer_stores WHERE retailer_id = ?', [id]);
  res.status(201).json({ id, name: b.name, phone: b.phone, shop_name: b.shop_name, store_code: store?.code ?? null });
}));

subRetailRouter.get('/subs/:id', asyncHandler(async (req, res) => {
  const me = req.auth!.userId; const id = idParam(req);
  await mySub(me, id);
  const u = (await q1<any>(pool, 'SELECT u.id, u.name, u.phone, u.is_active, rp.shop_name, rp.pincode, rp.address FROM users u JOIN retailer_profiles rp ON rp.user_id = u.id WHERE u.id = ?', [id]))!;
  await withTx((c) => settle(c, id, me));
  const w = await wallet(pool, id, me);
  const earnings = await q<any>(pool, 'SELECT * FROM coin_earnings WHERE holder_retailer_id = ? AND parent_retailer_id = ? ORDER BY id DESC LIMIT 50', [id, me]);
  const customers = Number((await q1<any>(pool, 'SELECT COUNT(*) n FROM customer_owners WHERE owner_retailer_id = ?', [id]))!.n);
  res.json({ ...u, is_active: !!u.is_active, customers, wallet: presentWallet(w), earnings: earnings.map((e) => presentEarning(e)) });
}));

subRetailRouter.post('/subs/:id/password', asyncHandler(async (req, res) => {
  const me = req.auth!.userId; const id = idParam(req);
  const { password } = z.object({ password: z.string().min(8, 'Password must be at least 8 characters').max(100) }).parse(req.body);
  await mySub(me, id);
  // only logins this Main Retailer made: a shop that joined with its own account keeps control of its password
  const u = await q1<any>(pool, 'SELECT id FROM users WHERE id = ? AND created_by = ?', [id, me]);
  if (!u) throw new AppError(403, 'NOT_YOUR_LOGIN', 'This shop made its own login. They can use "Forgot password" on the sign-in screen.');
  await withTx(async (c) => {
    await exec(c, 'UPDATE users SET password_hash = ?, failed_logins = 0, locked_until = NULL WHERE id = ?', [await bcrypt.hash(password, 10), id]);
    await exec(c, 'UPDATE refresh_tokens SET revoked_at = UTC_TIMESTAMP() WHERE user_id = ? AND revoked_at IS NULL', [id]);
  });
  await audit(me, 'network.sub_retailer_password_set', 'user', id, {});
  res.json({ ok: true });
}));

/** Ends the link. The shop keeps its account, customers and the coins it already earned here (still spendable here). */
subRetailRouter.delete('/subs/:id', asyncHandler(async (req, res) => {
  const me = req.auth!.userId; const id = idParam(req);
  const { reason } = z.object({ reason: z.string().trim().max(200).optional() }).parse(req.body ?? {});
  await withTx(async (c) => {
    const r = await exec(c, 'DELETE FROM retailer_relationships WHERE child_retailer_id = ? AND parent_retailer_id = ?', [id, me]);
    if (!r.affectedRows) throw notFound('Sub Retailer');
    await exec(c, "INSERT INTO retailer_relationship_history (child_retailer_id, parent_retailer_id, action, actor_id, note) VALUES (?,?,'removed',?,?)", [id, me, me, reason ?? null]);
  });
  await audit(me, 'network.sub_retailer_removed', 'user', id, { reason });
  notifyUsers([id], 'Main Retailer link ended', 'Your shop is no longer under your Main Retailer. Coins you earned there can still be spent there.', { type: 'network_link' });
  res.json({ ok: true });
}));

// =============================================================================================
// Main Retailer: coin rules, and taking a coin code at the counter
// =============================================================================================

subRetailRouter.get('/coins/rules', asyncHandler(async (req, res) => {
  res.json({ rules: presentRules(await loadRules(pool, req.auth!.userId)) });
}));

subRetailRouter.put('/coins/rules', asyncHandler(async (req, res) => {
  const me = req.auth!.userId;
  await mustBeMain(me);
  const b = z.object({
    enabled: z.boolean(), coins_per_100: z.number().int(), coin_value: z.union([z.string(), z.number()]).transform((v, ctx) => { try { return toPaise(v); } catch { ctx.addIssue({ code: 'custom', message: 'Enter the value of one coin in rupees, like 1 or 0.10' }); return z.NEVER; } }),
    hold_days: z.number().int(), expiry_days: z.number().int().nullable(), min_redeem_coins: z.number().int().default(1),
  }).parse(req.body);
  const rules: CoinRules = { enabled: b.enabled, coins_per_100: b.coins_per_100, coin_value_paise: b.coin_value, hold_days: b.hold_days, expiry_days: b.expiry_days, min_redeem_coins: b.min_redeem_coins };
  const problem = rulesProblem(rules);
  if (problem) throw new AppError(400, 'BAD_RULES', problem);
  await exec(pool, `INSERT INTO coin_rules (retailer_id, enabled, coins_per_100, coin_value_paise, hold_days, expiry_days, min_redeem_coins) VALUES (?,?,?,?,?,?,?)
    ON DUPLICATE KEY UPDATE enabled = VALUES(enabled), coins_per_100 = VALUES(coins_per_100), coin_value_paise = VALUES(coin_value_paise), hold_days = VALUES(hold_days),
      expiry_days = VALUES(expiry_days), min_redeem_coins = VALUES(min_redeem_coins)`,
    [me, rules.enabled ? 1 : 0, rules.coins_per_100, rules.coin_value_paise, rules.hold_days, rules.expiry_days, rules.min_redeem_coins]);
  await audit(me, 'network.coin_rules_set', 'coin_rules', me, rules);
  res.json({ rules: presentRules(await loadRules(pool, me)) });
}));

const codeParam = (v: unknown) => { const s = String(v ?? '').trim(); if (!/^\d{6}$/.test(s)) throw new AppError(400, 'BAD_CODE', 'The coin code is 6 digits'); return s; };

async function findCode(c: any, me: number, code: string, lock = false) {
  const r = await q1<any>(c, `SELECT cr.*, u.name holder_name, rp.shop_name holder_shop FROM coin_redemptions cr JOIN users u ON u.id = cr.holder_retailer_id
    JOIN retailer_profiles rp ON rp.user_id = cr.holder_retailer_id WHERE cr.parent_retailer_id = ? AND cr.code = ? AND cr.status = 'reserved' ORDER BY cr.id DESC LIMIT 1${lock ? ' FOR UPDATE' : ''}`, [me, code]);
  if (!r || new Date(r.expires_at).getTime() <= Date.now()) throw new AppError(404, 'CODE_NOT_FOUND', 'No live coin code like this. Codes work for 30 minutes; ask the shop to make a new one.');
  return r;
}

/** Look a code up before taking it, to see whose coins they are and what they are worth. */
subRetailRouter.get('/coins/redeem/:code', asyncHandler(async (req, res) => {
  const r = await findCode(pool, req.auth!.userId, codeParam(req.params.code));
  res.json(presentRedemption(r, { holder_name: r.holder_name, holder_shop: r.holder_shop }));
}));

subRetailRouter.post('/coins/redeem', asyncHandler(async (req, res) => {
  const me = req.auth!.userId;
  const b = z.object({ code: z.string(), note: z.string().trim().max(255).optional() }).parse(req.body);
  const code = codeParam(b.code);
  const r = await withTx(async (c) => {
    const row = await findCode(c, me, code, true);
    await exec(c, "UPDATE coin_redemptions SET status = 'redeemed', redeemed_at = UTC_TIMESTAMP(), redeemed_by = ?, note = ? WHERE id = ?", [me, b.note ?? null, row.id]);
    await exec(c, "INSERT INTO coin_events (parent_retailer_id, holder_retailer_id, redemption_id, kind, coins, note, actor_id) VALUES (?,?,?,'redeemed',0,?,?)", [me, row.holder_retailer_id, row.id, b.note ?? null, me]);
    return row;
  });
  await audit(me, 'network.coins_redeemed', 'coin_redemptions', r.id, { coins: r.coins, value_paise: r.value_paise, holder: r.holder_retailer_id });
  notifyUsers([Number(r.holder_retailer_id)], 'Coins spent', `${r.coins} coins (₹${fromPaise(Number(r.value_paise))}) used at the counter`, { type: 'coins_spent' });
  res.json(presentRedemption({ ...r, status: 'redeemed', redeemed_at: new Date(), note: b.note ?? null }, { holder_name: r.holder_name, holder_shop: r.holder_shop }));
}));

/** Coins this shop has given out and taken back at the counter. */
subRetailRouter.get('/coins/activity', asyncHandler(async (req, res) => {
  const me = req.auth!.userId;
  const earned = await q<any>(pool, `SELECT ce.*, rp.shop_name holder_shop FROM coin_earnings ce JOIN retailer_profiles rp ON rp.user_id = ce.holder_retailer_id
    WHERE ce.parent_retailer_id = ? ORDER BY ce.id DESC LIMIT 100`, [me]);
  const spent = await q<any>(pool, `SELECT cr.*, rp.shop_name holder_shop FROM coin_redemptions cr JOIN retailer_profiles rp ON rp.user_id = cr.holder_retailer_id
    WHERE cr.parent_retailer_id = ? AND cr.status = 'redeemed' ORDER BY cr.id DESC LIMIT 100`, [me]);
  const t = (await q1<any>(pool, `SELECT COALESCE(SUM(CASE WHEN status <> 'reversed' THEN coins END),0) given, COALESCE(SUM(CASE WHEN status = 'pending' THEN coins END),0) pending
    FROM coin_earnings WHERE parent_retailer_id = ?`, [me]))!;
  const s = (await q1<any>(pool, "SELECT COALESCE(SUM(coins),0) coins, COALESCE(SUM(value_paise),0) value FROM coin_redemptions WHERE parent_retailer_id = ? AND status = 'redeemed'", [me]))!;
  res.json({
    totals: { given: Number(t.given), pending: Number(t.pending), redeemed: Number(s.coins), redeemed_value: money(s.value) },
    earned: earned.map((e) => presentEarning(e, { holder_shop: e.holder_shop })), redeemed: spent.map((r) => presentRedemption(r, { holder_shop: r.holder_shop })),
  });
}));

// =============================================================================================
// Sub Retailer: my Main Retailer and my coins there
// =============================================================================================

subRetailRouter.get('/main-retailer', asyncHandler(async (req, res) => {
  const me = req.auth!.userId;
  const parent = await parentOf(pool, me);
  // coins can also sit at a shop this one used to be under: they stay spendable there
  const others = (await q<any>(pool, 'SELECT DISTINCT parent_retailer_id p FROM coin_earnings WHERE holder_retailer_id = ?', [me])).map((r) => Number(r.p)).filter((p) => p !== parent);
  const ids = [...(parent ? [parent] : []), ...others];
  const wallets = [];
  for (const p of ids) {
    await withTx((c) => settle(c, me, p));
    const s = await q1<any>(pool, 'SELECT * FROM retailer_stores WHERE retailer_id = ?', [p]);
    const rules = await loadRules(pool, p);
    wallets.push({
      store: s ? presentStore(s) : { id: p, name: 'Shop' }, current: p === parent, rules: { enabled: rules.enabled, coins_per_100: rules.coins_per_100, coin_value: fromPaise(rules.coin_value_paise), hold_days: rules.hold_days, expiry_days: rules.expiry_days, min_redeem_coins: rules.min_redeem_coins },
      wallet: presentWallet(await wallet(pool, me, p)),
      earnings: (await q<any>(pool, 'SELECT * FROM coin_earnings WHERE holder_retailer_id = ? AND parent_retailer_id = ? ORDER BY id DESC LIMIT 30', [me, p])).map((e) => presentEarning(e)),
      redemptions: (await q<any>(pool, "SELECT * FROM coin_redemptions WHERE holder_retailer_id = ? AND parent_retailer_id = ? AND status IN ('reserved','redeemed') ORDER BY id DESC LIMIT 30", [me, p])).map((r) => presentRedemption(r)),
    });
  }
  res.json({ parent_id: parent, plan: await planStatus(pool, me), wallets });
}));

/** The Main Retailer's products, with the coins this shop earns when one of its customers buys each one. */
subRetailRouter.get('/main-retailer/products', asyncHandler(async (req, res) => {
  const me = req.auth!.userId;
  const parent = await parentOf(pool, me);
  if (!parent) throw notFound('Main Retailer');
  const qs = z.object({ q: z.string().trim().max(100).optional() }).parse(req.query);
  const rules = await loadRules(pool, parent);
  const args: unknown[] = [parent]; let where = 'retailer_id = ? AND deleted_at IS NULL AND is_active = 1';
  if (qs.q) { where += ' AND (name LIKE ? OR brand LIKE ? OR category LIKE ?)'; args.push(`%${qs.q}%`, `%${qs.q}%`, `%${qs.q}%`); }
  const rows = await q<any>(pool, `SELECT * FROM store_products WHERE ${where} ORDER BY coin_eligible DESC, (stock_qty > 0 OR kind = 'service') DESC, name LIMIT 200`, args);
  res.json({
    coins_on: rules.enabled,
    products: rows.map((p) => ({ ...presentProduct(p), coins: rules.enabled && p.coin_eligible ? Math.floor((Number(p.price_paise) * rules.coins_per_100) / 10000) : 0 })),
  });
}));

subRetailRouter.post('/main-retailer/coins/reserve', asyncHandler(async (req, res) => {
  const me = req.auth!.userId;
  const b = z.object({ coins: z.number().int().positive().max(10_000_000), parent_id: z.number().int().positive().optional() }).parse(req.body);
  const parent = b.parent_id ?? (await parentOf(pool, me));
  if (!parent) throw notFound('Main Retailer');
  if (!(await q1(pool, 'SELECT 1 FROM coin_earnings WHERE holder_retailer_id = ? AND parent_retailer_id = ? LIMIT 1', [me, parent]))) throw new AppError(409, 'NOT_ENOUGH_COINS', 'You have no coins at this shop');
  const r = await withTx((c) => reserve(c, me, parent, b.coins));
  res.status(201).json(presentRedemption(r));
}));

subRetailRouter.post('/main-retailer/coins/reserve/:id/cancel', asyncHandler(async (req, res) => {
  const me = req.auth!.userId; const id = idParam(req);
  await withTx(async (c) => {
    const r = await q1<any>(c, "SELECT * FROM coin_redemptions WHERE id = ? AND holder_retailer_id = ? AND status = 'reserved' FOR UPDATE", [id, me]);
    if (!r) throw notFound('Coin code');
    await exec(c, "UPDATE coin_redemptions SET status = 'cancelled' WHERE id = ?", [id]);
    await exec(c, "INSERT INTO coin_events (parent_retailer_id, holder_retailer_id, redemption_id, kind, coins, actor_id) VALUES (?,?,?,'cancelled',?,?)", [r.parent_retailer_id, me, id, Number(r.coins), me]);
  });
  res.json({ ok: true });
}));

