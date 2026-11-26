CREATE TABLE `admin_logs` (
	`id` varchar(36) NOT NULL,
	`admin_id` varchar(36) NOT NULL,
	`action` varchar(64) NOT NULL,
	`target` varchar(128),
	`payload_json` json,
	`created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
	CONSTRAINT `admin_logs_id` PRIMARY KEY(`id`)
);
--> statement-breakpoint
CREATE TABLE `admin_users` (
	`id` varchar(36) NOT NULL,
	`user_id` varchar(36) NOT NULL,
	`role` varchar(16) NOT NULL DEFAULT 'OPERATOR',
	`created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
	CONSTRAINT `admin_users_id` PRIMARY KEY(`id`),
	CONSTRAINT `admin_users_user_id_unique` UNIQUE(`user_id`)
);
--> statement-breakpoint
CREATE TABLE `alerts` (
	`id` varchar(36) NOT NULL,
	`type` varchar(32) NOT NULL,
	`level` varchar(8) NOT NULL DEFAULT 'WARN',
	`message` varchar(300) NOT NULL,
	`target` varchar(128),
	`resolved` boolean NOT NULL DEFAULT false,
	`created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
	CONSTRAINT `alerts_id` PRIMARY KEY(`id`)
);
--> statement-breakpoint
CREATE TABLE `balance_ledger` (
	`id` varchar(36) NOT NULL,
	`user_id` varchar(36) NOT NULL,
	`record_id` varchar(36) NOT NULL,
	`delta` decimal(20,8) NOT NULL,
	`type` varchar(24) NOT NULL,
	`created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
	CONSTRAINT `balance_ledger_id` PRIMARY KEY(`id`)
);
--> statement-breakpoint
CREATE TABLE `bot_positions` (
	`id` varchar(36) NOT NULL,
	`bot_id` varchar(36) NOT NULL,
	`inst_id` varchar(64) NOT NULL,
	`side` varchar(8) NOT NULL,
	`size` decimal(30,12) NOT NULL DEFAULT '0',
	`occupied_margin` decimal(20,8) NOT NULL DEFAULT '0',
	`entry_price` decimal(30,12) NOT NULL DEFAULT '0',
	`open_time` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
	CONSTRAINT `bot_positions_id` PRIMARY KEY(`id`),
	CONSTRAINT `uniq_bot_inst_side` UNIQUE(`bot_id`,`inst_id`,`side`)
);
--> statement-breakpoint
CREATE TABLE `bots` (
	`id` varchar(36) NOT NULL,
	`user_id` varchar(36) NOT NULL,
	`strategy_id` varchar(36) NOT NULL,
	`source_exchange` varchar(16) NOT NULL,
	`amount_mode` varchar(8) NOT NULL,
	`fixed_amount_usdt` decimal(20,8),
	`percent` int,
	`margin_mode` varchar(8) NOT NULL,
	`leverage` int NOT NULL DEFAULT 10,
	`max_total_position_usdt` decimal(20,8),
	`daily_max_loss_usdt` decimal(20,8),
	`tp_pct` decimal(8,4),
	`sl_pct` decimal(8,4),
	`status` varchar(16) NOT NULL DEFAULT 'ACTIVE',
	`created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
	`updated_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
	CONSTRAINT `bots_id` PRIMARY KEY(`id`)
);
--> statement-breakpoint
CREATE TABLE `exchange_credentials` (
	`id` varchar(36) NOT NULL,
	`user_id` varchar(36) NOT NULL,
	`exchange` varchar(16) NOT NULL,
	`api_key_enc` text NOT NULL,
	`api_secret_enc` text NOT NULL,
	`passphrase_enc` text,
	`perms` json,
	`status` varchar(16) NOT NULL DEFAULT 'VALID',
	`checked_at` datetime,
	`created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
	CONSTRAINT `exchange_credentials_id` PRIMARY KEY(`id`),
	CONSTRAINT `uniq_user_exchange` UNIQUE(`user_id`,`exchange`)
);
--> statement-breakpoint
CREATE TABLE `invite_relations` (
	`id` varchar(36) NOT NULL,
	`referrer_id` varchar(36) NOT NULL,
	`invitee_id` varchar(36) NOT NULL,
	`invitee_ip` varchar(64),
	`invitee_fingerprint` varchar(128),
	`created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
	CONSTRAINT `invite_relations_id` PRIMARY KEY(`id`),
	CONSTRAINT `invite_relations_invitee_id_unique` UNIQUE(`invitee_id`)
);
--> statement-breakpoint
CREATE TABLE `orders` (
	`id` varchar(36) NOT NULL,
	`client_order_id` varchar(128) NOT NULL,
	`bot_id` varchar(36) NOT NULL,
	`signal_id` varchar(36) NOT NULL,
	`exchange` varchar(16) NOT NULL,
	`inst_id` varchar(64) NOT NULL,
	`side` varchar(8) NOT NULL,
	`action` varchar(8) NOT NULL,
	`qty` decimal(30,12) NOT NULL DEFAULT '0',
	`price` decimal(30,12),
	`margin` decimal(20,8),
	`status` varchar(16) NOT NULL DEFAULT 'PENDING',
	`fail_reason` varchar(200),
	`ex_order_id` varchar(128),
	`realized_pnl` decimal(20,8),
	`trace_id` varchar(64),
	`created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
	CONSTRAINT `orders_id` PRIMARY KEY(`id`),
	CONSTRAINT `orders_client_order_id_unique` UNIQUE(`client_order_id`)
);
--> statement-breakpoint
CREATE TABLE `otp_codes` (
	`id` varchar(36) NOT NULL,
	`email` varchar(128) NOT NULL,
	`code_hash` varchar(200) NOT NULL,
	`purpose` varchar(16) NOT NULL DEFAULT 'REGISTER',
	`expires_at` datetime NOT NULL,
	`attempts` int NOT NULL DEFAULT 0,
	`used_at` datetime,
	`created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
	CONSTRAINT `otp_codes_id` PRIMARY KEY(`id`)
);
--> statement-breakpoint
CREATE TABLE `payments` (
	`id` varchar(36) NOT NULL,
	`user_id` varchar(36) NOT NULL,
	`plan` varchar(8) NOT NULL DEFAULT 'PRO',
	`chain` varchar(8) NOT NULL,
	`tx_hash` varchar(128),
	`to_address` varchar(128) NOT NULL,
	`amount` decimal(20,8) NOT NULL,
	`status` varchar(16) NOT NULL DEFAULT 'PENDING',
	`verify_json` json,
	`ip` varchar(64),
	`fingerprint` varchar(128),
	`created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
	CONSTRAINT `payments_id` PRIMARY KEY(`id`)
);
--> statement-breakpoint
CREATE TABLE `refresh_tokens` (
	`jti` varchar(64) NOT NULL,
	`user_id` varchar(36) NOT NULL,
	`expires_at` datetime NOT NULL,
	`rotated` boolean NOT NULL DEFAULT false,
	`created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
	CONSTRAINT `refresh_tokens_jti` PRIMARY KEY(`jti`)
);
--> statement-breakpoint
CREATE TABLE `reward_records` (
	`id` varchar(36) NOT NULL,
	`user_id` varchar(36) NOT NULL,
	`invitee_id` varchar(36) NOT NULL,
	`amount` decimal(20,8) NOT NULL,
	`status` varchar(16) NOT NULL DEFAULT 'VERIFYING',
	`verify_at` datetime,
	`source_payment_id` varchar(36) NOT NULL,
	`rollback_ref` varchar(36),
	`ip` varchar(64),
	`fingerprint` varchar(128),
	`created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
	CONSTRAINT `reward_records_id` PRIMARY KEY(`id`)
);
--> statement-breakpoint
CREATE TABLE `signal_events` (
	`id` varchar(36) NOT NULL,
	`signal_id` varchar(36) NOT NULL,
	`dedupe_key` varchar(200) NOT NULL,
	`source` varchar(16) NOT NULL,
	`mode` varchar(4) NOT NULL DEFAULT 'A',
	`leader_id` varchar(128) NOT NULL,
	`inst_id` varchar(64) NOT NULL,
	`side` varchar(8) NOT NULL,
	`action` varchar(8) NOT NULL,
	`size` decimal(30,12) NOT NULL DEFAULT '0',
	`entry_price` decimal(30,12) NOT NULL DEFAULT '0',
	`leverage` int NOT NULL DEFAULT 1,
	`ts` datetime NOT NULL,
	`ttl_sec` int NOT NULL,
	`status` varchar(16) NOT NULL DEFAULT 'RECEIVED',
	`drop_reason` varchar(200),
	`matched_bots` int NOT NULL DEFAULT 0,
	`created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
	CONSTRAINT `signal_events_id` PRIMARY KEY(`id`),
	CONSTRAINT `signal_events_dedupe_key_unique` UNIQUE(`dedupe_key`)
);
--> statement-breakpoint
CREATE TABLE `signal_sources` (
	`id` varchar(36) NOT NULL,
	`exchange` varchar(16) NOT NULL,
	`leader_id` varchar(128) NOT NULL,
	`leader_name` varchar(128) NOT NULL,
	`pool` varchar(16) NOT NULL DEFAULT 'PENDING',
	`status` varchar(16) NOT NULL DEFAULT 'ACTIVE',
	`visibility` varchar(16) NOT NULL DEFAULT 'VISIBLE',
	`metrics_json` json,
	`display_name` varchar(64),
	`style` varchar(32),
	`risk_level` varchar(16),
	`sort_followers` int NOT NULL DEFAULT 0,
	`sort_7d_pnl` decimal(20,8) NOT NULL DEFAULT '0',
	`created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
	`updated_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
	CONSTRAINT `signal_sources_id` PRIMARY KEY(`id`),
	CONSTRAINT `uniq_exchange_leader` UNIQUE(`exchange`,`leader_id`)
);
--> statement-breakpoint
CREATE TABLE `strategies` (
	`id` varchar(36) NOT NULL,
	`source_id` varchar(36) NOT NULL,
	`display_name` varchar(64) NOT NULL,
	`style` varchar(32),
	`risk_level` varchar(16),
	`sort_followers` int NOT NULL DEFAULT 0,
	`sort_7d_pnl` decimal(20,8) NOT NULL DEFAULT '0',
	`created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
	CONSTRAINT `strategies_id` PRIMARY KEY(`id`),
	CONSTRAINT `strategies_source_id_unique` UNIQUE(`source_id`)
);
--> statement-breakpoint
CREATE TABLE `subscriptions` (
	`id` varchar(36) NOT NULL,
	`user_id` varchar(36) NOT NULL,
	`plan` varchar(8) NOT NULL,
	`status` varchar(16) NOT NULL DEFAULT 'ACTIVE',
	`expire_at` datetime NOT NULL,
	`source` varchar(36),
	`created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
	CONSTRAINT `subscriptions_id` PRIMARY KEY(`id`)
);
--> statement-breakpoint
CREATE TABLE `trader_profiles` (
	`id` varchar(36) NOT NULL,
	`source_id` varchar(36) NOT NULL,
	`date` varchar(10) NOT NULL,
	`pnl` decimal(20,8) NOT NULL DEFAULT '0',
	`win_rate` decimal(8,6) NOT NULL DEFAULT '0',
	`max_dd` decimal(8,6) NOT NULL DEFAULT '0',
	`aum` decimal(20,8) NOT NULL DEFAULT '0',
	`sharpe` decimal(12,6) NOT NULL DEFAULT '0',
	`pnl_series_json` json,
	`snapshot_json` json,
	`created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
	CONSTRAINT `trader_profiles_id` PRIMARY KEY(`id`),
	CONSTRAINT `uniq_source_date` UNIQUE(`source_id`,`date`)
);
--> statement-breakpoint
CREATE TABLE `users` (
	`id` varchar(36) NOT NULL,
	`email` varchar(128) NOT NULL,
	`password_hash` varchar(200) NOT NULL,
	`role` varchar(16) NOT NULL DEFAULT 'USER',
	`invite_code` varchar(16) NOT NULL,
	`inviter_id` varchar(36),
	`is_platform_free` boolean NOT NULL DEFAULT false,
	`verified_at` datetime,
	`withdraw_frozen` boolean NOT NULL DEFAULT false,
	`copy_frozen` boolean NOT NULL DEFAULT false,
	`created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
	`updated_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
	CONSTRAINT `users_id` PRIMARY KEY(`id`),
	CONSTRAINT `users_email_unique` UNIQUE(`email`),
	CONSTRAINT `users_invite_code_unique` UNIQUE(`invite_code`)
);
--> statement-breakpoint
CREATE TABLE `withdrawals` (
	`id` varchar(36) NOT NULL,
	`user_id` varchar(36) NOT NULL,
	`amount` decimal(20,8) NOT NULL,
	`chain` varchar(8) NOT NULL,
	`address` varchar(128) NOT NULL,
	`status` varchar(16) NOT NULL DEFAULT 'PENDING',
	`tx_hash` varchar(128),
	`admin_id` varchar(36),
	`audit_note` varchar(200),
	`created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
	CONSTRAINT `withdrawals_id` PRIMARY KEY(`id`)
);
--> statement-breakpoint
CREATE INDEX `idx_admin_logs_time` ON `admin_logs` (`created_at`);--> statement-breakpoint
CREATE INDEX `idx_alerts_resolved` ON `alerts` (`resolved`);--> statement-breakpoint
CREATE INDEX `idx_ledger_user` ON `balance_ledger` (`user_id`);--> statement-breakpoint
CREATE INDEX `idx_bot_user` ON `bots` (`user_id`);--> statement-breakpoint
CREATE INDEX `idx_bot_strategy` ON `bots` (`strategy_id`);--> statement-breakpoint
CREATE INDEX `idx_invite_referrer` ON `invite_relations` (`referrer_id`);--> statement-breakpoint
CREATE INDEX `idx_order_bot` ON `orders` (`bot_id`);--> statement-breakpoint
CREATE INDEX `idx_order_status` ON `orders` (`status`);--> statement-breakpoint
CREATE INDEX `idx_otp_email` ON `otp_codes` (`email`);--> statement-breakpoint
CREATE INDEX `idx_pay_user` ON `payments` (`user_id`);--> statement-breakpoint
CREATE INDEX `idx_pay_status` ON `payments` (`status`);--> statement-breakpoint
CREATE INDEX `idx_refresh_user` ON `refresh_tokens` (`user_id`);--> statement-breakpoint
CREATE INDEX `idx_reward_user` ON `reward_records` (`user_id`);--> statement-breakpoint
CREATE INDEX `idx_reward_status` ON `reward_records` (`status`);--> statement-breakpoint
CREATE INDEX `idx_signal_source_ts` ON `signal_events` (`source`,`ts`);--> statement-breakpoint
CREATE INDEX `idx_signal_status` ON `signal_events` (`status`);--> statement-breakpoint
CREATE INDEX `idx_source_pool` ON `signal_sources` (`pool`);--> statement-breakpoint
CREATE INDEX `idx_sub_user` ON `subscriptions` (`user_id`);--> statement-breakpoint
CREATE INDEX `idx_sub_status_expire` ON `subscriptions` (`status`,`expire_at`);--> statement-breakpoint
CREATE INDEX `idx_wd_user` ON `withdrawals` (`user_id`);--> statement-breakpoint
CREATE INDEX `idx_wd_status` ON `withdrawals` (`status`);