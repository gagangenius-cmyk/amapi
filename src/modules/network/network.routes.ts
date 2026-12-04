import { Router } from 'express';
import { z } from 'zod';
import { exec, pool, q, q1, withTx } from '../../db/pool';
import { notifyUsers } from '../../services/notify';
import { audit } from '../../utils/audit';
import { AppError, asyncHandler, notFound } from '../../utils/errors';
import { idParam } from '../../utils/http';
import { fromPaise, toPaise } from '../../utils/money';
import { companyPayment, upiUri } from '../subscription/subscription.service';
import { rateProblem } from './network.calc';
import { loadRates, loadSettings, ownerWallet, pct, releaseMatured, sellerDues, toRecover } from './network.service';

const money = (p: unknown) => fromPaise(Number(p ?? 0));
const amount = z.union([z.string(), z.number()]).transform((v, ctx) => {
  try { const p = toPaise(v); if (p <= 0) throw new Error(); return p; } catch { ctx.addIssue({ code: 'custom', message: 'Enter an amount above zero' }); return z.NEVER; }
});
const utr = z.string().trim().regex(/^[A-Za-z0-9]{6,30}$/, 'Enter the 12-digit UTR / reference from your payment app');
const upi = z.string().trim().regex(/^[\w.\-]{2,256}@[A-Za-z]{2,64}$/, 'Enter a UPI id like name@bank');

const presentWallet = (w: Awaited<ReturnType<typeof ownerWallet>>) => ({
  pending: money(w.pending), available: money(w.available), withdrawable: money(w.withdrawable), to_recover: money(w.to_recover), in_payout: money(w.in_payout),
  withdrawn: money(w.withdrawn), reversed: money(w.reversed), this_month: money(w.this_month), cross_store_orders: w.cross_store_orders, forfeited_orders: w.forfeited_orders,
});
const presentDues = (d: Awaited<ReturnType<typeof sellerDues>>) => ({ owed: money(d.owed), paid: money(d.paid), checking: money(d.checking), outstanding: money(d.outstanding), credit: money(d.credit) });
const presentCommission = (r: any) => ({
  id: r.id, order_id: r.order_id, seller_id: r.seller_retailer_id, seller_store: r.seller_store ?? undefined, owner_id: r.owner_retailer_id, owner_store: r.owner_store ?? undefined,
  customer_name: r.customer_name ?? undefined, base: money(r.base_paise), total: money(r.total_paise), owner_share: money(r.owner_paise), company_share: money(r.company_paise),
  status: r.owner_status, forfeit_reason: r.forfeit_reason, release_at: r.release_at, created_at: r.created_at,
});
const presentPayout = (p: any) => ({ id: p.id, owner_id: p.owner_retailer_id, owner_store: p.owner_store ?? undefined, amount: money(p.amount_paise), recovered: money(p.recovered_paise), upi_id: p.upi_id, status: p.status, reference: p.reference, reject_reason: p.reject_reason, created_at: p.created_at, decided_at: p.decided_at });
const presentDuesPayment = (p: any) => ({ id: p.id, seller_id: p.seller_retailer_id, seller_store: p.seller_store ?? undefined, amount: money(p.amount_paise), utr: p.utr, status: p.status, reject_reason: p.reject_reason, created_at: p.created_at, decided_at: p.decided_at });

const COMMISSION_SQL = `SELECT nc.*, ss.name seller_store, os.name owner_store, u.name customer_name FROM network_commissions nc
  LEFT JOIN retailer_stores ss ON ss.retailer_id = nc.seller_retailer_id LEFT JOIN retailer_stores os ON os.retailer_id = nc.owner_retailer_id LEFT JOIN users u ON u.id = nc.customer_id`;

// =============================================================================================
// Retailer: /api/v1/store/network/*  (mounted inside the store router, so the caller is a signed-in retailer)
// =============================================================================================
export const networkRetailerRouter = Router();

