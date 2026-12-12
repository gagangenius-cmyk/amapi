import { Router } from 'express';
import { z } from 'zod';
import { Conn, exec, pool, q, q1, withTx } from '../../db/pool';
import { notifyUsers } from '../../services/notify';
import { audit } from '../../utils/audit';
import { AppError, asyncHandler, notFound } from '../../utils/errors';
import { idParam } from '../../utils/http';
import { fromPaise, toPaise } from '../../utils/money';
import { PLAY_STORE_URL, presentStore } from '../store/store.service';
import { codeFromReferral, matchesTarget, Method, METHODS, referralCode, referralQrText, sameTerms, Target, targetProblem, Terms, termsProblem } from './promo.calc';
import { areaOfPincode } from './pincodes';
import { areaOf, expireLeads, loadTarget, presentLead, presentVersion, promotionImage, reach, versionTerms } from './promo.service';
import { accrueLeadIncentive } from '../incentives/incentive.service';

/*
 * Business Promotions, mounted inside the store router (the caller is a signed-in retailer):
 *   owner:    /store/promotions/*   and the leads they receive  /store/leads/incoming, /store/leads/:id/status
 *   partner:  /store/offers/*        and the leads they brought   /store/leads/mine
 * and for customers (customerPromoRouter, inside the customer router): /customer/promo/:code
 */
export const promotionsRouter = Router();
export const customerPromoRouter = Router();

const NOTIFY_CAP = 300;
const rupees = (msg: string) => z.union([z.string(), z.number()]).transform((v, ctx) => { try { return toPaise(v); } catch { ctx.addIssue({ code: 'custom', message: msg }); return z.NEVER; } });
const optRupees = (msg: string) => z.union([z.string(), z.number()]).nullable().optional().transform((v, ctx) => {
  if (v == null || v === '') return null;
  try { return toPaise(v); } catch { ctx.addIssue({ code: 'custom', message: msg }); return z.NEVER; }
});
const optText = (n: number) => z.string().trim().max(n).nullable().optional().transform((v) => (v ? v : null));

const targetBody = z.object({
  target_method: z.enum(METHODS as [Method, ...Method[]]).default('same'),
  pincodes: z.array(z.string().trim()).max(50).default([]),
  radius_km: z.number().int().nullable().optional(),
  categories: z.array(z.string().trim().min(1).max(80)).max(20).default([]),
});
const termsBody = z.object({
  description: optText(2000), mrp: optRupees('Enter the M.R.P. in rupees'), price: rupees('Enter the selling price in rupees'),
  allow_lead: z.boolean(), allow_direct: z.boolean(),
  lead_incentive: optRupees('Enter the lead incentive in rupees'), sale_incentive: optRupees('Enter the sale incentive in rupees'),
  customer_offer: optText(255), stock_units: z.number().int().min(0).max(10_000_000).nullable().optional(),
  delivery_by: z.enum(['owner', 'partner']).default('owner'), warranty: optText(255), return_policy: optText(255),
  lead_valid_days: z.number().int().default(15), valid_days: z.number().int().min(1).max(366),
});
const promoBody = targetBody.merge(termsBody).extend({ store_product_id: z.number().int().positive().nullable().optional(), title: z.string().trim().min(2).max(190).optional() });

function termsOf(b: z.infer<typeof termsBody>): Terms {
  return {
    description: b.description ?? null, mrp_paise: b.mrp ?? null, price_paise: b.price, allow_lead: b.allow_lead, allow_direct: b.allow_direct,
    lead_incentive_paise: b.allow_lead ? b.lead_incentive ?? 0 : 0, sale_incentive_paise: b.allow_direct ? b.sale_incentive ?? 0 : 0,
    customer_offer: b.customer_offer ?? null, stock_units: b.stock_units ?? null, delivery_by: b.delivery_by, warranty: b.warranty ?? null, return_policy: b.return_policy ?? null,
    lead_valid_days: b.lead_valid_days, valid_until: new Date(Date.now() + b.valid_days * 86400_000),
  };
}

/** The owner's area turned into a target (location from their store, district / state from the pincode directory). */
async function buildTarget(ownerId: number, b: z.infer<typeof targetBody>): Promise<Target> {
  const area = await areaOf(pool, ownerId);
  if (!area.pincode) throw new AppError(409, 'NO_PINCODE', 'Add your shop pincode in Store settings first');
  const pin = b.target_method === 'district' || b.target_method === 'state' ? await areaOfPincode(area.pincode) : null;
  const t: Target = {
    method: b.target_method, main_pincode: area.pincode, pincodes: [...new Set(b.pincodes)], district: pin?.district ?? area.district, state: pin?.state ?? area.state,
    lat: area.lat, lng: area.lng, radius_km: b.radius_km ?? null, categories: [...new Set(b.categories)],
  };
  const problem = targetProblem(t);
  if (problem) throw new AppError(400, 'BAD_TARGET', problem);
  return t;
}

