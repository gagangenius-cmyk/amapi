import { Router } from 'express';
import { z } from 'zod';
import { exec, pool, q, q1, withTx } from '../../db/pool';
import { notifyUsers } from '../../services/notify';
import { audit } from '../../utils/audit';
import { AppError, asyncHandler, notFound } from '../../utils/errors';
import { idParam } from '../../utils/http';
import { fromPaise, toPaise } from '../../utils/money';
import { companyPayment, upiUri } from '../subscription/subscription.service';
import { appCredit, withdrawal } from './incentive.calc';
import { incentiveToRecover, loadIncentiveSettings, ownerIncentiveDues, partnerWallet, releaseIncentives } from './incentive.service';

/*
 * Partner incentives (Phase 3).
 *   retailer (inside the store router): /store/incentives/*   my incentive wallet as a partner, my dues as a promotion owner
 *   admin    (inside the admin router): /admin/incentives/*   settings, ledger, dues confirmation, payouts
 */
export const incentivesRetailerRouter = Router();
export const adminIncentivesRouter = Router();

const money = (p: unknown) => fromPaise(Number(p ?? 0));
const amount = z.union([z.string(), z.number()]).transform((v, ctx) => {
  try { const p = toPaise(v); if (p <= 0) throw new Error(); return p; } catch { ctx.addIssue({ code: 'custom', message: 'Enter an amount above zero' }); return z.NEVER; }
});
const utr = z.string().trim().regex(/^[A-Za-z0-9]{6,30}$/, 'Enter the 12-digit UTR / reference from your payment app');
const upi = z.string().trim().regex(/^[\w.\-]{2,256}@[A-Za-z]{2,64}$/, 'Enter a UPI id like name@bank');
const page = z.object({ limit: z.coerce.number().int().min(1).max(200).default(50), offset: z.coerce.number().int().min(0).default(0) });

const presentWallet = (w: Awaited<ReturnType<typeof partnerWallet>>) => ({
  pending: money(w.pending), available: money(w.available), withdrawable: money(w.withdrawable), to_recover: money(w.to_recover), in_payout: money(w.in_payout),
  withdrawn: money(w.withdrawn), credited: money(w.credited), reversed: money(w.reversed), this_month: money(w.this_month), earned: money(w.earned), sales: w.sales,
  open_orders: w.open_orders, open_orders_value: money(w.open_orders_value),
});
const presentDues = (d: Awaited<ReturnType<typeof ownerIncentiveDues>>) => ({ owed: money(d.owed), paid: money(d.paid), checking: money(d.checking), outstanding: money(d.outstanding), credit: money(d.credit) });
const presentIncentive = (r: any) => ({
  id: r.id, txn_id: r.txn_id, source: r.source, lead_id: r.lead_id, order_id: r.order_id, promotion_id: r.promotion_id, promotion: r.promotion_title ?? undefined,
  partner_id: r.partner_retailer_id, partner_shop: r.partner_shop ?? undefined, owner_id: r.owner_retailer_id, owner_shop: r.owner_shop ?? undefined,
  customer: r.customer_name ?? undefined, original: money(r.original_paise), amount: money(r.amount_paise), status: r.payout_id && r.status === 'available' ? 'in_payout' : r.status,
  paid_out: !!r.payout_id, release_at: r.release_at, created_at: r.created_at,
});
const presentPayout = (p: any) => ({ id: p.id, partner_id: p.partner_retailer_id, partner_shop: p.partner_shop ?? undefined, kind: p.kind, amount: money(p.amount_paise), recovered: money(p.recovered_paise), upi_id: p.upi_id, status: p.status, reference: p.reference, reject_reason: p.reject_reason, created_at: p.created_at, decided_at: p.decided_at });
const presentDuesPayment = (p: any) => ({ id: p.id, owner_id: p.owner_retailer_id, owner_shop: p.owner_shop ?? undefined, amount: money(p.amount_paise), method: p.method, utr: p.utr, status: p.status, reject_reason: p.reject_reason, created_at: p.created_at, decided_at: p.decided_at });

