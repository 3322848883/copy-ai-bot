CREATE TABLE `cms_configs` (
	`key` varchar(64) NOT NULL,
	`value_json` json NOT NULL,
	`updated_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
	CONSTRAINT `cms_configs_key` PRIMARY KEY(`key`)
);
--> statement-breakpoint
ALTER TABLE `signal_events` ADD `source_time` datetime;--> statement-breakpoint
ALTER TABLE `signal_sources` ADD `baseline_json` json;--> statement-breakpoint
ALTER TABLE `signal_sources` ADD `baseline_at` datetime;--> statement-breakpoint
ALTER TABLE `signal_sources` ADD `baseline_ready` boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `trader_profiles` ADD `pnl_kind` varchar(16) DEFAULT 'ESTIMATED' NOT NULL;--> statement-breakpoint
ALTER TABLE `trader_profiles` ADD `quality` varchar(64);--> statement-breakpoint
ALTER TABLE `trader_profiles` ADD `funding_fee` decimal(20,8);