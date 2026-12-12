-- Business Network, phase 2: a retailer promotes a product to other retailers (business partners), who bring leads or
-- send their customers to it. A partner is NOT a parent: any retailer can partner any other (retailer_relationships is untouched).
--
-- Terms are versioned: a partner accepts one version, and a later change of price or incentive makes a new version that applies
-- only once the partner accepts it. A lead keeps the version it was made under, so its incentive can never be cut quietly.

-- District and state of a pincode, looked up once (India Post directory) and kept.
CREATE TABLE pincode_directory (
  pincode CHAR(6) PRIMARY KEY,
  district VARCHAR(80) NOT NULL,
  state VARCHAR(80) NOT NULL,
  fetched_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY ix_pd_district (state, district)
) ENGINE=InnoDB;

CREATE TABLE promotions (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  owner_retailer_id BIGINT UNSIGNED NOT NULL,
  store_product_id BIGINT UNSIGNED NULL COMMENT 'the product in the owner''s store being promoted',
  title VARCHAR(190) NOT NULL,
  status ENUM('active','paused','ended') NOT NULL DEFAULT 'active',
  current_version_id BIGINT UNSIGNED NULL,
  -- where it is shown
  target_method ENUM('same','selected','nearby','district','state') NOT NULL DEFAULT 'same',
  main_pincode CHAR(6) NOT NULL,
  district VARCHAR(80) NULL,
  state VARCHAR(80) NULL,
  lat DECIMAL(9,6) NULL,
  lng DECIMAL(9,6) NULL,
  radius_km INT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  KEY ix_promo_owner (owner_retailer_id, id),
  KEY ix_promo_status (status, target_method),
  CONSTRAINT fk_promo_owner FOREIGN KEY (owner_retailer_id) REFERENCES users(id)
) ENGINE=InnoDB;

-- The commercial agreement. Never changed once written: a change is a new row.
CREATE TABLE promotion_versions (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  promotion_id BIGINT UNSIGNED NOT NULL,
  version INT NOT NULL,
  description TEXT NULL,
  mrp_paise BIGINT NULL,
  price_paise BIGINT NOT NULL,
  allow_lead TINYINT(1) NOT NULL DEFAULT 1,
  allow_direct TINYINT(1) NOT NULL DEFAULT 1,
  lead_incentive_paise BIGINT NOT NULL DEFAULT 0,
  sale_incentive_paise BIGINT NOT NULL DEFAULT 0,
  customer_offer VARCHAR(255) NULL COMMENT 'what the customer gets, e.g. free cover',
  stock_units INT NULL,
  delivery_by ENUM('owner','partner') NOT NULL DEFAULT 'owner',
  warranty VARCHAR(255) NULL,
  return_policy VARCHAR(255) NULL,
  lead_valid_days INT NOT NULL DEFAULT 15,
  valid_until DATETIME NOT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_pv (promotion_id, version),
  CONSTRAINT fk_pv_promo FOREIGN KEY (promotion_id) REFERENCES promotions(id)
) ENGINE=InnoDB;

-- Pincodes picked by hand ('selected'); 'same' uses main_pincode.
CREATE TABLE promotion_pincodes (
  promotion_id BIGINT UNSIGNED NOT NULL,
  pincode CHAR(6) NOT NULL,
  PRIMARY KEY (promotion_id, pincode),
  KEY ix_pp_pin (pincode),
  CONSTRAINT fk_pp_promo FOREIGN KEY (promotion_id) REFERENCES promotions(id)
) ENGINE=InnoDB;

-- Shop categories it is meant for (matched against the categories of products a shop sells). None = every shop.
CREATE TABLE promotion_categories (
  promotion_id BIGINT UNSIGNED NOT NULL,
  category VARCHAR(80) NOT NULL,
  PRIMARY KEY (promotion_id, category),
  CONSTRAINT fk_pc_promo FOREIGN KEY (promotion_id) REFERENCES promotions(id)
) ENGINE=InnoDB;

-- A retailer who accepted a promotion: the version they agreed to and their own referral code.
CREATE TABLE promotion_partners (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  promotion_id BIGINT UNSIGNED NOT NULL,
  partner_retailer_id BIGINT UNSIGNED NOT NULL,
  version_id BIGINT UNSIGNED NOT NULL,
  referral_code VARCHAR(12) NOT NULL,
  status ENUM('active','left') NOT NULL DEFAULT 'active',
  accepted_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_ppart (promotion_id, partner_retailer_id),
  UNIQUE KEY uq_ppart_code (referral_code),
  KEY ix_ppart_partner (partner_retailer_id, status),
  CONSTRAINT fk_ppart_promo FOREIGN KEY (promotion_id) REFERENCES promotions(id),
  CONSTRAINT fk_ppart_ver FOREIGN KEY (version_id) REFERENCES promotion_versions(id)
) ENGINE=InnoDB;

-- A customer who may buy, brought by a partner (or who tapped "I'm interested" on a partner's link).
-- One live lead per customer phone per promotion: a second partner cannot claim a customer someone already brought.
CREATE TABLE promotion_leads (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  promotion_id BIGINT UNSIGNED NOT NULL,
  version_id BIGINT UNSIGNED NOT NULL,
  partner_id BIGINT UNSIGNED NOT NULL COMMENT 'promotion_partners.id',
  partner_retailer_id BIGINT UNSIGNED NOT NULL,
  owner_retailer_id BIGINT UNSIGNED NOT NULL,
  customer_id BIGINT UNSIGNED NULL,
  customer_name VARCHAR(120) NOT NULL,
  customer_phone VARCHAR(15) NOT NULL,
  need VARCHAR(500) NULL,
  kind ENUM('lead','direct') NOT NULL DEFAULT 'lead' COMMENT 'lead: owner makes the sale; direct: the partner took the order, the owner delivers',
  source ENUM('partner','customer_link') NOT NULL DEFAULT 'partner',
  consent_text VARCHAR(255) NOT NULL,
  consent_at DATETIME NOT NULL,
  status ENUM('new','contacted','won','lost','expired') NOT NULL DEFAULT 'new',
  incentive_paise BIGINT NOT NULL DEFAULT 0 COMMENT 'due to the partner once won (from the version)',
  sale_amount_paise BIGINT NULL,
  outcome_note VARCHAR(255) NULL,
  expires_at DATETIME NOT NULL,
  closed_at DATETIME NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  KEY ix_pl_dupe (promotion_id, customer_phone, status),
  KEY ix_pl_owner (owner_retailer_id, status, id),
  KEY ix_pl_partner (partner_retailer_id, id),
  CONSTRAINT fk_pl_promo FOREIGN KEY (promotion_id) REFERENCES promotions(id),
  CONSTRAINT fk_pl_ver FOREIGN KEY (version_id) REFERENCES promotion_versions(id)
) ENGINE=InnoDB;

-- Append-only history of every lead change, for disputes.
CREATE TABLE promotion_lead_events (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  lead_id BIGINT UNSIGNED NOT NULL,
  status VARCHAR(20) NOT NULL,
  note VARCHAR(255) NULL,
  actor_id BIGINT UNSIGNED NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY ix_ple_lead (lead_id, id)
) ENGINE=InnoDB;