const LEDGER_SQL = `SELECT pi.*, pr.title promotion_title, ps.name partner_shop, os.name owner_shop, COALESCE(l.customer_name, o.customer_name) customer_name
  FROM partner_incentives pi LEFT JOIN promotions pr ON pr.id = pi.promotion_id LEFT JOIN retailer_stores ps ON ps.retailer_id = pi.partner_retailer_id
  LEFT JOIN retailer_stores os ON os.retailer_id = pi.owner_retailer_id LEFT JOIN promotion_leads l ON l.id = pi.lead_id LEFT JOIN store_orders o ON o.id = pi.order_id`;

// =============================================================================================
// Retailer
// =============================================================================================

/** Both sides at once: what I earn as a partner, and what I owe as a promotion owner. */
incentivesRetailerRouter.get('/incentives/summary', asyncHandler(async (req, res) => {
  const me = req.auth!.userId;
  await releaseIncentives();
  const s = await loadIncentiveSettings(pool);
  const dues = await ownerIncentiveDues(pool, me);
  const pay = await companyPayment();
  res.json({
    settings: { hold_days: s.hold_days, min_payout: money(s.min_payout_paise) },
    wallet: presentWallet(await partnerWallet(pool, me)), dues: presentDues(dues),
    pay_to: pay.upi_id ? { upi_id: pay.upi_id, payee: pay.payee, upi_link: dues.outstanding > 0 ? upiUri(pay.upi_id, pay.payee, dues.outstanding, `AAYME incentive dues ${me}`) : null } : null,
  });
}));

/** What I earned as a partner, and app orders I brought that are not delivered yet. */
incentivesRetailerRouter.get('/incentives/earnings', asyncHandler(async (req, res) => {
  const me = req.auth!.userId; const { limit, offset } = page.parse(req.query);
  const rows = await q<any>(pool, `${LEDGER_SQL} WHERE pi.partner_retailer_id = ? ORDER BY pi.id DESC LIMIT ? OFFSET ?`, [me, limit, offset]);
  const open = await q<any>(pool, `SELECT a.order_id, a.incentive_paise, a.qty, a.source, a.created_at, o.status order_status, o.customer_name, pr.title promotion, rs.name owner_shop
    FROM order_attributions a JOIN store_orders o ON o.id = a.order_id LEFT JOIN promotions pr ON pr.id = a.promotion_id LEFT JOIN retailer_stores rs ON rs.retailer_id = a.owner_retailer_id
    WHERE a.partner_retailer_id = ? AND a.status = 'open' ORDER BY a.id DESC LIMIT 50`, [me]);
  res.json({
    earnings: rows.map((r) => ({ ...presentIncentive(r), partner_shop: undefined })),
    open_orders: open.map((a) => ({ order_id: a.order_id, promotion: a.promotion, owner_shop: a.owner_shop, customer: a.customer_name, qty: a.qty, via: a.source, incentive: money(a.incentive_paise), order_status: a.order_status, created_at: a.created_at })),
  });
}));

/** Incentives I owe partners on my promotions, and my payments. */
incentivesRetailerRouter.get('/incentives/charges', asyncHandler(async (req, res) => {
  const me = req.auth!.userId; const { limit, offset } = page.parse(req.query);
  const rows = await q<any>(pool, `${LEDGER_SQL} WHERE pi.owner_retailer_id = ? ORDER BY pi.id DESC LIMIT ? OFFSET ?`, [me, limit, offset]);
  res.json({
    charges: rows.map((r) => ({ ...presentIncentive(r), owner_shop: undefined })),
    dues_payments: (await q<any>(pool, 'SELECT * FROM incentive_dues_payments WHERE owner_retailer_id = ? ORDER BY id DESC LIMIT 50', [me])).map(presentDuesPayment),
  });
}));

