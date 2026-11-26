CREATE TABLE `wechat_bind_codes` (
	`id` varchar(36) NOT NULL,
	`user_id` varchar(36) NOT NULL,
	`code` varchar(8) NOT NULL,
	`expires_at` datetime NOT NULL,
	`used_at` datetime,
	`peer_id` varchar(128),
	`created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
	CONSTRAINT `wechat_bind_codes_id` PRIMARY KEY(`id`),
	CONSTRAINT `wechat_bind_codes_code_unique` UNIQUE(`code`)
);
--> statement-breakpoint
CREATE INDEX `idx_bind_code_user` ON `wechat_bind_codes` (`user_id`);