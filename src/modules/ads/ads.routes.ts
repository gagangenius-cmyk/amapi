import crypto from 'crypto';
import express, { Router } from 'express';
import { z } from 'zod';
import { exec, pool, q, q1 } from '../../db/pool';
import { authenticate, requireRole, requireTwoFactor } from '../../middleware/auth';
import { notifyUsers } from '../../services/notify';
import { EXT, sniffImage, storage } from '../../services/storage';
import { audit } from '../../utils/audit';
import { AppError, asyncHandler, notFound } from '../../utils/errors';
import { idParam } from '../../utils/http';
import { fromPaise, toPaise } from '../../utils/money';
import { companyPayment, upiUri } from '../subscription/subscription.service';
import { todayIst } from '../store/store.service';

/*
 * Advertisement banners. The admin uploads the company's own banners and manages everything; a retailer can book a paid banner
 * (choose a plan, upload the picture, pay the company and give the reference) which the admin approves; customers see the approved
 * ones that are running today and aimed at their pincode. Money is never handled here: the reference is checked by the admin.
 */
export const adsRouter = Router();
adsRouter.use(authenticate, requireTwoFactor);   // the admin approves paid banners here: same second-factor rule as /admin

const rawImage = express.raw({ type: ['image/*', 'application/octet-stream'], limit: '4mb' });
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Date looks like 2026-12-01');
const pinList = z.string().trim().max(500).regex(/^(\d{2,6})(\s*,\s*\d{2,6})*$/, 'Pincodes (or their first digits), separated by commas').nullable().optional().or(z.literal('').transform(() => null));
const fields = {
  title: z.string().trim().min(2).max(120), category: z.enum(['festival', 'product', 'brand', 'offer', 'other']).default('offer'),
  position: z.enum(['home', 'category', 'store']).default('home'), pincodes: pinList, starts_on: date.nullable().optional(), ends_on: date.nullable().optional(),
};