/** I paid my incentive dues to the company UPI: record the UTR for an admin to check. */
incentivesRetailerRouter.post('/incentives/dues/payments', asyncHandler(async (req, res) => {
  const b = z.object({ amount, utr }).parse(req.body);
  const me = req.auth!.userId;
  const d = await ownerIncentiveDues(pool, me);
  const open = Math.max(0, d.outstanding - d.checking);
  if (b.amount > open) throw new AppError(409, 'MORE_THAN_DUE', `You owe ₹${money(open)} that is not already being checked`);
  try {
    const r = await exec(pool, "INSERT INTO incentive_dues_payments (owner_retailer_id, amount_paise, method, utr) VALUES (?,?,'upi',?)", [me, b.amount, b.utr.toUpperCase()]);
    await audit(me, 'incentive.dues_payment', 'incentive_dues_payments', r.insertId, { amount: b.amount });
    res.status(201).json({ id: r.insertId, status: 'pending' });
  } catch (e: any) {
    if (e?.code === 'ER_DUP_ENTRY') throw new AppError(409, 'UTR_USED', 'This UTR has already been submitted');
    throw e;
  }
}));

/**
 * Take out everything available: to my UPI (an admin sends it), or as app credit that pays my own incentive dues at once.
 * App credit needs dues to pay; anything above what I owe stays as credit for my future promotion incentives.
 */
incentivesRetailerRouter.post('/incentives/payouts', asyncHandler(async (req, res) => {
  const b = z.discriminatedUnion('kind', [z.object({ kind: z.literal('upi'), upi_id: upi }), z.object({ kind: z.literal('app_credit') })]).parse(req.body);
  const me = req.auth!.userId;
  await releaseIncentives();
  const out = await withTx(async (c) => {
    // the user row serialises payouts and wallet credits for this retailer
    await q1(c, 'SELECT id FROM users WHERE id = ? FOR UPDATE', [me]);
    if (b.kind === 'upi' && await q1(c, "SELECT id FROM incentive_payouts WHERE partner_retailer_id = ? AND status = 'requested'", [me])) throw new AppError(409, 'PAYOUT_OPEN', 'You already have a withdrawal being processed');
    const s = await loadIncentiveSettings(c);
    const rows = await q<any>(c, "SELECT id, amount_paise FROM partner_incentives WHERE partner_retailer_id = ? AND status = 'available' AND payout_id IS NULL FOR UPDATE", [me]);
    const available = rows.reduce((t, r) => t + Number(r.amount_paise), 0);
    const w = withdrawal(available, await incentiveToRecover(c, me), b.kind === 'upi' ? s.min_payout_paise : 0);
    if (b.kind === 'upi' && !w.ok) throw new AppError(409, 'BELOW_MIN_PAYOUT', `You can withdraw once at least ₹${money(s.min_payout_paise)} is available (now ₹${money(w.amount)})`);
    if (b.kind === 'app_credit') {
      const d = await ownerIncentiveDues(c, me);
      if (w.amount <= 0) throw new AppError(409, 'NOTHING_AVAILABLE', 'No incentive is available yet');
      if (appCredit(w.amount, Math.max(0, d.outstanding - d.checking)) <= 0) throw new AppError(409, 'NO_DUES', 'You have no incentive dues to pay with your wallet');
    }
    const p = await exec(c, 'INSERT INTO incentive_payouts (partner_retailer_id, kind, amount_paise, recovered_paise, upi_id, status, decided_at) VALUES (?,?,?,?,?,?,?)',
      [me, b.kind, w.amount, w.recover, b.kind === 'upi' ? b.upi_id : null, b.kind === 'upi' ? 'requested' : 'paid', b.kind === 'upi' ? null : new Date()]);
    for (const r of rows) await exec(c, 'UPDATE partner_incentives SET payout_id = ?, paid_paise = amount_paise WHERE id = ?', [p.insertId, r.id]);
    if (b.kind === 'app_credit') {
      await exec(c, "INSERT INTO incentive_dues_payments (owner_retailer_id, amount_paise, method, utr, status, decided_at) VALUES (?,?,'wallet',?,'confirmed',UTC_TIMESTAMP())", [me, w.amount, `WALLET-${p.insertId}`]);
      for (const r of rows) await exec(c, 'INSERT INTO partner_incentive_events (incentive_id, kind, delta_paise, note, actor_id) VALUES (?,?,0,?,?)', [r.id, 'paid_out', `app credit ${p.insertId}`, me]);
    }
    return { id: p.insertId as number, amount: w.amount, recovered: w.recover };
  });
  if (b.kind === 'app_credit') await releaseIncentives();       // my payment may free my partners' incentives
  await audit(me, `incentive.payout_${b.kind}`, 'incentive_payouts', out.id, out);
  res.status(201).json({ id: out.id, kind: b.kind, amount: money(out.amount), recovered: money(out.recovered), status: b.kind === 'upi' ? 'requested' : 'paid' });
}));

