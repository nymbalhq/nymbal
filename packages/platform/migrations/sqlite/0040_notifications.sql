CREATE TABLE `heartbeat_runs` (
	`id` text PRIMARY KEY NOT NULL,
	`check_name` text NOT NULL,
	`status` text NOT NULL,
	`step` text,
	`detail` text NOT NULL,
	`started_at` text NOT NULL,
	`duration_ms` integer NOT NULL,
	`order_number` text,
	`payment_id` text,
	`refund` text,
	`unsettled` text
);
--> statement-breakpoint
CREATE INDEX `heartbeat_runs_check_started_idx` ON `heartbeat_runs` (`check_name`,`started_at`);--> statement-breakpoint
CREATE TABLE `notifications` (
	`id` text PRIMARY KEY NOT NULL,
	`key` text NOT NULL,
	`state` text NOT NULL,
	`severity` text NOT NULL,
	`title` text NOT NULL,
	`summary` text NOT NULL,
	`source` text NOT NULL,
	`data` text DEFAULT '{}' NOT NULL,
	`occurred_at` text NOT NULL,
	`created_at` text NOT NULL,
	`status` text NOT NULL,
	`channels` text DEFAULT '{}' NOT NULL,
	`attempts` integer DEFAULT 0 NOT NULL,
	`next_attempt_at` text,
	`delivered_at` text,
	`failed_at` text,
	`last_error` text
);
--> statement-breakpoint
CREATE INDEX `notifications_key_created_idx` ON `notifications` (`key`,`created_at`);--> statement-breakpoint
CREATE INDEX `notifications_status_due_idx` ON `notifications` (`status`,`next_attempt_at`);