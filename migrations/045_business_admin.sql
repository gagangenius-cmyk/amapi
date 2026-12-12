-- Phase 4: admin control, disputes, fraud holds and automated business alerts.

-- An admin can freeze a retailer's rewards while something is checked: incentives and coins still accrue, but they do not
-- become available (or get paid out) until the hold is lifted.
CREATE TABLE reward_holds (
  retailer_id BIGINT UNSIGNED PRIMARY KEY,
  reason VARCHAR(200) NOT NULL,
  held_by BIGINT UNSIGNED NOT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB;
ALTER TABLE partner_incentives ADD COLUMN held_reason VARCHAR(200) NULL COMMENT 'set by an admin: does not mature or pay out while set';
ALTER TABLE coin_earnings ADD COLUMN held_reason VARCHAR(200) NULL COMMENT 'set by an admin: does not mature while set';

-- A listing an admin took down (wrong, banned or misleading). The retailer cannot switch it back on while this is set.
ALTER TABLE store_products ADD COLUMN admin_hidden_reason VARCHAR(200) NULL;

-- Claims about a lead, an incentive, an order or coins, raised by a retailer and settled by an admin, on the record.
CREATE TABLE business_disputes (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  raised_by BIGINT UNSIGNED NOT NULL,
  kind ENUM('lead','incentive','order','coin','other') NOT NULL,
  ref_id BIGINT UNSIGNED NULL COMMENT 'lead / incentive / order / coin earning id',
  against_retailer_id BIGINT UNSIGNED NULL,
  message VARCHAR(1000) NOT NULL,
  status ENUM('open','resolved','rejected') NOT NULL DEFAULT 'open',
  resolution VARCHAR(1000) NULL,
  action VARCHAR(40) NULL COMMENT 'what the admin did: none, award_lead, reverse_incentive, reverse_coins, hold, release',
  resolved_by BIGINT UNSIGNED NULL,
  resolved_at DATETIME NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY ix_bd_status (status, id),
  KEY ix_bd_raised (raised_by, id),
  KEY ix_bd_against (against_retailer_id, id)
) ENGINE=InnoDB;

-- Each automated alert goes out once per thing per day, however often the job runs.
CREATE TABLE business_alerts_sent (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  kind VARCHAR(40) NOT NULL,
  user_id BIGINT UNSIGNED NOT NULL,
  ref VARCHAR(40) NOT NULL DEFAULT '',
  day DATE NOT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_bas (kind, user_id, ref, day)
) ENGINE=InnoDB;
