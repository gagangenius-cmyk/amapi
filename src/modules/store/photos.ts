import crypto from 'crypto';
import express from 'express';
import { exec, pool, q, q1 } from '../../db/pool';
import { EXT, sniffImage, storage } from '../../services/storage';
import { AppError, notFound } from '../../utils/errors';

/*
 * Every picture of a retailer's store: the shop photo, product photos, offer banners and paid ad banners.
 * Used by the retailer's own routes (/store/...) and by the people helping them (/store-helper/:retailerId/...),
 * so both follow exactly the same rules. `by` is whoever put the picture up.
 */

export const MAX_PRODUCT_PHOTOS = 5;
export const rawImage = express.raw({ type: ['image/*', 'application/octet-stream'], limit: '4mb' });
export const mediaPath = (key: string | null | undefined) => (key ? `/api/v1/media/${key}` : null);

/** The checked image type of a raw request body, or a clear error. */
export function imageOf(body: unknown) {
  if (!Buffer.isBuffer(body) || !body.length) throw new AppError(415, 'BAD_IMAGE', 'Send a JPEG, PNG or WebP image as the request body (max 4 MB)');
  const mime = sniffImage(body);
  if (!mime) throw new AppError(415, 'BAD_IMAGE', 'That file is not a valid JPEG, PNG or WebP image');
  return { bytes: body, mime };
}
async function save(img: { bytes: Buffer; mime: keyof typeof EXT }) {
  const key = crypto.randomBytes(20).toString('hex');
  await storage.put(`${key}.${EXT[img.mime]}`, img.bytes, img.mime);
  return key;
}
const drop = (key: string | null, mime: string | null) => (key && mime ? storage.remove(`${key}.${EXT[mime as keyof typeof EXT]}`).catch(() => {}) : Promise.resolve());

// ---- shop photos: up to 4 (front, inside, counter...), shown as a banner at the top of the store.
// The first one is the cover, also kept in retailer_stores.photo_key for places where only one fits.
export const MAX_SHOP_PHOTOS = 4;
export async function shopPhotos(retailerId: number) {
  return (await q<any>(pool, 'SELECT id, file_key FROM store_shop_photos WHERE retailer_id = ? ORDER BY position, id', [retailerId])).map((p) => ({ id: p.id, url: mediaPath(p.file_key)! }));
}
async function syncShopCover(retailerId: number) {
  const first = await q1<any>(pool, 'SELECT file_key, mime, uploaded_by FROM store_shop_photos WHERE retailer_id = ? ORDER BY position, id LIMIT 1', [retailerId]);
  await exec(pool, 'UPDATE retailer_stores SET photo_key = ?, photo_mime = ?, photo_by = ? WHERE retailer_id = ?', [first?.file_key ?? null, first?.mime ?? null, first?.uploaded_by ?? null, retailerId]);
  return { photo_url: mediaPath(first?.file_key), photos: await shopPhotos(retailerId) };
}
export async function addShopPhoto(retailerId: number, body: unknown, by: number) {
  const img = imageOf(body);
  if (!(await q1(pool, 'SELECT 1 FROM retailer_stores WHERE retailer_id = ?', [retailerId]))) throw notFound('Shop');
  const n = Number((await q1<any>(pool, 'SELECT COUNT(*) n FROM store_shop_photos WHERE retailer_id = ?', [retailerId]))!.n);
  if (n >= MAX_SHOP_PHOTOS) throw new AppError(409, 'TOO_MANY_IMAGES', `A shop can have at most ${MAX_SHOP_PHOTOS} photos. Remove one first.`);
  const key = await save(img);
  await exec(pool, 'INSERT INTO store_shop_photos (retailer_id, file_key, mime, bytes, position, uploaded_by) VALUES (?,?,?,?,?,?)', [retailerId, key, img.mime, img.bytes.length, n, by]);
  return syncShopCover(retailerId);
}
async function shopPhotoOf(retailerId: number, photoId: number) {
  const p = await q1<any>(pool, 'SELECT * FROM store_shop_photos WHERE id = ? AND retailer_id = ?', [photoId, retailerId]);
  if (!p) throw notFound('Photo');
  return p;
}
export async function makeShopCover(retailerId: number, photoId: number) {
  await shopPhotoOf(retailerId, photoId);
  await exec(pool, 'UPDATE store_shop_photos SET position = IF(id = ?, 0, position + 1) WHERE retailer_id = ?', [photoId, retailerId]);
  return syncShopCover(retailerId);
}
export async function removeShopPhoto(retailerId: number, photoId: number) {
  const p = await shopPhotoOf(retailerId, photoId);
  await exec(pool, 'DELETE FROM store_shop_photos WHERE id = ?', [photoId]);
  await drop(p.file_key, p.mime);
  return syncShopCover(retailerId);
}

