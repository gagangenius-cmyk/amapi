-- The shop's own photo (shown at the top of the store page customers see), and a record of who put each picture up.
-- Pictures can be added by the retailer, or by whoever onboarded and looks after them: their distributor, the distributor's
-- employee who manages them, or the company employee who brought in that distributor (see src/modules/store/helper.routes.ts).
ALTER TABLE retailer_stores
  ADD COLUMN photo_key CHAR(40) NULL COMMENT 'the shop photo customers see at the top of the store',
  ADD COLUMN photo_mime VARCHAR(40) NULL,
  ADD COLUMN photo_by BIGINT UNSIGNED NULL COMMENT 'who put the shop photo up',
  ADD KEY ix_store_photo (photo_key);

ALTER TABLE store_product_images ADD COLUMN uploaded_by BIGINT UNSIGNED NULL COMMENT 'who added the photo (the retailer, or someone helping them)';
ALTER TABLE store_offers ADD COLUMN image_by BIGINT UNSIGNED NULL;
ALTER TABLE ad_banners ADD COLUMN image_by BIGINT UNSIGNED NULL;
