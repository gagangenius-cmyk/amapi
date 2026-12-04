-- A shop can show several photos (front, inside, counter...) as a banner at the top of its store page.
-- retailer_stores.photo_key stays as the first (cover) photo, used where only one fits (store lists, share previews).
CREATE TABLE store_shop_photos (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  retailer_id BIGINT UNSIGNED NOT NULL,
  file_key CHAR(40) NOT NULL,
  mime VARCHAR(40) NOT NULL,
  bytes INT NOT NULL DEFAULT 0,
  position INT NOT NULL DEFAULT 0,
  uploaded_by BIGINT UNSIGNED NULL COMMENT 'the retailer, or whoever onboarded / looks after them',
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_shop_photo_key (file_key),
  KEY ix_shop_photos (retailer_id, position, id),
  CONSTRAINT fk_ssp_r FOREIGN KEY (retailer_id) REFERENCES users(id)
) ENGINE=InnoDB;

-- the single shop photo from 040 becomes the first one
INSERT INTO store_shop_photos (retailer_id, file_key, mime, position, uploaded_by)
  SELECT retailer_id, photo_key, photo_mime, 0, photo_by FROM retailer_stores WHERE photo_key IS NOT NULL AND photo_mime IS NOT NULL;