incentivesRetailerRouter.get('/incentives/payouts', asyncHandler(async (req, res) => {
  res.json({ payouts: (await q<any>(pool, 'SELECT * FROM incentive_payouts WHERE partner_retailer_id = ? ORDER BY id DESC LIMIT 50', [req.auth!.userId])).map(presentPayout) });
}));

// =============================================================================================
// Admin
// =============================================================================================

adminIncentivesRouter.get('/incentives/settings', asyncHandler(async (_req, res) => {
  const s = await loadIncentiveSettings(pool);
  res.json({ hold_days: s.hold_days, min_payout: money(s.min_payout_paise) });
}));
adminIncentivesRouter.put('/incentives/settings', asyncHandler(async (req, res) => {
  const b = z.object({ hold_days: z.coerce.number().int().min(0).max(60).optional(), min_payout: z.union([z.string(), z.number()]).transform((v) => toPaise(v)).optional() }).parse(req.body);
  const cur = await loadIncentiveSettings(pool);
  await exec(pool, 'UPDATE incentive_settings SET hold_days = ?, min_payout_paise = ?, updated_by = ? WHERE id = 1', [b.hold_days ?? cur.hold_days, Math.max(0, b.min_payout ?? cur.min_payout_paise), req.auth!.userId]);
  await audit(req.auth!.userId, 'incentive.settings', 'incentive_settings', 1, { before: cur, after: b });
  const s = await loadIncentiveSettings(pool);
  res.json({ hold_days: s.hold_days, min_payout: money(s.min_payout_paise) });
}));

adminIncentivesRouter.get('/incentives/summary', asyncHandler(async (_req, res) => {
  await releaseIncentives();
  const t = (await q1<any>(pool, `SELECT COUNT(*) n, COALESCE(SUM(amount_paise),0) total, COALESCE(SUM(original_paise - amount_paise),0) reversed,
      COALESCE(SUM(CASE WHEN status = 'pending' THEN amount_paise END),0) pending, COALESCE(SUM(CASE WHEN status = 'available' AND payout_id IS NULL THEN amount_paise END),0) available,
      COALESCE(SUM(CASE WHEN source = 'order' THEN 1 END),0) from_orders, COALESCE(SUM(CASE WHEN source = 'lead' THEN 1 END),0) from_leads FROM partner_incentives`))!;
  const paid = Number((await q1<any>(pool, "SELECT COALESCE(SUM(amount_paise),0) v FROM incentive_dues_payments WHERE status = 'confirmed'"))!.v);
  const counts = (await q1<any>(pool, `SELECT (SELECT COUNT(*) FROM incentive_dues_payments WHERE status = 'pending') dues_to_check, (SELECT COUNT(*) FROM incentive_payouts WHERE status = 'requested') payouts_to_send,
    (SELECT COUNT(*) FROM order_attributions WHERE status = 'open') open_orders`))!;
  const owing = await q<any>(pool, `SELECT pi.owner_retailer_id id, rs.name store, SUM(pi.amount_paise) owed,
      (SELECT COALESCE(SUM(amount_paise),0) FROM incentive_dues_payments p WHERE p.owner_retailer_id = pi.owner_retailer_id AND p.status = 'confirmed') paid
    FROM partner_incentives pi LEFT JOIN retailer_stores rs ON rs.retailer_id = pi.owner_retailer_id GROUP BY pi.owner_retailer_id, rs.name HAVING owed > paid ORDER BY owed - paid DESC LIMIT 20`);
  res.json({
    incentives: Number(t.n), total: money(t.total), reversed: money(t.reversed), pending: money(t.pending), available: money(t.available), from_orders: Number(t.from_orders), from_leads: Number(t.from_leads),
    dues_collected: money(paid), dues_outstanding: money(Math.max(0, Number(t.total) - paid)), dues_to_check: Number(counts.dues_to_check), payouts_to_send: Number(counts.payouts_to_send), open_orders: Number(counts.open_orders),
    owners_owing: owing.map((r) => ({ id: r.id, store: r.store, outstanding: money(Number(r.owed) - Number(r.paid)) })),
  });
}));