/** The dashboard: my customers, what I earned from their shopping elsewhere, and what I owe on other owners' customers. */
networkRetailerRouter.get('/network/summary', asyncHandler(async (req, res) => {
  const me = req.auth!.userId;
  await releaseMatured();
  const s = await loadSettings(pool);
  const customers = Number((await q1<any>(pool, 'SELECT COUNT(*) n FROM customer_owners WHERE owner_retailer_id = ?', [me]))!.n);
  const pay = await companyPayment();
  const dues = await sellerDues(pool, me);
  res.json({
    enabled: s.enabled, rates: { total_pct: pct(s.total_bps), owner_pct: pct(s.owner_bps), company_pct: pct(s.total_bps - s.owner_bps), hold_days: s.hold_days, min_payout: money(s.min_payout_paise) },
    my_customers: customers, earnings: presentWallet(await ownerWallet(pool, me)), dues: presentDues(dues),
    pay_to: pay.upi_id ? { upi_id: pay.upi_id, payee: pay.payee, upi_link: dues.outstanding > 0 ? upiUri(pay.upi_id, pay.payee, dues.outstanding, `AAYME network dues ${me}`) : null } : null,
  });
}));

/** Commissions I earn (my customers shopping at other stores). */
networkRetailerRouter.get('/network/earnings', asyncHandler(async (req, res) => {
  const { limit, offset } = z.object({ limit: z.coerce.number().int().min(1).max(200).default(50), offset: z.coerce.number().int().min(0).default(0) }).parse(req.query);
  const rows = await q<any>(pool, `${COMMISSION_SQL} WHERE nc.owner_retailer_id = ? ORDER BY nc.id DESC LIMIT ? OFFSET ?`, [req.auth!.userId, limit, offset]);
  res.json({ earnings: rows.map((r) => ({ ...presentCommission(r), owner_store: undefined, company_share: undefined, total: undefined })) });
}));

/** Commissions charged to me (other owners' customers shopping at my store). */
networkRetailerRouter.get('/network/charges', asyncHandler(async (req, res) => {
  const { limit, offset } = z.object({ limit: z.coerce.number().int().min(1).max(200).default(50), offset: z.coerce.number().int().min(0).default(0) }).parse(req.query);
  const rows = await q<any>(pool, `${COMMISSION_SQL} WHERE nc.seller_retailer_id = ? ORDER BY nc.id DESC LIMIT ? OFFSET ?`, [req.auth!.userId, limit, offset]);
  res.json({ charges: rows.map((r) => ({ ...presentCommission(r), seller_store: undefined })), dues_payments: (await q<any>(pool, 'SELECT * FROM network_dues_payments WHERE seller_retailer_id = ? ORDER BY id DESC LIMIT 50', [req.auth!.userId])).map(presentDuesPayment) });
}));

/** I paid my dues to the company UPI: record the UTR for an admin to check. */
networkRetailerRouter.post('/network/dues/payments', asyncHandler(async (req, res) => {
  const b = z.object({ amount, utr }).parse(req.body);
  const me = req.auth!.userId;
  const d = await sellerDues(pool, me);
  if (b.amount > d.outstanding - d.checking) throw new AppError(409, 'MORE_THAN_DUE', `You owe ₹${money(Math.max(0, d.outstanding - d.checking))} that is not already being checked`);
  try {
    const r = await exec(pool, 'INSERT INTO network_dues_payments (seller_retailer_id, amount_paise, utr) VALUES (?,?,?)', [me, b.amount, b.utr.toUpperCase()]);
    await audit(me, 'network.dues_payment', 'network_dues_payments', r.insertId, { amount: b.amount });
    res.status(201).json({ id: r.insertId, status: 'pending' });
  } catch (e: any) {
    if (e?.code === 'ER_DUP_ENTRY') throw new AppError(409, 'UTR_USED', 'This UTR has already been submitted');
    throw e;
  }
}));

/** Withdraw everything available to my UPI id (an admin sends it and records the reference). */
networkRetailerRouter.post('/network/payouts', asyncHandler(async (req, res) => {
  const b = z.object({ upi_id: upi }).parse(req.body);
  const me = req.auth!.userId;
  await releaseMatured();
  const out = await withTx(async (c) => {
    const s = await loadSettings(c);
    if (await q1(c, "SELECT id FROM network_payouts WHERE owner_retailer_id = ? AND status = 'requested' FOR UPDATE", [me])) throw new AppError(409, 'PAYOUT_OPEN', 'You already have a withdrawal being processed');
    const rows = await q<any>(c, "SELECT id, owner_paise FROM network_commissions WHERE owner_retailer_id = ? AND owner_status = 'available' AND payout_id IS NULL FOR UPDATE", [me]);
    const available = rows.reduce((t, r) => t + Number(r.owner_paise), 0);
    const recover = Math.min(available, await toRecover(c, me));
    const amountPaise = available - recover;
    if (amountPaise < s.min_payout_paise) throw new AppError(409, 'BELOW_MIN_PAYOUT', `You can withdraw once at least ₹${money(s.min_payout_paise)} is available (now ₹${money(amountPaise)})`);
    const p = await exec(c, 'INSERT INTO network_payouts (owner_retailer_id, amount_paise, recovered_paise, upi_id) VALUES (?,?,?,?)', [me, amountPaise, recover, b.upi_id]);
    for (const r of rows) await exec(c, 'UPDATE network_commissions SET payout_id = ?, paid_owner_paise = owner_paise WHERE id = ?', [p.insertId, r.id]);
    return { id: p.insertId as number, amount: amountPaise, recovered: recover };
  });
  await audit(me, 'network.payout_request', 'network_payouts', out.id, out);
  res.status(201).json({ id: out.id, amount: money(out.amount), recovered: money(out.recovered), status: 'requested' });
}));