// ---- product photos (the first is the cover, also kept in store_products.image_url)
export async function productImages(productIds: number[]) {
  return productIds.length ? q<any>(pool, 'SELECT id, product_id, file_key FROM store_product_images WHERE product_id IN (?) ORDER BY position, id', [productIds]) : [];
}
async function imagesOf(productId: number) {
  return (await productImages([productId])).map((i) => ({ id: i.id, url: mediaPath(i.file_key)! }));
}
async function syncCover(productId: number) {
  const first = await q1<any>(pool, 'SELECT file_key FROM store_product_images WHERE product_id = ? ORDER BY position, id LIMIT 1', [productId]);
  if (first) await exec(pool, 'UPDATE store_products SET image_url = ? WHERE id = ?', [mediaPath(first.file_key), productId]);
  else await exec(pool, "UPDATE store_products SET image_url = NULL WHERE id = ? AND image_url LIKE '/api/v1/media/%'", [productId]);
}
export async function addProductPhoto(retailerId: number, productId: number, body: unknown, by: number) {
  const img = imageOf(body);
  if (!(await q1(pool, 'SELECT 1 FROM store_products WHERE id = ? AND retailer_id = ? AND deleted_at IS NULL', [productId, retailerId]))) throw notFound('Product');
  const n = Number((await q1<any>(pool, 'SELECT COUNT(*) n FROM store_product_images WHERE product_id = ?', [productId]))!.n);
  if (n >= MAX_PRODUCT_PHOTOS) throw new AppError(409, 'TOO_MANY_IMAGES', `A product can have at most ${MAX_PRODUCT_PHOTOS} photos`);
  const key = await save(img);
  await exec(pool, 'INSERT INTO store_product_images (product_id, retailer_id, file_key, mime, bytes, position, uploaded_by) VALUES (?,?,?,?,?,?,?)', [productId, retailerId, key, img.mime, img.bytes.length, n, by]);
  await syncCover(productId);
  return { images: await imagesOf(productId) };
}
async function photoOf(retailerId: number, productId: number, imageId: number) {
  const img = await q1<any>(pool, 'SELECT * FROM store_product_images WHERE id = ? AND product_id = ? AND retailer_id = ?', [imageId, productId, retailerId]);
  if (!img) throw notFound('Photo');
  return img;
}
export async function makeProductCover(retailerId: number, productId: number, imageId: number) {
  await photoOf(retailerId, productId, imageId);
  await exec(pool, 'UPDATE store_product_images SET position = position + 1 WHERE product_id = ?', [productId]);
  await exec(pool, 'UPDATE store_product_images SET position = 0 WHERE id = ?', [imageId]);
  await syncCover(productId);
  return { images: await imagesOf(productId) };
}
export async function removeProductPhoto(retailerId: number, productId: number, imageId: number) {
  const img = await photoOf(retailerId, productId, imageId);
  await exec(pool, 'DELETE FROM store_product_images WHERE id = ?', [imageId]);
  await drop(img.file_key, img.mime);
  await syncCover(productId);
  return { images: await imagesOf(productId) };
}

// ---- offer banners (the retailer's own offers, shown on their store and to their customers)
export async function setOfferImage(retailerId: number, offerId: number, body: unknown, by: number) {
  const img = imageOf(body);
  const o = await q1<any>(pool, 'SELECT image_key, image_mime FROM store_offers WHERE id = ? AND retailer_id = ?', [offerId, retailerId]);
  if (!o) throw notFound('Offer');
  const key = await save(img);
  await exec(pool, 'UPDATE store_offers SET image_key = ?, image_mime = ?, image_by = ? WHERE id = ?', [key, img.mime, by, offerId]);
  await drop(o.image_key, o.image_mime);
  return { id: offerId, image_url: mediaPath(key) };
}

// ---- paid ad banners: the picture can change only before the banner is sent for approval (or after it was turned down)
export async function setAdImage(retailerId: number, adId: number, body: unknown, by: number) {
  const img = imageOf(body);
  const a = await q1<any>(pool, 'SELECT status, image_key, image_mime FROM ad_banners WHERE id = ? AND retailer_id = ?', [adId, retailerId]);
  if (!a) throw notFound('Banner');
  if (!['draft', 'rejected'].includes(a.status)) throw new AppError(409, 'LOCKED', 'This banner is already submitted. Its picture cannot change now.');
  const key = await save(img);
  await exec(pool, 'UPDATE ad_banners SET image_key = ?, image_mime = ?, image_by = ? WHERE id = ?', [key, img.mime, by, adId]);
  await drop(a.image_key, a.image_mime);
  return { id: adId, image_url: mediaPath(key) };
}
