-- Customer network commission ("Network Income").
-- A retailer who brings a customer onto AAYME becomes that customer's owner. When the customer later buys from a DIFFERENT
-- retailer's store, the selling retailer pays a commission on the order: part goes to the owner, the rest to the company.
-- Same retailer = no commission. Money is in paise; rates are in basis points (100 bps = 1%).
--
-- Customers pay the selling store directly (cash or the store's own UPI), so the company never holds the order money.
-- The commission is therefore a due the seller pays to the company; the owner's share becomes withdrawable only once
-- (a) the hold period for returns has passed and (b) the seller has paid that commission.

-- One row: the switch and the default rates. Admin-editable.
CREATE TABLE network_commission_settings (
  id TINYINT UNSIGNED PRIMARY KEY,
  enabled TINYINT(1) NOT NULL DEFAULT 1,
  total_bps INT NOT NULL DEFAULT 400 COMMENT 'commission on the eligible order value, e.g. 400 = 4%',
  owner_bps INT NOT NULL DEFAULT 150 COMMENT 'of which the customer owner gets, e.g. 150 = 1.5%; the company gets the rest',
  min_order_paise BIGINT NOT NULL DEFAULT 0 COMMENT 'orders with a smaller eligible value carry no commission',
  hold_days INT NOT NULL DEFAULT 7 COMMENT 'days after delivery before the owner share can be withdrawn (returns window)',
  min_payout_paise BIGINT NOT NULL DEFAULT 10000 COMMENT 'smallest withdrawal',
  updated_by BIGINT UNSIGNED NULL,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB;
INSERT IGNORE INTO network_commission_settings (id) VALUES (1);

-- Category overrides (matched on the store product's category, case-insensitive). A category not listed uses the default.
CREATE TABLE network_commission_rates (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  category VARCHAR(80) NOT NULL,
  total_bps INT NOT NULL,
  owner_bps INT NOT NULL,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY uq_ncr_cat (category)
) ENGINE=InnoDB;

-- Who owns each customer. The primary key makes ownership single: the first valid claim wins and later ones are ignored.
CREATE TABLE customer_owners (
  customer_id BIGINT UNSIGNED PRIMARY KEY,
  owner_retailer_id BIGINT UNSIGNED NOT NULL,
  source ENUM('qr_signup','retailer_added','qr_scan','admin') NOT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  KEY ix_co_owner (owner_retailer_id),
  CONSTRAINT fk_co_c FOREIGN KEY (customer_id) REFERENCES users(id),
  CONSTRAINT fk_co_r FOREIGN KEY (owner_retailer_id) REFERENCES users(id)
) ENGINE=InnoDB;

-- Every ownership change made by an admin, with the reason.
CREATE TABLE customer_owner_history (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  customer_id BIGINT UNSIGNED NOT NULL,
  from_retailer_id BIGINT UNSIGNED NULL,
  to_retailer_id BIGINT UNSIGNED NOT NULL,
  reason VARCHAR(255) NOT NULL,
  changed_by BIGINT UNSIGNED NOT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY ix_coh_c (customer_id)
) ENGINE=InnoDB;

-- Snapshots taken when the order is placed, so a later change of owner or rates never changes an order already placed.
ALTER TABLE store_orders
  ADD COLUMN owner_retailer_id BIGINT UNSIGNED NULL COMMENT 'customer owner at the time of the order, when it is another retailer',
  ADD COLUMN refunded_paise BIGINT NOT NULL DEFAULT 0 COMMENT 'money given back on goods after delivery';
ALTER TABLE store_order_items
  ADD COLUMN category VARCHAR(80) NULL,
  ADD COLUMN gst_rate_bps INT NULL,
  ADD COLUMN commission_bps INT NULL COMMENT 'NULL = not a network order',
  ADD COLUMN owner_bps INT NULL;

-- One commission per order (the unique key is the "no double commission" rule).
-- original_* keep what was first accrued; the plain columns are what stands after refunds.
CREATE TABLE network_commissions (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  order_id BIGINT UNSIGNED NOT NULL,
  seller_retailer_id BIGINT UNSIGNED NOT NULL,
  owner_retailer_id BIGINT UNSIGNED NOT NULL,
  customer_id BIGINT UNSIGNED NOT NULL,
  base_paise BIGINT NOT NULL COMMENT 'eligible value: goods only, without GST, delivery fee or discount',
  original_total_paise BIGINT NOT NULL,
  original_owner_paise BIGINT NOT NULL,
  total_paise BIGINT NOT NULL COMMENT 'what the seller owes',
  owner_paise BIGINT NOT NULL,
  company_paise BIGINT NOT NULL,
  owner_status ENUM('pending','available','withdrawn','reversed','forfeited') NOT NULL DEFAULT 'pending',
  forfeit_reason VARCHAR(120) NULL,
  release_at DATETIME NOT NULL COMMENT 'earliest moment the owner share can become available',
  payout_id BIGINT UNSIGNED NULL,
  paid_owner_paise BIGINT NOT NULL DEFAULT 0 COMMENT 'owner share already paid out; above owner_paise = to recover from the next payout',
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY uq_nc_order (order_id),
  KEY ix_nc_owner (owner_retailer_id, owner_status),
  KEY ix_nc_seller (seller_retailer_id, id),
  KEY ix_nc_payout (payout_id),
  CONSTRAINT fk_nc_o FOREIGN KEY (order_id) REFERENCES store_orders(id)
) ENGINE=InnoDB;

-- Append-only trail of every change to a commission.
CREATE TABLE network_commission_events (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  commission_id BIGINT UNSIGNED NOT NULL,
  kind ENUM('accrued','refund','released','paid_out','recovered') NOT NULL,
  total_delta_paise BIGINT NOT NULL DEFAULT 0,
  owner_delta_paise BIGINT NOT NULL DEFAULT 0,
  note VARCHAR(255) NULL,
  actor_id BIGINT UNSIGNED NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY ix_nce_c (commission_id)
) ENGINE=InnoDB;

-- The seller pays its commission dues to the company's UPI and reports the UTR; an admin confirms after seeing the money.
CREATE TABLE network_dues_payments (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  seller_retailer_id BIGINT UNSIGNED NOT NULL,
  amount_paise BIGINT NOT NULL,
  utr VARCHAR(40) NOT NULL,
  status ENUM('pending','confirmed','rejected') NOT NULL DEFAULT 'pending',
  reject_reason VARCHAR(200) NULL,
  decided_by BIGINT UNSIGNED NULL,
  decided_at DATETIME NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_ndp_utr (utr),
  KEY ix_ndp_seller (seller_retailer_id, status)
) ENGINE=InnoDB;

-- The owner asks to withdraw what is available; an admin pays it to the owner's UPI and records the reference.
CREATE TABLE network_payouts (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  owner_retailer_id BIGINT UNSIGNED NOT NULL,
  amount_paise BIGINT NOT NULL COMMENT 'what is sent to the owner',
  recovered_paise BIGINT NOT NULL DEFAULT 0 COMMENT 'earlier over-payment (refund after payout) taken back from this payout',
  upi_id VARCHAR(64) NOT NULL,
  status ENUM('requested','paid','rejected') NOT NULL DEFAULT 'requested',
  reference VARCHAR(60) NULL,
  reject_reason VARCHAR(200) NULL,
  decided_by BIGINT UNSIGNED NULL,
  decided_at DATETIME NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY ix_np_owner (owner_retailer_id, status)
) ENGINE=InnoDB;

-- Customers who already exist keep the store they joined by QR as their owner (the earliest such store).
INSERT IGNORE INTO customer_owners (customer_id, owner_retailer_id, source)
  SELECT sc.customer_id, MIN(sc.retailer_id), 'qr_signup' FROM store_customers sc
  JOIN customer_profiles cp ON cp.user_id = sc.customer_id AND cp.joined_via IS NOT NULL
  JOIN retailer_stores rs ON rs.retailer_id = sc.retailer_id AND cp.joined_via = CONCAT('qr:', rs.code)
  WHERE sc.customer_id IS NOT NULL GROUP BY sc.customer_id;