networkRetailerRouter.get('/network/payouts', asyncHandler(async (req, res) => {
  res.json({ payouts: (await q<any>(pool, 'SELECT * FROM network_payouts WHERE owner_retailer_id = ? ORDER BY id DESC LIMIT 50', [req.auth!.userId])).map(presentPayout) });
}));

// =============================================================================================
// Admin: /api/v1/admin/network/*  (mounted inside the admin router: admin role + 2FA already checked)
// =============================================================================================
export const adminNetworkRouter = Router();

const presentSettings = (s: Awaited<ReturnType<typeof loadSettings>>) => ({
  enabled: s.enabled, total_pct: pct(s.total_bps), owner_pct: pct(s.owner_bps), company_pct: pct(s.total_bps - s.owner_bps),
  min_order: money(s.min_order_paise), hold_days: s.hold_days, min_payout: money(s.min_payout_paise),
});
const pctToBps = z.coerce.number().min(0).max(20).transform((v) => Math.round(v * 100));

adminNetworkRouter.get('/network/settings', asyncHandler(async (_req, res) => {
  const rates = await q<any>(pool, 'SELECT * FROM network_commission_rates ORDER BY category');
  res.json({ ...presentSettings(await loadSettings(pool)), categories: rates.map((r) => ({ id: r.id, category: r.category, total_pct: pct(r.total_bps), owner_pct: pct(r.owner_bps), company_pct: pct(r.total_bps - r.owner_bps) })) });
}));

adminNetworkRouter.put('/network/settings', asyncHandler(async (req, res) => {
  const b = z.object({
    enabled: z.boolean().optional(), total_pct: pctToBps.optional(), owner_pct: pctToBps.optional(), min_order: z.union([z.string(), z.number()]).transform((v) => toPaise(v)).optional(),
    hold_days: z.coerce.number().int().min(0).max(60).optional(), min_payout: z.union([z.string(), z.number()]).transform((v) => toPaise(v)).optional(),
  }).parse(req.body);
  const cur = await loadSettings(pool);
  const next = { total_bps: b.total_pct ?? cur.total_bps, owner_bps: b.owner_pct ?? cur.owner_bps };
  const bad = rateProblem(next);
  if (bad) throw new AppError(400, 'BAD_RATE', bad);
  await exec(pool, `UPDATE network_commission_settings SET enabled = ?, total_bps = ?, owner_bps = ?, min_order_paise = ?, hold_days = ?, min_payout_paise = ?, updated_by = ? WHERE id = 1`,
    [(b.enabled ?? cur.enabled) ? 1 : 0, next.total_bps, next.owner_bps, Math.max(0, b.min_order ?? cur.min_order_paise), b.hold_days ?? cur.hold_days, Math.max(0, b.min_payout ?? cur.min_payout_paise), req.auth!.userId]);
  await audit(req.auth!.userId, 'network.settings', 'network_commission_settings', 1, { before: cur, after: b });
  res.json(presentSettings(await loadSettings(pool)));
}));

