import { Conn, exec, pool, q, q1 } from '../../db/pool';
import { fromPaise } from '../../utils/money';
import { Area, matchesTarget, Target, Terms } from './promo.calc';
import { areaOfPincode, fillShopPincodes } from './pincodes';

/*
 * Business Promotions: where a shop sits (its area), who a promotion reaches, and how promotions and leads look in the API.
 */

const num = (v: unknown) => (v == null ? null : Number(v));

/** A shop's pincode, district, state, location and the categories of products it sells. */
export async function areaOf(c: Conn, retailerId: number): Promise<Area> {
  const r = await q1<any>(c, 'SELECT rp.pincode, rs.pincode store_pincode, rs.lat, rs.lng FROM retailer_profiles rp LEFT JOIN retailer_stores rs ON rs.retailer_id = rp.user_id WHERE rp.user_id = ?', [retailerId]);
  const pincode = r?.store_pincode || r?.pincode || null;
  const pin = await areaOfPincode(pincode, c);
  const cats = await q<any>(c, 'SELECT DISTINCT category FROM store_products WHERE retailer_id = ? AND deleted_at IS NULL AND category IS NOT NULL', [retailerId]);
  return { pincode, district: pin?.district ?? null, state: pin?.state ?? null, lat: num(r?.lat), lng: num(r?.lng), categories: cats.map((x) => String(x.category)) };
}

export async function loadTarget(c: Conn, p: any): Promise<Target> {
  const pins = p.target_method === 'selected' ? (await q<any>(c, 'SELECT pincode FROM promotion_pincodes WHERE promotion_id = ?', [p.id])).map((x) => String(x.pincode)) : [];
  const cats = (await q<any>(c, 'SELECT category FROM promotion_categories WHERE promotion_id = ?', [p.id])).map((x) => String(x.category));
  return { method: p.target_method, main_pincode: p.main_pincode, pincodes: pins, district: p.district, state: p.state, lat: num(p.lat), lng: num(p.lng), radius_km: num(p.radius_km), categories: cats };
}

/**
 * The shops a promotion reaches (never its owner): candidates by area in SQL, then the exact rule (matchesTarget) on each.
 * `limit` caps how many come back, for notifications and estimates.
 */
export async function reach(t: Target, ownerId: number, limit = 5000): Promise<number[]> {
  let rows: any[] = [];
  const base = `SELECT rp.user_id id, COALESCE(rs.pincode, rp.pincode) pincode, rs.lat, rs.lng, pd.district, pd.state FROM retailer_profiles rp
    JOIN users u ON u.id = rp.user_id AND u.role = 'retailer' AND u.is_active = 1
    LEFT JOIN retailer_stores rs ON rs.retailer_id = rp.user_id
    LEFT JOIN pincode_directory pd ON pd.pincode = COALESCE(rs.pincode, rp.pincode)
    WHERE rp.user_id <> ?`;
  if (t.method === 'same') rows = await q<any>(pool, `${base} AND COALESCE(rs.pincode, rp.pincode) = ? LIMIT ?`, [ownerId, t.main_pincode, limit]);
  else if (t.method === 'selected') rows = t.pincodes.length ? await q<any>(pool, `${base} AND COALESCE(rs.pincode, rp.pincode) IN (?) LIMIT ?`, [ownerId, t.pincodes, limit]) : [];
  else if (t.method === 'district' || t.method === 'state') {
    await fillShopPincodes(t.main_pincode);
    rows = await q<any>(pool, `${base} AND pd.state = ?${t.method === 'district' ? ' AND pd.district = ?' : ''} LIMIT ?`, t.method === 'district' ? [ownerId, t.state, t.district, limit] : [ownerId, t.state, limit]);
  } else if (t.method === 'nearby' && t.lat != null && t.lng != null && t.radius_km) {
    const dLat = t.radius_km / 111; const dLng = t.radius_km / (111 * Math.max(0.2, Math.cos((t.lat * Math.PI) / 180)));
    rows = await q<any>(pool, `${base} AND ((rs.lat BETWEEN ? AND ? AND rs.lng BETWEEN ? AND ?) OR COALESCE(rs.pincode, rp.pincode) = ?) LIMIT ?`,
      [ownerId, t.lat - dLat, t.lat + dLat, t.lng - dLng, t.lng + dLng, t.main_pincode, limit]);
  }
  if (!rows.length) return [];
  const cats = new Map<number, string[]>();
  if (t.categories.length) {
    for (const r of await q<any>(pool, 'SELECT DISTINCT retailer_id, category FROM store_products WHERE retailer_id IN (?) AND deleted_at IS NULL AND category IS NOT NULL', [rows.map((r) => r.id)])) {
      cats.set(Number(r.retailer_id), [...(cats.get(Number(r.retailer_id)) ?? []), String(r.category)]);
    }
  }
  return rows.filter((r) => matchesTarget(t, { pincode: r.pincode, district: r.district, state: r.state, lat: num(r.lat), lng: num(r.lng), categories: cats.get(Number(r.id)) ?? [] })).map((r) => Number(r.id));
}