const addDays = (iso: string, n: number) => new Date(Date.parse(`${iso}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
const day = (v: any) => (v == null ? null : v instanceof Date ? v.toISOString().slice(0, 10) : String(v).slice(0, 10));
const present = (a: any) => ({
  id: a.id, retailer_id: a.retailer_id, retailer_name: a.retailer_name ?? null, title: a.title, category: a.category, position: a.position, pincodes: a.pincodes,
  image_url: a.image_key ? `/api/v1/media/${a.image_key}` : null, status: a.status, starts_on: day(a.starts_on), ends_on: day(a.ends_on),
  plan_name: a.plan_name, days: a.days, price: fromPaise(Number(a.price_paise)), payment_ref: a.payment_ref, reject_reason: a.reject_reason, views: Number(a.views), clicks: Number(a.clicks),
});
const presentPlan = (p: any) => ({ id: p.id, name: p.name, days: p.days, price: fromPaise(Number(p.price_paise)), is_active: !!p.is_active });
const find = async (id: number) => (await q1<any>(pool, 'SELECT * FROM ad_banners WHERE id = ?', [id]))!;

/** A banner the caller may change: the admin any, a retailer only their own. */
async function mine(req: any) {
  const a = await q1<any>(pool, 'SELECT * FROM ad_banners WHERE id = ?', [idParam(req)]);
  if (!a || (req.auth.role === 'retailer' && Number(a.retailer_id) !== req.auth.userId)) throw notFound('Banner');
  return a;
}

// ---- Plans (what a retailer can book). No active plan = paid banners are off.
adsRouter.get('/plans', requireRole('admin', 'retailer'), asyncHandler(async (req, res) => {
  const rows = await q<any>(pool, `SELECT * FROM ad_plans ${req.auth!.role === 'admin' ? '' : 'WHERE is_active = 1'} ORDER BY price_paise, days`);
  res.json({ plans: rows.map(presentPlan) });
}));
const planBody = z.object({ name: z.string().trim().min(2).max(80), days: z.number().int().min(1).max(365), price: z.union([z.string(), z.number()]), is_active: z.boolean().default(true) });
adsRouter.post('/plans', requireRole('admin'), asyncHandler(async (req, res) => {
  const b = planBody.parse(req.body);
  const price = toPaise(b.price);
  if (price <= 0) throw new AppError(400, 'BAD_PRICE', 'Price must be more than zero');
  const r = await exec(pool, 'INSERT INTO ad_plans (name, days, price_paise, is_active) VALUES (?,?,?,?)', [b.name, b.days, price, b.is_active ? 1 : 0]);
  res.status(201).json(presentPlan(await q1(pool, 'SELECT * FROM ad_plans WHERE id = ?', [r.insertId])));
}));
adsRouter.put('/plans/:id', requireRole('admin'), asyncHandler(async (req, res) => {
  const b = z.object({ is_active: z.boolean() }).parse(req.body);
  const r = await exec(pool, 'UPDATE ad_plans SET is_active = ? WHERE id = ?', [b.is_active ? 1 : 0, idParam(req)]);
  if (!r.affectedRows) throw notFound('Plan');
  res.json({ ok: true });
}));

// ---- Customers
adsRouter.get('/live', requireRole('customer'), asyncHandler(async (req, res) => {
  const { position } = z.object({ position: z.enum(['home', 'category', 'store']).default('home') }).parse(req.query);
  const me = await q1<any>(pool, 'SELECT pincode FROM customer_profiles WHERE user_id = ?', [req.auth!.userId]);
  const pin = String(me?.pincode ?? '');
  const today = todayIst();
  const rows = await q<any>(pool, `SELECT * FROM ad_banners WHERE status = 'approved' AND position = ? AND image_key IS NOT NULL
      AND (starts_on IS NULL OR starts_on <= ?) AND (ends_on IS NULL OR ends_on >= ?) ORDER BY (price_paise > 0) DESC, price_paise DESC, id DESC LIMIT 50`, [position, today, today]);
  const shown = rows.filter((a) => !a.pincodes || (pin && String(a.pincodes).split(',').some((p) => pin.startsWith(p.trim())))).slice(0, 10);
  if (shown.length) await exec(pool, 'UPDATE ad_banners SET views = views + 1 WHERE id IN (?)', [shown.map((a) => a.id)]);
  res.json({ banners: shown.map((a) => ({ id: a.id, title: a.title, image_url: `/api/v1/media/${a.image_key}`, retailer_id: a.retailer_id })) });
}));
adsRouter.post('/:id/click', requireRole('customer'), asyncHandler(async (req, res) => {
  await exec(pool, "UPDATE ad_banners SET clicks = clicks + 1 WHERE id = ? AND status = 'approved'", [idParam(req)]);
  res.json({ ok: true });
}));

// ---- Admin and retailer
adsRouter.use(requireRole('admin', 'retailer'));

adsRouter.get('/', asyncHandler(async (req, res) => {
  const admin = req.auth!.role === 'admin';
  const rows = await q<any>(pool, `SELECT a.*, u.name retailer_name FROM ad_banners a LEFT JOIN users u ON u.id = a.retailer_id ${admin ? '' : 'WHERE a.retailer_id = ?'}
      ORDER BY (a.status = 'pending') DESC, a.id DESC LIMIT 200`, admin ? [] : [req.auth!.userId]);
  const pay = admin ? null : await companyPayment();
  res.json({ banners: rows.map(present), ...(pay ? { pay_to: pay } : {}) });
}));

adsRouter.post('/', asyncHandler(async (req, res) => {
  const retailer = req.auth!.role === 'retailer';
  const b = z.object({ ...fields, plan_id: z.number().int().positive().optional() }).parse(req.body);
  if (b.starts_on && b.ends_on && b.ends_on < b.starts_on) throw new AppError(400, 'BAD_DATES', 'The end date is before the start date');
  let plan: any = null;
  if (retailer) {
    plan = b.plan_id ? await q1<any>(pool, 'SELECT * FROM ad_plans WHERE id = ? AND is_active = 1', [b.plan_id]) : null;
    if (!plan) throw new AppError(400, 'NO_PLAN', 'Choose a banner plan');
  }
  const r = await exec(pool, `INSERT INTO ad_banners (retailer_id, title, category, position, pincodes, status, starts_on, ends_on, plan_name, days, price_paise) VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
    [retailer ? req.auth!.userId : null, b.title, b.category, b.position, b.pincodes?.replace(/\s/g, '') ?? null, retailer ? 'draft' : 'approved',
      b.starts_on ?? null, retailer ? null : b.ends_on ?? null, plan?.name ?? null, plan?.days ?? null, plan?.price_paise ?? 0]);
  const a = await find(r.insertId);
  const upi = retailer ? await companyPayment() : null;
  res.status(201).json({ ...present(a), ...(upi ? { pay_to: upi, upi_link: upi.upi_id ? upiUri(upi.upi_id, upi.payee, Number(a.price_paise), `AAYME banner ${a.id}`) : null } : {}) });
}));

