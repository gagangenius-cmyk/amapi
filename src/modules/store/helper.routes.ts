import { Router } from 'express';
import { z } from 'zod';
import { Conn, pool, q, q1 } from '../../db/pool';
import { AuthCtx, authenticate, requireRole, requireTwoFactor } from '../../middleware/auth';
import { audit } from '../../utils/audit';
import { asyncHandler, forbidden, notFound } from '../../utils/errors';
import { idParam } from '../../utils/http';
import { ensureStore } from './store.service';
import { addProductPhoto, makeProductCover, mediaPath, productImages, rawImage, removeProductPhoto, removeShopPhoto, setAdImage, setOfferImage, addShopPhoto, makeShopCover, shopPhotos } from './photos';

/*
 * Pictures for a retailer's store, put up by the person who onboarded the retailer and works with them on the ground,
 * so the admin does not have to: the shop photo, product photos, offer banners and the pictures of paid ad banners.
 *
 * Who may help which retailer (the retailer can always do it themselves under /store):
 *   distributor        - retailers they supply as main distributor, or that they / their employees created
 *   distributor employee - retailers they created or manage (managed_by), under their own distributor
 *   company employee   - retailers they created, and the retailers whose main distributor they onboarded
 *   admin              - any retailer
 * Every change is written to the audit log with who did it.
 */
export const storeHelperRouter = Router();
// admins and company employees need their second factor here too, as on their own routes
storeHelperRouter.use(authenticate, requireRole('distributor', 'employee', 'company_employee', 'admin'), requireTwoFactor);

/** SQL condition (on users `u`) for the retailers this person may help, with its arguments. */
function scope(a: AuthCtx): { where: string; args: unknown[] } {
  const active = (dist: string) => `EXISTS (SELECT 1 FROM retailer_distributor_relations r WHERE r.retailer_id = u.id AND r.status = 'active' AND ${dist})`;
  switch (a.role) {
    case 'admin':
      return { where: '1 = 1', args: [] };
    case 'distributor':
      return {
        where: `(${active('r.distributor_id = ? AND r.is_primary = 1')} OR (${active('r.distributor_id = ?')} AND (u.created_by = ? OR u.created_by IN (SELECT e.id FROM users e WHERE e.role = 'employee' AND e.owner_distributor_id = ?))))`,
        args: [a.userId, a.userId, a.userId, a.userId],
      };
    case 'employee':
      return { where: `(u.managed_by_id = ? OR u.created_by = ?) AND ${active('r.distributor_id = ?')}`, args: [a.userId, a.userId, a.distributorId ?? 0] };
    case 'company_employee':
      return {
        where: `(u.created_by = ? OR ${active("r.is_primary = 1 AND r.distributor_id IN (SELECT d.id FROM users d WHERE d.role = 'distributor' AND d.created_by = ?)")})`,
        args: [a.userId, a.userId],
      };
    default:
      return { where: '1 = 0', args: [] };
  }
}

export async function canHelpRetailer(c: Conn, a: AuthCtx, retailerId: number) {
  const s = scope(a);
  return !!(await q1(c, `SELECT 1 FROM users u WHERE u.id = ? AND u.role = 'retailer' AND ${s.where}`, [retailerId, ...s.args]));
}

/** The retailer named in the path, after checking the caller may help them (their store is created if they never opened it). */
async function helped(req: any) {
  const rid = idParam(req, 'retailerId');
  if (!(await canHelpRetailer(pool, req.auth, rid))) throw forbidden('You can add pictures only for retailers you onboarded or look after');
  const store = await ensureStore(pool, rid);
  if (!store) throw notFound('Shop');
  return { rid, store };
}
const log = (req: any, rid: number, what: string, meta: object = {}) => audit(req.auth.userId, `store.photo.${what}`, 'user', rid, { by_role: req.auth.role, ...meta });

// The retailers I can add pictures for, with how far along their pictures are.
storeHelperRouter.get('/retailers', asyncHandler(async (req, res) => {
  const { q: text } = z.object({ q: z.string().trim().max(100).optional() }).parse(req.query);
  const s = scope(req.auth!);
  const like = text ? ' AND (rp.shop_name LIKE ? OR u.name LIKE ? OR u.phone LIKE ?)' : '';
  const rows = await q<any>(pool, `
    SELECT u.id, u.name, u.phone, rp.shop_name, rp.pincode, st.code store_code, st.photo_key,
      (SELECT COUNT(*) FROM store_products p WHERE p.retailer_id = u.id AND p.deleted_at IS NULL) products,
      (SELECT COUNT(*) FROM store_products p WHERE p.retailer_id = u.id AND p.deleted_at IS NULL AND NOT EXISTS (SELECT 1 FROM store_product_images i WHERE i.product_id = p.id)) without_photo
    FROM users u JOIN retailer_profiles rp ON rp.user_id = u.id LEFT JOIN retailer_stores st ON st.retailer_id = u.id
    WHERE u.role = 'retailer' AND u.is_active = 1 AND ${s.where}${like} ORDER BY rp.shop_name LIMIT 300`,
    [...s.args, ...(text ? [`%${text}%`, `%${text}%`, `%${text}%`] : [])]);
  res.json({ retailers: rows.map((r) => ({ id: r.id, name: r.name, phone: r.phone, shop_name: r.shop_name, pincode: r.pincode, store_code: r.store_code ?? null,
    photo_url: mediaPath(r.photo_key), products: Number(r.products), products_without_photo: Number(r.without_photo) })) });
}));