/** Leads past their validity close themselves (cheap; run before leads are read or added). */
export async function expireLeads(c: Conn, where: { promotionId?: number; ownerId?: number; partnerId?: number }) {
  const [col, val] = where.promotionId ? ['promotion_id', where.promotionId] : where.ownerId ? ['owner_retailer_id', where.ownerId] : ['partner_retailer_id', where.partnerId];
  const rows = await q<any>(c, `SELECT id FROM promotion_leads WHERE ${col} = ? AND status IN ('new','contacted') AND expires_at <= UTC_TIMESTAMP()`, [val]);
  for (const r of rows) {
    const u = await exec(c, "UPDATE promotion_leads SET status = 'expired', closed_at = UTC_TIMESTAMP() WHERE id = ? AND status IN ('new','contacted')", [r.id]);
    if (u.affectedRows) await exec(c, "INSERT INTO promotion_lead_events (lead_id, status, note) VALUES (?, 'expired', 'validity ended')", [r.id]);
  }
}

export const versionTerms = (v: any): Terms => ({
  description: v.description ?? null, mrp_paise: v.mrp_paise == null ? null : Number(v.mrp_paise), price_paise: Number(v.price_paise), allow_lead: !!v.allow_lead, allow_direct: !!v.allow_direct,
  lead_incentive_paise: Number(v.lead_incentive_paise), sale_incentive_paise: Number(v.sale_incentive_paise), customer_offer: v.customer_offer ?? null, stock_units: v.stock_units == null ? null : Number(v.stock_units),
  delivery_by: v.delivery_by, warranty: v.warranty ?? null, return_policy: v.return_policy ?? null, lead_valid_days: Number(v.lead_valid_days), valid_until: new Date(v.valid_until),
});

const money = (p: unknown) => (p == null ? null : fromPaise(Number(p)));

export const presentVersion = (v: any) => ({
  id: v.id, version: v.version, description: v.description, mrp: money(v.mrp_paise), price: money(v.price_paise), allow_lead: !!v.allow_lead, allow_direct: !!v.allow_direct,
  lead_incentive: money(v.lead_incentive_paise), sale_incentive: money(v.sale_incentive_paise), customer_offer: v.customer_offer, stock_units: v.stock_units == null ? null : Number(v.stock_units),
  delivery_by: v.delivery_by, warranty: v.warranty, return_policy: v.return_policy, lead_valid_days: Number(v.lead_valid_days), valid_until: v.valid_until,
  discount_pct: v.mrp_paise && Number(v.mrp_paise) > Number(v.price_paise) ? Math.round(((Number(v.mrp_paise) - Number(v.price_paise)) / Number(v.mrp_paise)) * 100) : 0,
});

export async function promotionImage(storeProductId: number | null): Promise<string | null> {
  if (!storeProductId) return null;
  const p = await q1<any>(pool, 'SELECT image_url FROM store_products WHERE id = ?', [storeProductId]);
  return p?.image_url ?? null;
}

export const presentLead = (l: any, opts: { showPhone: boolean }) => ({
  id: l.id, promotion_id: l.promotion_id, title: l.title ?? undefined, kind: l.kind, source: l.source, status: l.status,
  customer_name: l.customer_name, customer_phone: opts.showPhone ? l.customer_phone : maskPhone(l.customer_phone), need: l.need,
  incentive: money(l.incentive_paise), sale_amount: money(l.sale_amount_paise), outcome_note: l.outcome_note,
  partner_shop: l.partner_shop ?? undefined, owner_shop: l.owner_shop ?? undefined, expires_at: l.expires_at, closed_at: l.closed_at, created_at: l.created_at,
});

/** 98•••••210: enough to recognise, not enough to call. */
export const maskPhone = (p: string) => (p && p.length >= 6 ? `${p.slice(0, 2)}${'•'.repeat(Math.max(0, p.length - 5))}${p.slice(-3)}` : p);