/** A category's own rate (create or change). */
adminNetworkRouter.put('/network/rates', asyncHandler(async (req, res) => {
  const b = z.object({ category: z.string().trim().min(1).max(80), total_pct: pctToBps, owner_pct: pctToBps }).parse(req.body);
  const bad = rateProblem({ total_bps: b.total_pct, owner_bps: b.owner_pct });
  if (bad) throw new AppError(400, 'BAD_RATE', bad);
  await exec(pool, 'INSERT INTO network_commission_rates (category, total_bps, owner_bps) VALUES (?,?,?) ON DUPLICATE KEY UPDATE total_bps = VALUES(total_bps), owner_bps = VALUES(owner_bps)', [b.category, b.total_pct, b.owner_pct]);
  await audit(req.auth!.userId, 'network.rate', 'network_commission_rates', null, b);
  res.json({ ok: true });
}));
adminNetworkRouter.delete('/network/rates/:id', asyncHandler(async (req, res) => {
  const r = await exec(pool, 'DELETE FROM network_commission_rates WHERE id = ?', [idParam(req)]);
  if (!r.affectedRows) throw notFound('Rate');
  await audit(req.auth!.userId, 'network.rate_delete', 'network_commission_rates', idParam(req));
  res.json({ ok: true });
}));

/** Company view: revenue, what sellers still owe, what owners are owed, and what waits for a decision. */
adminNetworkRouter.get('/network/summary', asyncHandler(async (_req, res) => {
  await releaseMatured();
  const t = (await q1<any>(pool, `SELECT COUNT(*) orders, COALESCE(SUM(total_paise),0) total, COALESCE(SUM(company_paise),0) company, COALESCE(SUM(owner_paise),0) owner,
      COALESCE(SUM(CASE WHEN owner_status = 'pending' THEN owner_paise END),0) owner_pending, COALESCE(SUM(CASE WHEN owner_status = 'available' THEN owner_paise END),0) owner_available
    FROM network_commissions`))!;
  const paid = Number((await q1<any>(pool, "SELECT COALESCE(SUM(amount_paise),0) v FROM network_dues_payments WHERE status = 'confirmed'"))!.v);
  const counts = (await q1<any>(pool, `SELECT (SELECT COUNT(*) FROM network_dues_payments WHERE status = 'pending') dues_to_check, (SELECT COUNT(*) FROM network_payouts WHERE status = 'requested') payouts_to_send,
    (SELECT COUNT(*) FROM customer_owners) owned_customers`))!;
  const top = await q<any>(pool, `SELECT nc.seller_retailer_id id, rs.name store, SUM(nc.total_paise) owed,
      (SELECT COALESCE(SUM(amount_paise),0) FROM network_dues_payments p WHERE p.seller_retailer_id = nc.seller_retailer_id AND p.status = 'confirmed') paid
    FROM network_commissions nc LEFT JOIN retailer_stores rs ON rs.retailer_id = nc.seller_retailer_id GROUP BY nc.seller_retailer_id, rs.name HAVING owed > paid ORDER BY owed - paid DESC LIMIT 20`);
  res.json({
    cross_store_orders: Number(t.orders), commission_total: money(t.total), company_revenue: money(t.company), owner_earnings: money(t.owner),
    owner_pending: money(t.owner_pending), owner_available: money(t.owner_available), dues_collected: money(paid), dues_outstanding: money(Math.max(0, Number(t.total) - paid)),
    dues_to_check: Number(counts.dues_to_check), payouts_to_send: Number(counts.payouts_to_send), owned_customers: Number(counts.owned_customers),
    sellers_owing: top.map((r) => ({ id: r.id, store: r.store, outstanding: money(Number(r.owed) - Number(r.paid)) })),
  });
}));

adminNetworkRouter.get('/network/commissions', asyncHandler(async (req, res) => {
  const qs = z.object({ status: z.enum(['pending', 'available', 'withdrawn', 'reversed', 'forfeited']).optional(), retailer_id: z.coerce.number().int().positive().optional(), limit: z.coerce.number().int().min(1).max(200).default(100), offset: z.coerce.number().int().min(0).default(0) }).parse(req.query);
  const where: string[] = []; const args: unknown[] = [];
  if (qs.status) { where.push('nc.owner_status = ?'); args.push(qs.status); }
  if (qs.retailer_id) { where.push('(nc.seller_retailer_id = ? OR nc.owner_retailer_id = ?)'); args.push(qs.retailer_id, qs.retailer_id); }
  const rows = await q<any>(pool, `${COMMISSION_SQL} ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY nc.id DESC LIMIT ? OFFSET ?`, [...args, qs.limit, qs.offset]);
  res.json({ commissions: rows.map(presentCommission) });
}));

