CREATE TABLE `notify_logs` (
	`id` varchar(36) NOT NULL,
	`dedupe_key` varchar(160) NOT NULL,
	`user_id` varchar(36),
	`channel` varchar(16) NOT NULL,
	`type` varchar(16) NOT NULL,
	`target` varchar(256) NOT NULL,
	`title` varchar(200) NOT NULL,
	`body` text,
	`status` varchar(12) NOT NULL DEFAULT 'PENDING',
	`attempts` int NOT NULL DEFAULT 0,
	`last_error` varchar(300),
	`created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
	`sent_at` datetime,
	CONSTRAINT `notify_logs_id` PRIMARY KEY(`id`),
	CONSTRAINT `notify_logs_dedupe_key_unique` UNIQUE(`dedupe_key`)
);
--> statement-breakpoint
CREATE TABLE `user_notify_channels` (
	`id` varchar(36) NOT NULL,
	`user_id` varchar(36) NOT NULL,
	`channel` varchar(16) NOT NULL,
	`endpoint` varchar(512) NOT NULL,
	`secret_enc` varchar(512),
	`label` varchar(64),
	`enabled` boolean NOT NULL DEFAULT true,
	`verified_at` datetime,
	`created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
	CONSTRAINT `user_notify_channels_id` PRIMARY KEY(`id`)
);
--> statement-breakpoint
CREATE INDEX `idx_notify_logs_user` ON `notify_logs` (`user_id`);--> statement-breakpoint
CREATE INDEX `idx_notify_logs_time` ON `notify_logs` (`created_at`);--> statement-breakpoint
CREATE INDEX `idx_notify_channel_user` ON `user_notify_channels` (`user_id`);