import { Router } from 'express';
import { z } from 'zod';
import { pool, q, q1 } from '../../db/pool';
import { env } from '../../config/env';
import { asyncHandler } from '../../utils/errors';
import { storefrontProducts } from '../catalog/catalog.routes';
import { codeFromQr, PLAY_STORE_URL, presentStore, storeLive, storeQrText } from '../store/store.service';
import { loadSettings, pct } from '../network/network.service';
import { fromPaise } from '../../utils/money';

/**
 * The public shop window: list prices of products that distributors have published (active, approved, not kept for chosen
 * retailers). No login. A retailer's own contract prices and the exact stock are NOT part of it; ordering still needs a sign-in.
 * PUBLIC_CATALOG=off switches it off.
 */
export const publicRouter = Router();

publicRouter.get('/products', asyncHandler(async (req, res) => {
  if (process.env.PUBLIC_CATALOG === 'off') { res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Not found' } }); return; }
  const qs = z.object({
    q: z.string().trim().max(100).optional(), category: z.string().trim().max(80).optional(),
    limit: z.coerce.number().int().min(1).max(120).default(60), offset: z.coerce.number().int().min(0).default(0),
  }).parse(req.query);

  // distributors that are switched on and whose subscription is live (the free testing period never expires them)
  const sellers = await q<any>(pool, `SELECT dp.user_id id, dp.business_name, dp.city FROM distributor_profiles dp JOIN users u ON u.id = dp.user_id
    WHERE u.is_active = 1 AND (? = 1 OR dp.subscription_ends_at > UTC_TIMESTAMP()) ORDER BY dp.user_id`, [env.freeOnboarding ? 1 : 0]);

  const all: any[] = []; const categories = new Set<string>();
  for (const s of sellers) {
    const r = await storefrontProducts(s.id, { q: qs.q, category: qs.category, limit: 200 });
    r.categories.forEach((c: string) => categories.add(c));
    for (const p of r.products as any[]) {
      all.push({ ...p, stock_qty: Math.min(Number(p.stock_qty ?? 0), 11), available_qty: Math.min(Number(p.available_qty ?? p.stock_qty ?? 0), 11), distributor_name: s.business_name, distributor_city: s.city });
    }
  }
  all.sort((a, b) => Number(b.stock_qty > 0) - Number(a.stock_qty > 0));
  res.json({ products: all.slice(qs.offset, qs.offset + qs.limit), total: all.length, categories: [...categories].sort() });
}));

// The network commission rates, for the public website (no login). Only the published rules: no amounts, stores or people.
publicRouter.get('/network-rates', asyncHandler(async (_req, res) => {
  const s = await loadSettings(pool);
  const cats = await q<any>(pool, 'SELECT category, total_bps, owner_bps FROM network_commission_rates ORDER BY category');
  res.set('Cache-Control', 'public, max-age=300');
  res.json({
    enabled: s.enabled, total_pct: pct(s.total_bps), owner_pct: pct(s.owner_bps), company_pct: pct(s.total_bps - s.owner_bps),
    min_order: fromPaise(s.min_order_paise), hold_days: s.hold_days, min_payout: fromPaise(s.min_payout_paise),
    categories: cats.map((c) => ({ category: c.category, total_pct: pct(c.total_bps), owner_pct: pct(c.owner_bps) })),
  });
}));

// What a store's QR code points a first-time visitor to: the store's name and where to get the app (the code rides along in the Play Store link).
publicRouter.get('/store/:code', asyncHandler(async (req, res) => {
  const code = codeFromQr(String(req.params.code));
  const s = code ? await q1<any>(pool, 'SELECT * FROM retailer_stores WHERE code = ?', [code]) : null;
  if (!s || !(await storeLive(pool, s))) { res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Store not found' } }); return; }
  const st = presentStore(s);
  res.json({ store: { code: s.code, name: st.name, photo_url: st.photo_url, address: st.address, pincode: st.pincode, open_now: st.open_now, opens_at: st.opens_at, closes_at: st.closes_at, delivery_enabled: st.delivery_enabled }, get_the_app: storeQrText(s.code), play_store_url: PLAY_STORE_URL });
}));
