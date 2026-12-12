-- Business Network, phase 1: Sub Retailers under a Main Retailer, and the Main Retailer's own coins.
--
-- A Sub Retailer is an ordinary retailer account (own login, shop, products, services and customers) that sits under ONE
-- Main Retailer. It needs no AAYME plan of its own while its Main Retailer has one. Only one level: a Main Retailer cannot be
-- a Sub Retailer, and a Sub Retailer cannot have Sub Retailers. A business partner (later phases) is NOT a parent and lives elsewhere.
--
-- Coins: when a customer who belongs to the Sub Retailer buys the Main Retailer's coin-eligible goods online, the Sub Retailer earns
-- coins at the Main Retailer's rate. Coins can only be spent at that Main Retailer's shop and are never paid out as cash.
-- Coins replace the network commission between the two shops (the Main Retailer is not charged both).

-- Who is under whom right now. The primary key makes a retailer the child of at most one parent.
CREATE TABLE retailer_relationships (
  child_retailer_id BIGINT UNSIGNED PRIMARY KEY,
  parent_retailer_id BIGINT UNSIGNED NOT NULL,
  created_by BIGINT UNSIGNED NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY ix_rr_parent (parent_retailer_id),
  CONSTRAINT fk_rr_child FOREIGN KEY (child_retailer_id) REFERENCES users(id),
  CONSTRAINT fk_rr_parent FOREIGN KEY (parent_retailer_id) REFERENCES users(id)
) ENGINE=InnoDB;

-- Every link made or ended, with who did it (the live table above only holds the current link).
CREATE TABLE retailer_relationship_history (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  child_retailer_id BIGINT UNSIGNED NOT NULL,
  parent_retailer_id BIGINT UNSIGNED NOT NULL,
  action ENUM('linked','removed') NOT NULL,
  actor_id BIGINT UNSIGNED NULL,
  note VARCHAR(255) NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY ix_rrh_child (child_retailer_id, id),
  KEY ix_rrh_parent (parent_retailer_id, id)
) ENGINE=InnoDB;

-- The Main Retailer's coin rules. Coins earned = eligible sale (in rupees) x coins_per_100 / 100, rounded down.
-- One coin is worth coin_value_paise when spent at this shop.
CREATE TABLE coin_rules (
  retailer_id BIGINT UNSIGNED PRIMARY KEY,
  enabled TINYINT(1) NOT NULL DEFAULT 1,
  coins_per_100 INT NOT NULL DEFAULT 10,
  coin_value_paise INT NOT NULL DEFAULT 100,
  hold_days INT NOT NULL DEFAULT 7 COMMENT 'days after delivery and payment before coins can be spent (returns window)',
  expiry_days INT NULL COMMENT 'coins not spent this many days after they become available expire; NULL = never',
  min_redeem_coins INT NOT NULL DEFAULT 1,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  CONSTRAINT fk_cr_r FOREIGN KEY (retailer_id) REFERENCES users(id)
) ENGINE=InnoDB;

-- Products can be services too (no stock), and the Main Retailer chooses which goods earn coins.
ALTER TABLE store_products
  ADD COLUMN kind ENUM('product','service') NOT NULL DEFAULT 'product' AFTER name,
  ADD COLUMN coin_eligible TINYINT(1) NOT NULL DEFAULT 1;

-- Snapshots taken when an order is placed, so a later change of rules never changes an order already placed.
ALTER TABLE store_orders
  ADD COLUMN coin_earner_id BIGINT UNSIGNED NULL COMMENT 'the Sub Retailer who earns coins on this order',
  ADD COLUMN coins_per_100 INT NULL;
ALTER TABLE store_order_items ADD COLUMN coin_eligible TINYINT(1) NULL;

-- One coin lot per order (the unique key is the "no double coins" rule). original_coins keeps what was first earned;
-- coins is what stands after refunds. expired_coins is the part of the lot that expired unspent.
CREATE TABLE coin_earnings (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  txn_id CHAR(20) NOT NULL,
  order_id BIGINT UNSIGNED NOT NULL,
  parent_retailer_id BIGINT UNSIGNED NOT NULL COMMENT 'where the coins can be spent',
  holder_retailer_id BIGINT UNSIGNED NOT NULL,
  customer_id BIGINT UNSIGNED NULL,
  base_paise BIGINT NOT NULL,
  original_coins INT NOT NULL,
  coins INT NOT NULL,
  expired_coins INT NOT NULL DEFAULT 0,
  status ENUM('pending','available','expired','reversed') NOT NULL DEFAULT 'pending',
  release_at DATETIME NOT NULL,
  expires_at DATETIME NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_ce_order (order_id),
  UNIQUE KEY uq_ce_txn (txn_id),
  KEY ix_ce_holder (holder_retailer_id, parent_retailer_id, status),
  KEY ix_ce_parent (parent_retailer_id, id),
  CONSTRAINT fk_ce_order FOREIGN KEY (order_id) REFERENCES store_orders(id)
) ENGINE=InnoDB;

-- Spending coins: the Sub Retailer reserves coins and gets a short code; the Main Retailer enters the code at the counter.
-- A reservation not used before expires_at goes back (status expired).
CREATE TABLE coin_redemptions (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  txn_id CHAR(20) NOT NULL,
  parent_retailer_id BIGINT UNSIGNED NOT NULL,
  holder_retailer_id BIGINT UNSIGNED NOT NULL,
  code CHAR(6) NOT NULL,
  coins INT NOT NULL,
  value_paise BIGINT NOT NULL,
  status ENUM('reserved','redeemed','cancelled','expired') NOT NULL DEFAULT 'reserved',
  expires_at DATETIME NOT NULL,
  redeemed_at DATETIME NULL,
  redeemed_by BIGINT UNSIGNED NULL,
  note VARCHAR(255) NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_cr_txn (txn_id),
  KEY ix_cr_code (parent_retailer_id, code, status),
  KEY ix_cr_holder (holder_retailer_id, parent_retailer_id, status)
) ENGINE=InnoDB;

-- Append-only trail of every coin change (earned, refund, released, expired, reserved, redeemed, cancelled).
CREATE TABLE coin_events (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  parent_retailer_id BIGINT UNSIGNED NOT NULL,
  holder_retailer_id BIGINT UNSIGNED NOT NULL,
  earning_id BIGINT UNSIGNED NULL,
  redemption_id BIGINT UNSIGNED NULL,
  kind ENUM('earned','refund','released','expired','reserved','redeemed','cancelled') NOT NULL,
  coins INT NOT NULL,
  note VARCHAR(255) NULL,
  actor_id BIGINT UNSIGNED NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY ix_cev_holder (holder_retailer_id, id),
  KEY ix_cev_parent (parent_retailer_id, id)
) ENGINE=InnoDB;