async function insertVersion(c: Conn, promotionId: number, t: Terms) {
  const n = Number((await q1<any>(c, 'SELECT COALESCE(MAX(version),0) + 1 n FROM promotion_versions WHERE promotion_id = ?', [promotionId]))!.n);
  const r = await exec(c, `INSERT INTO promotion_versions (promotion_id, version, description, mrp_paise, price_paise, allow_lead, allow_direct, lead_incentive_paise, sale_incentive_paise,
    customer_offer, stock_units, delivery_by, warranty, return_policy, lead_valid_days, valid_until) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    [promotionId, n, t.description, t.mrp_paise, t.price_paise, t.allow_lead ? 1 : 0, t.allow_direct ? 1 : 0, t.lead_incentive_paise, t.sale_incentive_paise, t.customer_offer, t.stock_units,
      t.delivery_by, t.warranty, t.return_policy, t.lead_valid_days, t.valid_until]);
  await exec(c, 'UPDATE promotions SET current_version_id = ? WHERE id = ?', [r.insertId, promotionId]);
  return r.insertId as number;
}

async function saveTarget(c: Conn, promotionId: number, t: Target) {
  await exec(c, 'UPDATE promotions SET target_method = ?, main_pincode = ?, district = ?, state = ?, lat = ?, lng = ?, radius_km = ? WHERE id = ?',
    [t.method, t.main_pincode, t.district, t.state, t.lat, t.lng, t.method === 'nearby' ? t.radius_km : null, promotionId]);
  await exec(c, 'DELETE FROM promotion_pincodes WHERE promotion_id = ?', [promotionId]);
  if (t.method === 'selected' && t.pincodes.length) await exec(c, 'INSERT INTO promotion_pincodes (promotion_id, pincode) VALUES ?', [t.pincodes.map((p) => [promotionId, p])]);
  await exec(c, 'DELETE FROM promotion_categories WHERE promotion_id = ?', [promotionId]);
  if (t.categories.length) await exec(c, 'INSERT INTO promotion_categories (promotion_id, category) VALUES ?', [t.categories.map((x) => [promotionId, x])]);
}

const presentTarget = (t: Target) => ({ method: t.method, main_pincode: t.main_pincode, pincodes: t.pincodes, district: t.district, state: t.state, radius_km: t.radius_km, categories: t.categories });

async function ownPromotion(me: number, id: number, c: Conn = pool, lock = false) {
  const p = await q1<any>(c, `SELECT * FROM promotions WHERE id = ? AND owner_retailer_id = ?${lock ? ' FOR UPDATE' : ''}`, [id, me]);
  if (!p) throw notFound('Promotion');
  return p;
}

// =============================================================================================
// Owner: my promotions
// =============================================================================================

/** How many shops a target would reach, before publishing. */
promotionsRouter.post('/promotions/estimate', asyncHandler(async (req, res) => {
  const me = req.auth!.userId;
  const t = await buildTarget(me, targetBody.parse(req.body));
  const ids = await reach(t, me);
  res.json({ count: ids.length, target: presentTarget(t) });
}));

promotionsRouter.post('/promotions', asyncHandler(async (req, res) => {
  const me = req.auth!.userId;
  const b = promoBody.parse(req.body);
  let title = b.title;
  if (b.store_product_id) {
    const sp = await q1<any>(pool, 'SELECT name FROM store_products WHERE id = ? AND retailer_id = ? AND deleted_at IS NULL', [b.store_product_id, me]);
    if (!sp) throw new AppError(404, 'PRODUCT_NOT_FOUND', 'Choose one of your own products');
    title = title ?? sp.name;
  }
  if (!title) throw new AppError(400, 'NO_TITLE', 'Give the promotion a name, or choose a product');
  const terms = termsOf(b);
  const problem = termsProblem(terms);
  if (problem) throw new AppError(400, 'BAD_TERMS', problem);
  const t = await buildTarget(me, b);
  const id = await withTx(async (c) => {
    const r = await exec(c, 'INSERT INTO promotions (owner_retailer_id, store_product_id, title, main_pincode) VALUES (?,?,?,?)', [me, b.store_product_id ?? null, title, t.main_pincode]);
    await saveTarget(c, r.insertId, t);
    await insertVersion(c, r.insertId, terms);
    return r.insertId as number;
  });
  await audit(me, 'promotion.created', 'promotions', id, { method: t.method, price: terms.price_paise, lead: terms.lead_incentive_paise, sale: terms.sale_incentive_paise });
  const shops = await reach(t, me, NOTIFY_CAP);
  const store = await q1<any>(pool, 'SELECT name FROM retailer_stores WHERE retailer_id = ?', [me]);
  notifyUsers(shops, 'New business offer', `${store?.name ?? 'A shop'} wants partners for ${title}. Earn up to ₹${Math.max(terms.lead_incentive_paise, terms.sale_incentive_paise) / 100} per customer.`, { type: 'business_offer', id });
  res.status(201).json({ id, reached: shops.length });
}));

promotionsRouter.get('/promotions/mine', asyncHandler(async (req, res) => {
  const me = req.auth!.userId;
  await expireLeads(pool, { ownerId: me });
  const rows = await q<any>(pool, `SELECT p.*, v.price_paise, v.mrp_paise, v.lead_incentive_paise, v.sale_incentive_paise, v.allow_lead, v.allow_direct, v.valid_until, v.version,
      (SELECT COUNT(*) FROM promotion_partners pp WHERE pp.promotion_id = p.id AND pp.status = 'active') partners,
      (SELECT COUNT(*) FROM promotion_leads l WHERE l.promotion_id = p.id AND l.status IN ('new','contacted')) open_leads,
      (SELECT COUNT(*) FROM promotion_leads l WHERE l.promotion_id = p.id AND l.status = 'won') won_leads
    FROM promotions p JOIN promotion_versions v ON v.id = p.current_version_id WHERE p.owner_retailer_id = ? ORDER BY p.id DESC LIMIT 100`, [me]);
  res.json({
    promotions: await Promise.all(rows.map(async (p) => ({
      id: p.id, title: p.title, status: p.status, expired: new Date(p.valid_until).getTime() <= Date.now(), version: p.version, image_url: await promotionImage(p.store_product_id),
      price: Number(p.price_paise) / 100, lead_incentive: p.allow_lead ? Number(p.lead_incentive_paise) / 100 : null, sale_incentive: p.allow_direct ? Number(p.sale_incentive_paise) / 100 : null,
      valid_until: p.valid_until, target_method: p.target_method, partners: Number(p.partners), open_leads: Number(p.open_leads), won_leads: Number(p.won_leads),
    }))),
  });
}));

promotionsRouter.get('/promotions/:id', asyncHandler(async (req, res) => {
  const me = req.auth!.userId;
  const p = await ownPromotion(me, idParam(req));
  await expireLeads(pool, { promotionId: p.id });
  const v = (await q1<any>(pool, 'SELECT * FROM promotion_versions WHERE id = ?', [p.current_version_id]))!;
  const partners = await q<any>(pool, `SELECT pp.*, rs.name shop, rs.phone, pv.version accepted_version,
      (SELECT COUNT(*) FROM promotion_leads l WHERE l.partner_id = pp.id) leads, (SELECT COUNT(*) FROM promotion_leads l WHERE l.partner_id = pp.id AND l.status = 'won') won
    FROM promotion_partners pp JOIN promotion_versions pv ON pv.id = pp.version_id LEFT JOIN retailer_stores rs ON rs.retailer_id = pp.partner_retailer_id
    WHERE pp.promotion_id = ? ORDER BY pp.id DESC`, [p.id]);
  const leads = await q<any>(pool, `SELECT l.*, rs.name partner_shop FROM promotion_leads l LEFT JOIN retailer_stores rs ON rs.retailer_id = l.partner_retailer_id
    WHERE l.promotion_id = ? ORDER BY l.id DESC LIMIT 200`, [p.id]);
  res.json({
    id: p.id, title: p.title, status: p.status, store_product_id: p.store_product_id, image_url: await promotionImage(p.store_product_id), created_at: p.created_at,
    terms: presentVersion(v), target: presentTarget(await loadTarget(pool, p)),
    partners: partners.map((x) => ({ id: x.id, retailer_id: x.partner_retailer_id, shop: x.shop, phone: x.phone, status: x.status, accepted_version: x.accepted_version, accepted_at: x.accepted_at, leads: Number(x.leads), won: Number(x.won) })),
    leads: leads.map((l) => presentLead(l, { showPhone: true })),
  });
}));

/** Changing the area applies at once. Changing the terms makes a new version: partners keep the version they accepted until they accept the new one. */
promotionsRouter.put('/promotions/:id', asyncHandler(async (req, res) => {
  const me = req.auth!.userId; const id = idParam(req);
  const b = promoBody.parse(req.body);
  const terms = termsOf(b);
  const problem = termsProblem(terms);
  if (problem) throw new AppError(400, 'BAD_TERMS', problem);
  const t = await buildTarget(me, b);
  const out = await withTx(async (c) => {
    const p = await ownPromotion(me, id, c, true);
    if (p.status === 'ended') throw new AppError(409, 'ENDED', 'This promotion has ended. Make a new one.');
    const cur = (await q1<any>(c, 'SELECT * FROM promotion_versions WHERE id = ?', [p.current_version_id]))!;
    // keep the end date unless the owner moved it by more than a day
    const keepEnd = Math.abs(new Date(cur.valid_until).getTime() - terms.valid_until.getTime()) < 86400_000;
    const next = { ...terms, valid_until: keepEnd ? new Date(cur.valid_until) : terms.valid_until };
    const changed = !sameTerms(versionTerms(cur), next);
    if (changed) await insertVersion(c, id, next);
    if (b.title) await exec(c, 'UPDATE promotions SET title = ? WHERE id = ?', [b.title, id]);
    await saveTarget(c, id, t);
    return { changed, title: b.title ?? p.title };
  });
  await audit(me, 'promotion.updated', 'promotions', id, { new_version: out.changed });
  if (out.changed) {
    const partners = await q<any>(pool, "SELECT partner_retailer_id id FROM promotion_partners WHERE promotion_id = ? AND status = 'active'", [id]);
    notifyUsers(partners.map((x) => Number(x.id)), 'Offer terms changed', `New terms for ${out.title}. Your accepted terms stay until you accept the new ones.`, { type: 'business_offer', id });
  }
  res.json({ ok: true, new_version: out.changed });
}));

promotionsRouter.post('/promotions/:id/status', asyncHandler(async (req, res) => {
  const me = req.auth!.userId; const id = idParam(req);
  const { status } = z.object({ status: z.enum(['active', 'paused', 'ended']) }).parse(req.body);
  const p = await ownPromotion(me, id);
  if (p.status === 'ended') throw new AppError(409, 'ENDED', 'This promotion has ended. Make a new one.');
  await exec(pool, 'UPDATE promotions SET status = ? WHERE id = ?', [status, id]);
  await audit(me, 'promotion.status', 'promotions', id, { status });
  res.json({ status });
}));

// =============================================================================================
// Owner: leads received
// =============================================================================================

promotionsRouter.get('/leads/incoming', asyncHandler(async (req, res) => {
  const me = req.auth!.userId;
  const { status } = z.object({ status: z.enum(['open', 'won', 'lost', 'expired', 'all']).default('open') }).parse(req.query);
  await expireLeads(pool, { ownerId: me });
  const cond = status === 'open' ? "AND l.status IN ('new','contacted')" : status === 'all' ? '' : 'AND l.status = ?';
  const rows = await q<any>(pool, `SELECT l.*, p.title, rs.name partner_shop FROM promotion_leads l JOIN promotions p ON p.id = l.promotion_id
    LEFT JOIN retailer_stores rs ON rs.retailer_id = l.partner_retailer_id WHERE l.owner_retailer_id = ? ${cond} ORDER BY l.id DESC LIMIT 200`, status === 'open' || status === 'all' ? [me] : [me, status]);
  res.json({ leads: rows.map((l) => presentLead(l, { showPhone: true })) });
}));

const NEXT: Record<string, string[]> = { new: ['contacted', 'won', 'lost'], contacted: ['won', 'lost'] };

/** The owner records what happened. "won" fixes the partner's incentive from the version the lead was made under. */
promotionsRouter.post('/leads/:id/status', asyncHandler(async (req, res) => {
  const me = req.auth!.userId; const id = idParam(req);
  const b = z.object({ status: z.enum(['contacted', 'won', 'lost']), sale_amount: optRupees('Enter the sale amount in rupees'), note: z.string().trim().max(255).optional() }).parse(req.body);
  const out = await withTx(async (c) => {
    const l = await q1<any>(c, 'SELECT * FROM promotion_leads WHERE id = ? AND owner_retailer_id = ? FOR UPDATE', [id, me]);
    if (!l) throw notFound('Lead');
    if (['new', 'contacted'].includes(l.status) && new Date(l.expires_at).getTime() <= Date.now()) throw new AppError(409, 'LEAD_EXPIRED', 'This lead has expired');
    if (!(NEXT[l.status] ?? []).includes(b.status)) throw new AppError(409, 'BAD_TRANSITION', `A lead that is ${l.status} cannot become ${b.status}`);
    let incentive = 0;
    if (b.status === 'won') {
      const v = (await q1<any>(c, 'SELECT * FROM promotion_versions WHERE id = ?', [l.version_id]))!;
      incentive = Number(l.kind === 'direct' ? v.sale_incentive_paise : v.lead_incentive_paise);
    }
    const closing = b.status !== 'contacted';
    await exec(c, `UPDATE promotion_leads SET status = ?, incentive_paise = ?, sale_amount_paise = COALESCE(?, sale_amount_paise), outcome_note = COALESCE(?, outcome_note)${closing ? ', closed_at = UTC_TIMESTAMP()' : ''} WHERE id = ?`,
      [b.status, incentive, b.sale_amount ?? null, b.note ?? null, id]);
    await exec(c, 'INSERT INTO promotion_lead_events (lead_id, status, note, actor_id) VALUES (?,?,?,?)', [id, b.status, b.note ?? null, me]);
    if (b.status === 'won') await accrueLeadIncentive(c, { id, promotion_id: Number(l.promotion_id), partner_retailer_id: Number(l.partner_retailer_id), owner_retailer_id: me }, incentive, me);   // into the partner's incentive wallet
    return { partner: Number(l.partner_retailer_id), name: l.customer_name, incentive };
  });
  await audit(me, 'promotion.lead_status', 'promotion_leads', id, { status: b.status, incentive: out.incentive });
  const text: Record<string, string> = { contacted: `The shop has contacted ${out.name}.`, won: `${out.name} bought! You earned ₹${out.incentive / 100}.`, lost: `${out.name} did not buy this time.` };
  notifyUsers([out.partner], 'Lead update', text[b.status], { type: 'business_lead', id });
  res.json({ status: b.status, incentive: out.incentive / 100 });
}));

// =============================================================================================
// Partner: offers for my shop, accepting, referral code, bringing leads
// =============================================================================================

/** Active, running promotions (newest first, a few hundred) with their targets, loaded in one go. */
async function runningPromotions() {
  const rows = await q<any>(pool, `SELECT p.*, v.price_paise, v.mrp_paise, v.lead_incentive_paise, v.sale_incentive_paise, v.allow_lead, v.allow_direct, v.valid_until, v.customer_offer,
      rs.name owner_shop, rs.pincode owner_pincode
    FROM promotions p JOIN promotion_versions v ON v.id = p.current_version_id LEFT JOIN retailer_stores rs ON rs.retailer_id = p.owner_retailer_id
    WHERE p.status = 'active' AND v.valid_until > UTC_TIMESTAMP() ORDER BY p.id DESC LIMIT 500`);
  if (!rows.length) return [];
  const ids = rows.map((r) => r.id);
  const pins = await q<any>(pool, 'SELECT promotion_id, pincode FROM promotion_pincodes WHERE promotion_id IN (?)', [ids]);
  const cats = await q<any>(pool, 'SELECT promotion_id, category FROM promotion_categories WHERE promotion_id IN (?)', [ids]);
  return rows.map((p) => ({
    row: p,
    target: { method: p.target_method, main_pincode: p.main_pincode, pincodes: pins.filter((x) => Number(x.promotion_id) === Number(p.id)).map((x) => String(x.pincode)), district: p.district, state: p.state,
      lat: p.lat == null ? null : Number(p.lat), lng: p.lng == null ? null : Number(p.lng), radius_km: p.radius_km == null ? null : Number(p.radius_km), categories: cats.filter((x) => Number(x.promotion_id) === Number(p.id)).map((x) => String(x.category)) } as Target,
  }));
}

const offerCard = async (p: any, joined?: any) => ({
  id: p.id, title: p.title, owner_shop: p.owner_shop, owner_pincode: p.owner_pincode, image_url: await promotionImage(p.store_product_id),
  price: Number(p.price_paise) / 100, mrp: p.mrp_paise == null ? null : Number(p.mrp_paise) / 100, customer_offer: p.customer_offer,
  lead_incentive: p.allow_lead ? Number(p.lead_incentive_paise) / 100 : null, sale_incentive: p.allow_direct ? Number(p.sale_incentive_paise) / 100 : null,
  valid_until: p.valid_until, joined: !!joined, new_terms: joined ? Number(joined.version_id) !== Number(p.current_version_id) : false,
});

promotionsRouter.get('/offers', asyncHandler(async (req, res) => {
  const me = req.auth!.userId;
  const area = await areaOf(pool, me);
  const mine = new Map((await q<any>(pool, "SELECT * FROM promotion_partners WHERE partner_retailer_id = ? AND status = 'active'", [me])).map((x) => [Number(x.promotion_id), x]));
  const all = await runningPromotions();
  const open = all.filter((x) => Number(x.row.owner_retailer_id) !== me && !mine.has(Number(x.row.id)) && matchesTarget(x.target, area));
  // joined ones stay listed even if paused or past their end, so leads already brought can be followed
  const joinedRows = mine.size ? await q<any>(pool, `SELECT p.*, v.price_paise, v.mrp_paise, v.lead_incentive_paise, v.sale_incentive_paise, v.allow_lead, v.allow_direct, v.valid_until, v.customer_offer, rs.name owner_shop, rs.pincode owner_pincode
    FROM promotions p JOIN promotion_versions v ON v.id = p.current_version_id LEFT JOIN retailer_stores rs ON rs.retailer_id = p.owner_retailer_id WHERE p.id IN (?) ORDER BY p.id DESC`, [[...mine.keys()]]) : [];
  res.json({
    area: { pincode: area.pincode, district: area.district, state: area.state },
    offers: await Promise.all(open.map((x) => offerCard(x.row))),
    joined: await Promise.all(joinedRows.map(async (p) => ({ ...(await offerCard(p, mine.get(Number(p.id)))), status: p.status, referral_code: mine.get(Number(p.id))!.referral_code }))),
  });
}));

/** What a partner may see of a promotion: it reaches their shop, or they already joined it. */
async function visibleOffer(me: number, id: number) {
  const p = await q1<any>(pool, 'SELECT p.*, rs.name owner_shop FROM promotions p LEFT JOIN retailer_stores rs ON rs.retailer_id = p.owner_retailer_id WHERE p.id = ?', [id]);
  if (!p || Number(p.owner_retailer_id) === me) throw notFound('Offer');
  const joined = await q1<any>(pool, 'SELECT * FROM promotion_partners WHERE promotion_id = ? AND partner_retailer_id = ?', [id, me]);
  if (!joined && !matchesTarget(await loadTarget(pool, p), await areaOf(pool, me))) throw notFound('Offer');
  return { p, joined };
}

promotionsRouter.get('/offers/:id', asyncHandler(async (req, res) => {
  const me = req.auth!.userId;
  const { p, joined } = await visibleOffer(me, idParam(req));
  await expireLeads(pool, { promotionId: p.id });
  const cur = (await q1<any>(pool, 'SELECT * FROM promotion_versions WHERE id = ?', [p.current_version_id]))!;
  const accepted = joined ? (await q1<any>(pool, 'SELECT * FROM promotion_versions WHERE id = ?', [joined.version_id]))! : null;
  const owner = await q1<any>(pool, 'SELECT * FROM retailer_stores WHERE retailer_id = ?', [p.owner_retailer_id]);
  const leads = joined ? await q<any>(pool, 'SELECT * FROM promotion_leads WHERE partner_id = ? ORDER BY id DESC LIMIT 100', [joined.id]) : [];
  res.json({
    id: p.id, title: p.title, status: p.status, image_url: await promotionImage(p.store_product_id),
    owner: owner ? presentStore(owner) : { name: p.owner_shop },
    terms: presentVersion(cur),
    partnership: joined ? {
      status: joined.status, accepted_terms: presentVersion(accepted), new_terms: Number(joined.version_id) !== Number(cur.id), accepted_at: joined.accepted_at,
      referral_code: joined.referral_code, qr_text: referralQrText(PLAY_STORE_URL, joined.referral_code),
    } : null,
    leads: leads.map((l) => presentLead(l, { showPhone: true })),
  });
}));

promotionsRouter.post('/offers/:id/accept', asyncHandler(async (req, res) => {
  const me = req.auth!.userId; const id = idParam(req);
  const b = z.object({ version_id: z.number().int().positive(), agree: z.literal(true, { message: 'Agree to the terms to join' }) }).parse(req.body);
  const { p, joined } = await visibleOffer(me, id);
  if (p.status !== 'active') throw new AppError(409, 'NOT_ACTIVE', 'This offer is not running right now');
  // the partner agrees to exactly the terms they saw: if the owner changed them meanwhile, they must look again
  if (Number(p.current_version_id) !== b.version_id) throw new AppError(409, 'TERMS_CHANGED', 'The terms changed while you were looking. Read them again.');
  const v = (await q1<any>(pool, 'SELECT valid_until FROM promotion_versions WHERE id = ?', [b.version_id]))!;
  if (new Date(v.valid_until).getTime() <= Date.now()) throw new AppError(409, 'OFFER_OVER', 'This offer has ended');
  let code = joined?.referral_code as string | undefined;
  if (joined) await exec(pool, "UPDATE promotion_partners SET version_id = ?, status = 'active', accepted_at = UTC_TIMESTAMP() WHERE id = ?", [b.version_id, joined.id]);
  else {
    for (let tries = 0; tries < 8 && !code; tries++) {
      const c = referralCode();
      try { await exec(pool, 'INSERT INTO promotion_partners (promotion_id, partner_retailer_id, version_id, referral_code) VALUES (?,?,?,?)', [id, me, b.version_id, c]); code = c; }
      catch (e: any) {
        if (e?.code !== 'ER_DUP_ENTRY') throw e;
        if (!String(e.message).includes('uq_ppart_code')) break;     // joined twice at once: the other call won (a clash on the code just tries another)
      }
    }
    if (!code) code = (await q1<any>(pool, 'SELECT referral_code FROM promotion_partners WHERE promotion_id = ? AND partner_retailer_id = ?', [id, me]))?.referral_code;
    if (!code) throw new AppError(503, 'TRY_AGAIN', 'Could not make a referral code. Try again.');
  }
  await audit(me, 'promotion.accepted', 'promotions', id, { version_id: b.version_id });
  const shop = await q1<any>(pool, 'SELECT name FROM retailer_stores WHERE retailer_id = ?', [me]);
  if (!joined) notifyUsers([Number(p.owner_retailer_id)], 'New partner', `${shop?.name ?? 'A shop'} joined your offer ${p.title}.`, { type: 'business_offer', id });
  res.json({ referral_code: code, qr_text: referralQrText(PLAY_STORE_URL, code!) });
}));

promotionsRouter.post('/offers/:id/leave', asyncHandler(async (req, res) => {
  const me = req.auth!.userId; const id = idParam(req);
  const r = await exec(pool, "UPDATE promotion_partners SET status = 'left' WHERE promotion_id = ? AND partner_retailer_id = ? AND status = 'active'", [id, me]);
  if (!r.affectedRows) throw notFound('Offer');
  res.json({ ok: true });
}));

/**
 * Makes a lead, in one transaction with the promotion row locked, so two partners can never both hold a live lead for the same
 * customer (the "no duplicate lead" rule). Uses the version the partner accepted.
 */
async function makeLead(o: { promotionId: number; partner: any; kind: 'lead' | 'direct'; name: string; phone: string; need: string | null; source: 'partner' | 'customer_link'; consent: string; customerId: number | null }) {
  return withTx(async (c) => {
    const p = await q1<any>(c, 'SELECT * FROM promotions WHERE id = ? FOR UPDATE', [o.promotionId]);
    if (!p || p.status !== 'active') throw new AppError(409, 'NOT_ACTIVE', 'This offer is not running right now');
    const v = (await q1<any>(c, 'SELECT * FROM promotion_versions WHERE id = ?', [o.partner.version_id]))!;
    if (new Date(v.valid_until).getTime() <= Date.now()) throw new AppError(409, 'OFFER_OVER', 'These terms have ended. Accept the new terms of this offer first.');
    if (o.kind === 'lead' && !v.allow_lead) throw new AppError(409, 'NO_LEADS', 'This offer is for direct sales only');
    if (o.kind === 'direct' && !v.allow_direct) throw new AppError(409, 'NO_DIRECT', 'This offer is for leads only');
    if (Number(p.owner_retailer_id) === Number(o.partner.partner_retailer_id)) throw new AppError(409, 'OWN_OFFER', 'This is your own offer');
    await expireLeads(c, { promotionId: o.promotionId });
    const live = await q1<any>(c, "SELECT partner_retailer_id FROM promotion_leads WHERE promotion_id = ? AND customer_phone = ? AND status IN ('new','contacted') LIMIT 1", [o.promotionId, o.phone]);
    if (live) {
      // never says who holds it: the other partner's business is private
      throw new AppError(409, 'LEAD_EXISTS', Number(live.partner_retailer_id) === Number(o.partner.partner_retailer_id)
        ? 'You already brought this customer for this offer'
        : 'This customer already has an active lead for this offer from another shop');
    }
    const won = await q1(c, "SELECT 1 FROM promotion_leads WHERE promotion_id = ? AND customer_phone = ? AND status = 'won' LIMIT 1", [o.promotionId, o.phone]);
    if (won) throw new AppError(409, 'ALREADY_BOUGHT', 'This customer has already bought on this offer');
    const r = await exec(c, `INSERT INTO promotion_leads (promotion_id, version_id, partner_id, partner_retailer_id, owner_retailer_id, customer_id, customer_name, customer_phone, need, kind, source, consent_text, consent_at, expires_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?, UTC_TIMESTAMP(), UTC_TIMESTAMP() + INTERVAL ? DAY)`,
      [o.promotionId, v.id, o.partner.id, o.partner.partner_retailer_id, p.owner_retailer_id, o.customerId, o.name, o.phone, o.need, o.kind, o.source, o.consent, Number(v.lead_valid_days)]);
    await exec(c, "INSERT INTO promotion_lead_events (lead_id, status, note, actor_id) VALUES (?, 'new', ?, ?)", [r.insertId, o.source === 'customer_link' ? 'customer asked to be contacted' : null, o.customerId ?? o.partner.partner_retailer_id]);
    return { id: r.insertId as number, owner: Number(p.owner_retailer_id), title: p.title as string };
  });
}

const CONSENT_PARTNER = 'The customer agreed that this shop shares their name and mobile number with the seller for this offer';
const CONSENT_CUSTOMER = 'The customer asked the seller to contact them about this offer';

promotionsRouter.post('/offers/:id/leads', asyncHandler(async (req, res) => {
  const me = req.auth!.userId; const id = idParam(req);
  const b = z.object({
    kind: z.enum(['lead', 'direct']).default('lead'), customer_name: z.string().trim().min(2).max(120), customer_phone: z.string().regex(/^\d{10}$/, 'Enter a 10-digit mobile number'),
    need: z.string().trim().max(500).optional(), consent: z.literal(true, { message: 'Ask the customer first, then tick the box' }),
  }).parse(req.body);
  const partner = await q1<any>(pool, "SELECT * FROM promotion_partners WHERE promotion_id = ? AND partner_retailer_id = ? AND status = 'active'", [id, me]);
  if (!partner) throw new AppError(403, 'NOT_PARTNER', 'Join this offer first');
  const me2 = await q1<any>(pool, 'SELECT phone FROM users WHERE id = ?', [me]);
  if (me2?.phone === b.customer_phone) throw new AppError(409, 'OWN_NUMBER', 'Enter the customer’s number, not your own');
  const l = await makeLead({ promotionId: id, partner, kind: b.kind, name: b.customer_name, phone: b.customer_phone, need: b.need ?? null, source: 'partner', consent: CONSENT_PARTNER, customerId: null });
  await audit(me, 'promotion.lead_created', 'promotion_leads', l.id, { kind: b.kind });
  const shop = await q1<any>(pool, 'SELECT name FROM retailer_stores WHERE retailer_id = ?', [me]);
  notifyUsers([l.owner], b.kind === 'direct' ? 'New order from a partner' : 'New lead', `${shop?.name ?? 'A partner'}: ${b.customer_name} for ${l.title}`, { type: 'business_lead', id: l.id });
  res.status(201).json({ id: l.id });
}));

promotionsRouter.get('/leads/mine', asyncHandler(async (req, res) => {
  const me = req.auth!.userId;
  await expireLeads(pool, { partnerId: me });
  const rows = await q<any>(pool, `SELECT l.*, p.title, rs.name owner_shop FROM promotion_leads l JOIN promotions p ON p.id = l.promotion_id
    LEFT JOIN retailer_stores rs ON rs.retailer_id = l.owner_retailer_id WHERE l.partner_retailer_id = ? ORDER BY l.id DESC LIMIT 200`, [me]);
  const t = (await q1<any>(pool, `SELECT COALESCE(SUM(CASE WHEN status = 'won' THEN incentive_paise END),0) earned, COUNT(*) total,
      COALESCE(SUM(status = 'won'),0) won, COALESCE(SUM(status IN ('new','contacted')),0) open FROM promotion_leads WHERE partner_retailer_id = ?`, [me]))!;
  res.json({ totals: { earned: Number(t.earned) / 100, total: Number(t.total), won: Number(t.won), open: Number(t.open) }, leads: rows.map((l) => presentLead(l, { showPhone: true })) });
}));

// =============================================================================================
// Customer: a partner's referral link / QR
// =============================================================================================

async function byReferral(code: string) {
  const c = codeFromReferral(code) ?? (/^[A-Za-z0-9]{6,12}$/.test(code) ? code.toUpperCase() : null);
  if (!c) throw notFound('Offer');
  const pp = await q1<any>(pool, "SELECT * FROM promotion_partners WHERE referral_code = ? AND status = 'active'", [c]);
  if (!pp) throw notFound('Offer');
  const p = (await q1<any>(pool, 'SELECT * FROM promotions WHERE id = ?', [pp.promotion_id]))!;
  return { pp, p };
}

customerPromoRouter.get('/promo/:code', asyncHandler(async (req, res) => {
  const { pp, p } = await byReferral(String(req.params.code));
  const v = (await q1<any>(pool, 'SELECT * FROM promotion_versions WHERE id = ?', [pp.version_id]))!;
  const owner = await q1<any>(pool, 'SELECT * FROM retailer_stores WHERE retailer_id = ?', [p.owner_retailer_id]);
  const partner = await q1<any>(pool, 'SELECT name FROM retailer_stores WHERE retailer_id = ?', [pp.partner_retailer_id]);
  const t = presentVersion(v);
  // a direct-sale offer can be bought in the app: the order carries the partner's code (Phase 3 attribution)
  const sp = v.allow_direct && p.store_product_id ? await q1<any>(pool, 'SELECT id, name, price_paise, unit, stock_qty, kind FROM store_products WHERE id = ? AND retailer_id = ? AND is_active = 1 AND deleted_at IS NULL', [p.store_product_id, p.owner_retailer_id]) : null;
  res.json({
    product: sp ? { id: sp.id, name: sp.name, price: fromPaise(Number(sp.price_paise)), unit: sp.unit, stock_qty: sp.kind === 'service' ? 20 : Number(sp.stock_qty) } : null,
    referral_code: pp.referral_code, title: p.title, image_url: await promotionImage(p.store_product_id), store_product_id: p.store_product_id,
    running: p.status === 'active' && new Date(v.valid_until).getTime() > Date.now(),
    // the customer never sees what the partner earns
    terms: { description: t.description, price: t.price, mrp: t.mrp, discount_pct: t.discount_pct, customer_offer: t.customer_offer, warranty: t.warranty, return_policy: t.return_policy, valid_until: t.valid_until, delivery_by: t.delivery_by },
    store: owner ? presentStore(owner) : null, recommended_by: partner?.name ?? null,
  });
}));

customerPromoRouter.post('/promo/:code/interest', asyncHandler(async (req, res) => {
  const me = req.auth!.userId;
  const { need } = z.object({ need: z.string().trim().max(500).optional() }).parse(req.body ?? {});
  const { pp, p } = await byReferral(String(req.params.code));
  const v = (await q1<any>(pool, 'SELECT allow_lead FROM promotion_versions WHERE id = ?', [pp.version_id]))!;
  const u = (await q1<any>(pool, 'SELECT name, phone FROM users WHERE id = ?', [me]))!;
  const l = await makeLead({ promotionId: p.id, partner: pp, kind: v.allow_lead ? 'lead' : 'direct', name: u.name, phone: u.phone, need: need ?? null, source: 'customer_link', consent: CONSENT_CUSTOMER, customerId: me });
  notifyUsers([l.owner], 'New lead', `${u.name} is interested in ${l.title}`, { type: 'business_lead', id: l.id });
  notifyUsers([Number(pp.partner_retailer_id)], 'Your link worked', `${u.name} asked about ${l.title}`, { type: 'business_lead', id: l.id });
  res.status(201).json({ id: l.id });
}));