// Everything with a picture in one retailer's store.
storeHelperRouter.get('/:retailerId', asyncHandler(async (req, res) => {
  const { rid, store } = await helped(req);
  const products = await q<any>(pool, 'SELECT id, name, brand, category, price_paise, is_active FROM store_products WHERE retailer_id = ? AND deleted_at IS NULL ORDER BY (image_url IS NULL) DESC, name LIMIT 500', [rid]);
  const imgs = await productImages(products.map((p) => p.id));
  const offers = await q<any>(pool, 'SELECT id, title, description, is_active, image_key FROM store_offers WHERE retailer_id = ? ORDER BY id DESC', [rid]);
  const ads = await q<any>(pool, 'SELECT id, title, status, image_key FROM ad_banners WHERE retailer_id = ? ORDER BY id DESC LIMIT 50', [rid]);
  res.json({
    store: { retailer_id: rid, name: store.name, code: store.code, address: store.address, pincode: store.pincode, photo_url: mediaPath(store.photo_key), photos: await shopPhotos(rid) },
    products: products.map((p) => ({ id: p.id, name: p.name, brand: p.brand, category: p.category, price: (Number(p.price_paise) / 100).toFixed(2), is_active: !!p.is_active,
      images: imgs.filter((i) => i.product_id === p.id).map((i) => ({ id: i.id, url: mediaPath(i.file_key)! })) })),
    offers: offers.map((o) => ({ id: o.id, title: o.title, description: o.description, is_active: !!o.is_active, image_url: mediaPath(o.image_key) })),
    banners: ads.map((a) => ({ id: a.id, title: a.title, status: a.status, image_url: mediaPath(a.image_key), can_change: ['draft', 'rejected'].includes(a.status) })),
  });
}));

storeHelperRouter.post('/:retailerId/photo', rawImage, asyncHandler(async (req, res) => {
  const { rid } = await helped(req);
  const r = await addShopPhoto(rid, req.body, req.auth!.userId);
  await log(req, rid, 'shop');
  res.status(201).json(r);
}));
storeHelperRouter.post('/:retailerId/photo/:photoId/cover', asyncHandler(async (req, res) => {
  const { rid } = await helped(req);
  res.json(await makeShopCover(rid, idParam(req, 'photoId')));
}));
storeHelperRouter.delete('/:retailerId/photo/:photoId', asyncHandler(async (req, res) => {
  const { rid } = await helped(req);
  const r = await removeShopPhoto(rid, idParam(req, 'photoId'));
  await log(req, rid, 'shop_removed');
  res.json(r);
}));

storeHelperRouter.post('/:retailerId/products/:id/images', rawImage, asyncHandler(async (req, res) => {
  const { rid } = await helped(req); const id = idParam(req);
  const r = await addProductPhoto(rid, id, req.body, req.auth!.userId);
  await log(req, rid, 'product', { product_id: id });
  res.status(201).json(r);
}));
storeHelperRouter.post('/:retailerId/products/:id/images/:imageId/cover', asyncHandler(async (req, res) => {
  const { rid } = await helped(req);
  res.json(await makeProductCover(rid, idParam(req), idParam(req, 'imageId')));
}));
storeHelperRouter.delete('/:retailerId/products/:id/images/:imageId', asyncHandler(async (req, res) => {
  const { rid } = await helped(req); const id = idParam(req);
  const r = await removeProductPhoto(rid, id, idParam(req, 'imageId'));
  await log(req, rid, 'product_removed', { product_id: id });
  res.json(r);
}));

storeHelperRouter.post('/:retailerId/offers/:id/image', rawImage, asyncHandler(async (req, res) => {
  const { rid } = await helped(req); const id = idParam(req);
  const r = await setOfferImage(rid, id, req.body, req.auth!.userId);
  await log(req, rid, 'offer', { offer_id: id });
  res.status(201).json(r);
}));

storeHelperRouter.post('/:retailerId/banners/:id/image', rawImage, asyncHandler(async (req, res) => {
  const { rid } = await helped(req); const id = idParam(req);
  const r = await setAdImage(rid, id, req.body, req.auth!.userId);
  await log(req, rid, 'banner', { banner_id: id });
  res.status(201).json(r);
}));
