-- Phase 3: sales & partner incentives.
-- A partner shop that joined a promotion earns an incentive when (a) a lead it brought is marked sold by the owner, or
-- (b) a customer orders the promoted product in the app with the partner's referral code (direct sale).
-- The promotion owner owes the incentive: it pays the company UPI and reports the UTR; an admin confirms.
-- The partner's incentive becomes available after the hold period AND once the owner has paid (oldest first).
-- The partner then withdraws to UPI (an admin sends it) or uses it in the app to pay its own incentive dues.

CREATE TABLE incentive_settings (
  id TINYINT UNSIGNED PRIMARY KEY,
  hold_days INT NOT NULL DEFAULT 7 COMMENT 'days after the sale before the incentive can be withdrawn (returns window)',
  min_payout_paise BIGINT NOT NULL DEFAULT 10000 COMMENT 'smallest UPI withdrawal',
  updated_by BIGINT UNSIGNED NULL,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB;
INSERT IGNORE INTO incentive_settings (id) VALUES (1);

-- Which partner an app order belongs to, fixed when the order is placed (one per order).
CREATE TABLE order_attributions (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  order_id BIGINT UNSIGNED NOT NULL,
  promotion_id BIGINT UNSIGNED NOT NULL,
  version_id BIGINT UNSIGNED NOT NULL,
  partner_id BIGINT UNSIGNED NOT NULL COMMENT 'promotion_partners.id',
  partner_retailer_id BIGINT UNSIGNED NOT NULL,
  owner_retailer_id BIGINT UNSIGNED NOT NULL,
  lead_id BIGINT UNSIGNED NULL COMMENT 'the open lead this order closed, if any',
  source ENUM('referral_code','lead') NOT NULL,
  product_id BIGINT UNSIGNED NOT NULL,
  qty INT NOT NULL,
  goods_paise BIGINT NOT NULL COMMENT 'value of the promoted product in this order',
  incentive_paise BIGINT NOT NULL COMMENT 'per-unit sale incentive x qty, from the version',
  status ENUM('open','earned','cancelled') NOT NULL DEFAULT 'open',
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_oa_order (order_id),
  KEY ix_oa_partner (partner_retailer_id, id),
  KEY ix_oa_owner (owner_retailer_id, id),
  CONSTRAINT fk_oa_order FOREIGN KEY (order_id) REFERENCES store_orders(id)
) ENGINE=InnoDB;

-- The incentive ledger: one row per won lead or earned order. The unique keys are the "never paid twice" rule
-- (an order that closed a lead carries that lead_id, so marking the lead sold later adds nothing).
CREATE TABLE partner_incentives (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  txn_id VARCHAR(24) NOT NULL,
  source ENUM('lead','order') NOT NULL,
  lead_id BIGINT UNSIGNED NULL,
  order_id BIGINT UNSIGNED NULL,
  promotion_id BIGINT UNSIGNED NOT NULL,
  partner_retailer_id BIGINT UNSIGNED NOT NULL,
  owner_retailer_id BIGINT UNSIGNED NOT NULL,
  original_paise BIGINT NOT NULL,
  amount_paise BIGINT NOT NULL COMMENT 'what stands after refunds; this is what the owner owes',
  status ENUM('pending','available','reversed') NOT NULL DEFAULT 'pending',
  release_at DATETIME NOT NULL,
  payout_id BIGINT UNSIGNED NULL,
  paid_paise BIGINT NOT NULL DEFAULT 0 COMMENT 'already paid out; above amount_paise = to recover from the next payout',
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY uq_pi_txn (txn_id),
  UNIQUE KEY uq_pi_lead (lead_id),
  UNIQUE KEY uq_pi_order (order_id),
  KEY ix_pi_partner (partner_retailer_id, status),
  KEY ix_pi_owner (owner_retailer_id, id),
  KEY ix_pi_payout (payout_id)
) ENGINE=InnoDB;

CREATE TABLE partner_incentive_events (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  incentive_id BIGINT UNSIGNED NOT NULL,
  kind ENUM('accrued','refund','released','paid_out','reversed') NOT NULL,
  delta_paise BIGINT NOT NULL DEFAULT 0,
  note VARCHAR(255) NULL,
  actor_id BIGINT UNSIGNED NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY ix_pie_i (incentive_id)
) ENGINE=InnoDB;

-- The owner pays incentive dues: to the company UPI (UTR, admin confirms) or from its own incentive wallet (instant).
CREATE TABLE incentive_dues_payments (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  owner_retailer_id BIGINT UNSIGNED NOT NULL,
  amount_paise BIGINT NOT NULL,
  method ENUM('upi','wallet') NOT NULL DEFAULT 'upi',
  utr VARCHAR(40) NOT NULL COMMENT 'bank UTR, or WALLET-<payout id>',
  status ENUM('pending','confirmed','rejected') NOT NULL DEFAULT 'pending',
  reject_reason VARCHAR(200) NULL,
  decided_by BIGINT UNSIGNED NULL,
  decided_at DATETIME NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_idp_utr (utr),
  KEY ix_idp_owner (owner_retailer_id, status)
) ENGINE=InnoDB;

-- What a partner takes out: to UPI (an admin sends it) or as app credit against its own dues (done at once).
CREATE TABLE incentive_payouts (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  partner_retailer_id BIGINT UNSIGNED NOT NULL,
  kind ENUM('upi','app_credit') NOT NULL,
  amount_paise BIGINT NOT NULL,
  recovered_paise BIGINT NOT NULL DEFAULT 0,
  upi_id VARCHAR(64) NULL,
  status ENUM('requested','paid','rejected') NOT NULL DEFAULT 'requested',
  reference VARCHAR(60) NULL,
  reject_reason VARCHAR(200) NULL,
  decided_by BIGINT UNSIGNED NULL,
  decided_at DATETIME NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY ix_ip_partner (partner_retailer_id, status)
) ENGINE=InnoDB;