// ---- Seller dues payments
adminNetworkRouter.get('/network/dues-payments', asyncHandler(async (req, res) => {
  const { status } = z.object({ status: z.enum(['pending', 'confirmed', 'rejected']).default('pending') }).parse(req.query);
  const rows = await q<any>(pool, 'SELECT p.*, rs.name seller_store FROM network_dues_payments p LEFT JOIN retailer_stores rs ON rs.retailer_id = p.seller_retailer_id WHERE p.status = ? ORDER BY p.id DESC LIMIT 200', [status]);
  res.json({ payments: rows.map(presentDuesPayment) });
}));
adminNetworkRouter.post('/network/dues-payments/:id/:decision(confirm|reject)', asyncHandler(async (req, res) => {
  const { reason } = z.object({ reason: z.string().trim().max(200).optional() }).parse(req.body ?? {});
  const id = idParam(req); const confirm = req.params.decision === 'confirm';
  const p = await withTx(async (c) => {
    const row = await q1<any>(c, 'SELECT * FROM network_dues_payments WHERE id = ? FOR UPDATE', [id]);
    if (!row) throw notFound('Payment');
    if (row.status !== 'pending') throw new AppError(409, 'ALREADY_DECIDED', `This payment is already ${row.status}`);
    await exec(c, 'UPDATE network_dues_payments SET status = ?, reject_reason = ?, decided_by = ?, decided_at = UTC_TIMESTAMP() WHERE id = ?', [confirm ? 'confirmed' : 'rejected', confirm ? null : reason ?? 'Payment not found in the company account', req.auth!.userId, id]);
    return row;
  });
  if (confirm) await releaseMatured();
  await audit(req.auth!.userId, `network.dues_${req.params.decision}`, 'network_dues_payments', id, { amount: p.amount_paise });
  notifyUsers([Number(p.seller_retailer_id)], confirm ? 'Network dues payment confirmed' : 'Network dues payment rejected', `₹${money(p.amount_paise)} · UTR ${p.utr}`, { type: 'network_dues' });
  res.json({ status: confirm ? 'confirmed' : 'rejected' });
}));

// ---- Owner payouts
adminNetworkRouter.get('/network/payouts', asyncHandler(async (req, res) => {
  const { status } = z.object({ status: z.enum(['requested', 'paid', 'rejected']).default('requested') }).parse(req.query);
  const rows = await q<any>(pool, 'SELECT p.*, rs.name owner_store FROM network_payouts p LEFT JOIN retailer_stores rs ON rs.retailer_id = p.owner_retailer_id WHERE p.status = ? ORDER BY p.id DESC LIMIT 200', [status]);
  res.json({ payouts: rows.map(presentPayout) });
}));
adminNetworkRouter.post('/network/payouts/:id/paid', asyncHandler(async (req, res) => {
  const { reference } = z.object({ reference: utr }).parse(req.body);
  const id = idParam(req);
  const p = await withTx(async (c) => {
    const row = await q1<any>(c, 'SELECT * FROM network_payouts WHERE id = ? FOR UPDATE', [id]);
    if (!row) throw notFound('Payout');
    if (row.status !== 'requested') throw new AppError(409, 'ALREADY_DECIDED', `This payout is already ${row.status}`);
    await exec(c, "UPDATE network_payouts SET status = 'paid', reference = ?, decided_by = ?, decided_at = UTC_TIMESTAMP() WHERE id = ?", [reference.toUpperCase(), req.auth!.userId, id]);
    const rows = await q<any>(c, "SELECT id, owner_paise FROM network_commissions WHERE payout_id = ? AND owner_status = 'available' FOR UPDATE", [id]);
    for (const r of rows) {
      await exec(c, "UPDATE network_commissions SET owner_status = 'withdrawn' WHERE id = ?", [r.id]);
      await exec(c, 'INSERT INTO network_commission_events (commission_id, kind, owner_delta_paise, note, actor_id) VALUES (?,?,?,?,?)', [r.id, 'paid_out', 0, `payout ${id}`, req.auth!.userId]);
    }
    return row;
  });
  await audit(req.auth!.userId, 'network.payout_paid', 'network_payouts', id, { amount: p.amount_paise, reference });
  notifyUsers([Number(p.owner_retailer_id)], 'Network earnings sent', `₹${money(p.amount_paise)} to ${p.upi_id} · Ref ${reference.toUpperCase()}`, { type: 'network_payout' });
  res.json({ status: 'paid' });
}));
adminNetworkRouter.post('/network/payouts/:id/reject', asyncHandler(async (req, res) => {
  const { reason } = z.object({ reason: z.string().trim().min(3).max(200) }).parse(req.body);
  const id = idParam(req);
  const p = await withTx(async (c) => {
    const row = await q1<any>(c, 'SELECT * FROM network_payouts WHERE id = ? FOR UPDATE', [id]);
    if (!row) throw notFound('Payout');
    if (row.status !== 'requested') throw new AppError(409, 'ALREADY_DECIDED', `This payout is already ${row.status}`);
    await exec(c, "UPDATE network_payouts SET status = 'rejected', reject_reason = ?, decided_by = ?, decided_at = UTC_TIMESTAMP() WHERE id = ?", [reason, req.auth!.userId, id]);
    // the earnings go back to available, as they were
    await exec(c, "UPDATE network_commissions SET payout_id = NULL, paid_owner_paise = 0 WHERE payout_id = ? AND owner_status = 'available'", [id]);
    return row;
  });
  await audit(req.auth!.userId, 'network.payout_reject', 'network_payouts', id, { reason });
  notifyUsers([Number(p.owner_retailer_id)], 'Withdrawal not sent', reason, { type: 'network_payout' });
  res.json({ status: 'rejected' });
}));