adminIncentivesRouter.get('/incentives/ledger', asyncHandler(async (req, res) => {
  const qs = page.extend({ status: z.enum(['pending', 'available', 'reversed']).optional(), retailer_id: z.coerce.number().int().positive().optional() }).parse(req.query);
  const where: string[] = []; const args: unknown[] = [];
  if (qs.status) { where.push('pi.status = ?'); args.push(qs.status); }
  if (qs.retailer_id) { where.push('(pi.partner_retailer_id = ? OR pi.owner_retailer_id = ?)'); args.push(qs.retailer_id, qs.retailer_id); }
  const rows = await q<any>(pool, `${LEDGER_SQL} ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY pi.id DESC LIMIT ? OFFSET ?`, [...args, qs.limit, qs.offset]);
  res.json({ incentives: rows.map(presentIncentive) });
}));

/** A disputed incentive (wrong lead marked sold, fraud): cancelled with a reason, before it is paid out. */
adminIncentivesRouter.post('/incentives/:id/reverse', asyncHandler(async (req, res) => {
  const { reason } = z.object({ reason: z.string().trim().min(3).max(200) }).parse(req.body);
  const id = idParam(req);
  const row = await withTx(async (c) => {
    const r = await q1<any>(c, 'SELECT * FROM partner_incentives WHERE id = ? FOR UPDATE', [id]);
    if (!r) throw notFound('Incentive');
    if (r.payout_id) throw new AppError(409, 'PAID_OUT', 'This incentive is already in a payout');
    if (r.status === 'reversed') throw new AppError(409, 'ALREADY_REVERSED', 'Already reversed');
    await exec(c, "UPDATE partner_incentives SET amount_paise = 0, status = 'reversed' WHERE id = ?", [id]);
    await exec(c, 'INSERT INTO partner_incentive_events (incentive_id, kind, delta_paise, note, actor_id) VALUES (?,?,?,?,?)', [id, 'reversed', -Number(r.amount_paise), reason, req.auth!.userId]);
    return r;
  });
  await audit(req.auth!.userId, 'incentive.reverse', 'partner_incentives', id, { amount: row.amount_paise, reason });
  notifyUsers([Number(row.partner_retailer_id)], 'Incentive cancelled', `₹${money(row.amount_paise)}: ${reason}`, { type: 'partner_incentive' });
  res.json({ status: 'reversed' });
}));

adminIncentivesRouter.get('/incentives/dues-payments', asyncHandler(async (req, res) => {
  const { status } = z.object({ status: z.enum(['pending', 'confirmed', 'rejected']).default('pending') }).parse(req.query);
  const rows = await q<any>(pool, 'SELECT p.*, rs.name owner_shop FROM incentive_dues_payments p LEFT JOIN retailer_stores rs ON rs.retailer_id = p.owner_retailer_id WHERE p.status = ? ORDER BY p.id DESC LIMIT 200', [status]);
  res.json({ payments: rows.map(presentDuesPayment) });
}));
adminIncentivesRouter.post('/incentives/dues-payments/:id/:decision(confirm|reject)', asyncHandler(async (req, res) => {
  const { reason } = z.object({ reason: z.string().trim().max(200).optional() }).parse(req.body ?? {});
  const id = idParam(req); const confirm = req.params.decision === 'confirm';
  const p = await withTx(async (c) => {
    const row = await q1<any>(c, 'SELECT * FROM incentive_dues_payments WHERE id = ? FOR UPDATE', [id]);
    if (!row) throw notFound('Payment');
    if (row.status !== 'pending') throw new AppError(409, 'ALREADY_DECIDED', `This payment is already ${row.status}`);
    await exec(c, 'UPDATE incentive_dues_payments SET status = ?, reject_reason = ?, decided_by = ?, decided_at = UTC_TIMESTAMP() WHERE id = ?', [confirm ? 'confirmed' : 'rejected', confirm ? null : reason ?? 'Payment not found in the company account', req.auth!.userId, id]);
    return row;
  });
  if (confirm) await releaseIncentives();
  await audit(req.auth!.userId, `incentive.dues_${req.params.decision}`, 'incentive_dues_payments', id, { amount: p.amount_paise });
  notifyUsers([Number(p.owner_retailer_id)], confirm ? 'Incentive dues payment confirmed' : 'Incentive dues payment rejected', `₹${money(p.amount_paise)} · UTR ${p.utr}`, { type: 'incentive_dues' });
  res.json({ status: confirm ? 'confirmed' : 'rejected' });
}));

