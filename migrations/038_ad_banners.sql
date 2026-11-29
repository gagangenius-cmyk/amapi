-- Advertisement banners shown to customers across the app: the company's own (free) and paid ones booked by retailers.
-- These are separate from a retailer's own store offers. Paid booking is on only while the admin has at least one active plan.
CREATE TABLE ad_plans (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  name VARCHAR(80) NOT NULL,
  days INT NOT NULL,
  price_paise BIGINT NOT NULL,
  is_active TINYINT(1) NOT NULL DEFAULT 1,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB;

CREATE TABLE ad_banners (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  retailer_id BIGINT UNSIGNED NULL COMMENT 'whose banner: NULL for the company''s own',
  title VARCHAR(120) NOT NULL,
  category ENUM('festival','product','brand','offer','other') NOT NULL DEFAULT 'offer',
  position ENUM('home','category','store') NOT NULL DEFAULT 'home',
  pincodes VARCHAR(500) NULL COMMENT 'comma list of pincodes or pincode beginnings; NULL = all India',
  image_key CHAR(40) NULL,
  image_mime VARCHAR(40) NULL,
  status ENUM('draft','pending','approved','rejected','paused') NOT NULL DEFAULT 'draft',
  starts_on DATE NULL,
  ends_on DATE NULL,
  plan_name VARCHAR(80) NULL,
  days INT NULL,
  price_paise BIGINT NOT NULL DEFAULT 0,
  payment_ref VARCHAR(80) NULL,
  reject_reason VARCHAR(200) NULL,
  views BIGINT UNSIGNED NOT NULL DEFAULT 0,
  clicks BIGINT UNSIGNED NOT NULL DEFAULT 0,
  decided_at DATETIME NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY ix_ad_live (status, position, starts_on, ends_on),
  KEY ix_ad_ret (retailer_id),
  KEY ix_ad_image (image_key),
  CONSTRAINT fk_ad_r FOREIGN KEY (retailer_id) REFERENCES users(id)
) ENGINE=InnoDB;