// ---- Customer ownership (the only way an owner changes: an admin, with a reason, on the record)
adminNetworkRouter.get('/network/owners', asyncHandler(async (req, res) => {
  const { phone } = z.object({ phone: z.string().regex(/^\d{10}$/, '10-digit phone') }).parse(req.query);
  const c = await q1<any>(pool, "SELECT u.id, u.name, u.phone, co.owner_retailer_id, co.source, co.created_at, rs.name owner_store FROM users u LEFT JOIN customer_owners co ON co.customer_id = u.id LEFT JOIN retailer_stores rs ON rs.retailer_id = co.owner_retailer_id WHERE u.phone = ? AND u.role = 'customer'", [phone]);
  if (!c) throw notFound('Customer');
  const history = await q<any>(pool, 'SELECT h.*, f.name from_store, t.name to_store FROM customer_owner_history h LEFT JOIN retailer_stores f ON f.retailer_id = h.from_retailer_id LEFT JOIN retailer_stores t ON t.retailer_id = h.to_retailer_id WHERE h.customer_id = ? ORDER BY h.id DESC', [c.id]);
  res.json({ customer: { id: c.id, name: c.name, phone: c.phone }, owner: c.owner_retailer_id ? { retailer_id: c.owner_retailer_id, store: c.owner_store, source: c.source, since: c.created_at } : null,
    history: history.map((h) => ({ from: h.from_store, to: h.to_store, reason: h.reason, at: h.created_at })) });
}));
adminNetworkRouter.put('/network/owners/:customerId', asyncHandler(async (req, res) => {
  const b = z.object({ store_code: z.string().trim().min(4).max(12), reason: z.string().trim().min(5).max(255) }).parse(req.body);
  const customerId = idParam(req, 'customerId');
  const store = await q1<any>(pool, 'SELECT retailer_id, name FROM retailer_stores WHERE code = ?', [b.store_code.toUpperCase()]);
  if (!store) throw notFound('Store');
  await withTx(async (c) => {
    if (!(await q1(c, "SELECT id FROM users WHERE id = ? AND role = 'customer'", [customerId]))) throw notFound('Customer');
    const cur = await q1<any>(c, 'SELECT owner_retailer_id FROM customer_owners WHERE customer_id = ? FOR UPDATE', [customerId]);
    if (cur && Number(cur.owner_retailer_id) === Number(store.retailer_id)) throw new AppError(409, 'SAME_OWNER', 'This store already owns this customer');
    await exec(c, `INSERT INTO customer_owners (customer_id, owner_retailer_id, source) VALUES (?,?,'admin') ON DUPLICATE KEY UPDATE owner_retailer_id = VALUES(owner_retailer_id), source = 'admin'`, [customerId, store.retailer_id]);
    await exec(c, 'INSERT INTO customer_owner_history (customer_id, from_retailer_id, to_retailer_id, reason, changed_by) VALUES (?,?,?,?,?)', [customerId, cur?.owner_retailer_id ?? null, store.retailer_id, b.reason, req.auth!.userId]);
  });
  await audit(req.auth!.userId, 'network.owner_change', 'customer_owners', customerId, { to: store.retailer_id, reason: b.reason });
  res.json({ owner: { retailer_id: store.retailer_id, store: store.name } });
}));

export { loadRates };