adminIncentivesRouter.get('/incentives/payouts', asyncHandler(async (req, res) => {
  const { status } = z.object({ status: z.enum(['requested', 'paid', 'rejected']).default('requested') }).parse(req.query);
  const rows = await q<any>(pool, "SELECT p.*, rs.name partner_shop FROM incentive_payouts p LEFT JOIN retailer_stores rs ON rs.retailer_id = p.partner_retailer_id WHERE p.status = ? AND p.kind = 'upi' ORDER BY p.id DESC LIMIT 200", [status]);
  res.json({ payouts: rows.map(presentPayout) });
}));
adminIncentivesRouter.post('/incentives/payouts/:id/paid', asyncHandler(async (req, res) => {
  const { reference } = z.object({ reference: utr }).parse(req.body);
  const id = idParam(req);
  const p = await withTx(async (c) => {
    const row = await q1<any>(c, "SELECT * FROM incentive_payouts WHERE id = ? AND kind = 'upi' FOR UPDATE", [id]);
    if (!row) throw notFound('Payout');
    if (row.status !== 'requested') throw new AppError(409, 'ALREADY_DECIDED', `This payout is already ${row.status}`);
    await exec(c, "UPDATE incentive_payouts SET status = 'paid', reference = ?, decided_by = ?, decided_at = UTC_TIMESTAMP() WHERE id = ?", [reference.toUpperCase(), req.auth!.userId, id]);
    for (const r of await q<any>(c, 'SELECT id FROM partner_incentives WHERE payout_id = ?', [id])) {
      await exec(c, 'INSERT INTO partner_incentive_events (incentive_id, kind, delta_paise, note, actor_id) VALUES (?,?,0,?,?)', [r.id, 'paid_out', `payout ${id}`, req.auth!.userId]);
    }
    return row;
  });
  await audit(req.auth!.userId, 'incentive.payout_paid', 'incentive_payouts', id, { amount: p.amount_paise, reference });
  notifyUsers([Number(p.partner_retailer_id)], 'Incentive sent', `₹${money(p.amount_paise)} to ${p.upi_id} · Ref ${reference.toUpperCase()}`, { type: 'incentive_payout' });
  res.json({ status: 'paid' });
}));
adminIncentivesRouter.post('/incentives/payouts/:id/reject', asyncHandler(async (req, res) => {
  const { reason } = z.object({ reason: z.string().trim().min(3).max(200) }).parse(req.body);
  const id = idParam(req);
  const p = await withTx(async (c) => {
    const row = await q1<any>(c, "SELECT * FROM incentive_payouts WHERE id = ? AND kind = 'upi' FOR UPDATE", [id]);
    if (!row) throw notFound('Payout');
    if (row.status !== 'requested') throw new AppError(409, 'ALREADY_DECIDED', `This payout is already ${row.status}`);
    await exec(c, "UPDATE incentive_payouts SET status = 'rejected', reject_reason = ?, decided_by = ?, decided_at = UTC_TIMESTAMP() WHERE id = ?", [reason, req.auth!.userId, id]);
    await exec(c, 'UPDATE partner_incentives SET payout_id = NULL, paid_paise = 0 WHERE payout_id = ?', [id]);     // back to available
    return row;
  });
  await audit(req.auth!.userId, 'incentive.payout_reject', 'incentive_payouts', id, { reason });
  notifyUsers([Number(p.partner_retailer_id)], 'Withdrawal not sent', reason, { type: 'incentive_payout' });
  res.json({ status: 'rejected' });
}));