adsRouter.post('/:id/image', rawImage, asyncHandler(async (req, res) => {
  const a = await mine(req);
  if (req.auth!.role === 'retailer' && !['draft', 'rejected'].includes(a.status)) throw new AppError(409, 'LOCKED', 'This banner is already submitted. Its picture cannot change now.');
  const mime = Buffer.isBuffer(req.body) && req.body.length ? sniffImage(req.body) : null;
  if (!mime) throw new AppError(415, 'BAD_IMAGE', 'Send a JPEG, PNG or WebP image as the request body (max 4 MB)');
  const key = crypto.randomBytes(20).toString('hex');
  await storage.put(`${key}.${EXT[mime]}`, req.body, mime);
  await exec(pool, 'UPDATE ad_banners SET image_key = ?, image_mime = ? WHERE id = ?', [key, mime, a.id]);
  res.status(201).json(present(await find(a.id)));
}));

/** The retailer has paid the company and gives the transaction reference: the banner goes to the admin for approval. */
adsRouter.post('/:id/payment', requireRole('retailer'), asyncHandler(async (req, res) => {
  const a = await mine(req);
  const b = z.object({ reference: z.string().trim().min(4).max(80) }).parse(req.body);
  if (!['draft', 'rejected'].includes(a.status)) throw new AppError(409, 'LOCKED', 'This banner is already submitted');
  if (!a.image_key) throw new AppError(409, 'NO_IMAGE', 'Add the banner picture first');
  await exec(pool, "UPDATE ad_banners SET payment_ref = ?, status = 'pending', reject_reason = NULL WHERE id = ?", [b.reference, a.id]);
  const admins = (await q<any>(pool, "SELECT id FROM users WHERE role = 'admin' AND is_active = 1")).map((u) => Number(u.id));
  notifyUsers(admins, 'Banner waiting for approval', a.title, { type: 'ad_banner_admin', id: a.id });
  res.json(present(await find(a.id)));
}));

/** The admin approves (after checking the money arrived), rejects, pauses or resumes. A paid banner's days start on approval. */
adsRouter.post('/:id/:what(approve|reject|pause|resume)', requireRole('admin'), asyncHandler(async (req, res) => {
  const a = await mine(req);
  const what = req.params.what;
  const need: Record<string, string> = { approve: 'pending', reject: 'pending', pause: 'approved', resume: 'paused' };
  if (a.status !== need[what]) throw new AppError(409, 'WRONG_STATE', `Only a ${need[what]} banner can be ${what}d`);
  if (what === 'approve') {
    const today = todayIst();
    const from = day(a.starts_on) && day(a.starts_on)! > today ? day(a.starts_on)! : today;
    await exec(pool, "UPDATE ad_banners SET status = 'approved', starts_on = ?, ends_on = ?, decided_at = UTC_TIMESTAMP() WHERE id = ?", [from, a.days ? addDays(from, a.days - 1) : day(a.ends_on), a.id]);
  } else if (what === 'reject') {
    const { reason } = z.object({ reason: z.string().trim().min(3).max(200) }).parse(req.body);
    await exec(pool, "UPDATE ad_banners SET status = 'rejected', reject_reason = ?, decided_at = UTC_TIMESTAMP() WHERE id = ?", [reason, a.id]);
  } else await exec(pool, 'UPDATE ad_banners SET status = ? WHERE id = ?', [what === 'pause' ? 'paused' : 'approved', a.id]);
  await audit(req.auth!.userId, `ad.${what}`, 'ad_banner', a.id, {});
  if (a.retailer_id && (what === 'approve' || what === 'reject')) notifyUsers([Number(a.retailer_id)], what === 'approve' ? 'Your banner is live' : 'Your banner was not approved', a.title, { type: 'ad_banner', id: a.id });
  res.json(present(await find(a.id)));
}));

/** The admin removes any banner; a retailer only one that has not gone to approval. */
adsRouter.delete('/:id', asyncHandler(async (req, res) => {
  const a = await mine(req);
  if (req.auth!.role === 'retailer' && !['draft', 'rejected'].includes(a.status)) throw new AppError(409, 'LOCKED', 'A submitted or running banner cannot be removed. Ask the company.');
  await exec(pool, 'DELETE FROM ad_banners WHERE id = ?', [a.id]);
  res.status(204).end();
}));
