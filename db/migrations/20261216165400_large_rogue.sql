CREATE TABLE `executions` (
	`id` text PRIMARY KEY NOT NULL,
	`hook_id` text NOT NULL,
	`hook_version` integer NOT NULL,
	`event_id` integer NOT NULL,
	`depth` integer NOT NULL,
	`status` text NOT NULL,
	`attempts` integer NOT NULL,
	`max_attempts` integer NOT NULL,
	`due_at` integer NOT NULL,
	`expires_at` integer NOT NULL,
	`lease_until` integer,
	`request` text,
	`response_status` integer,
	`response_excerpt` text,
	`error_code` text,
	`error` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`started_at` integer,
	`finished_at` integer
);
--> statement-breakpoint
CREATE INDEX `executions_active_idx` ON `executions` (`due_at`) WHERE status IN ('waiting', 'pending', 'sending');--> statement-breakpoint
CREATE INDEX `executions_hook_active_idx` ON `executions` (`hook_id`,`status`,`due_at`) WHERE status IN ('waiting', 'pending', 'sending');--> statement-breakpoint
CREATE INDEX `executions_started_idx` ON `executions` (`started_at`,`hook_id`);--> statement-breakpoint
CREATE INDEX `executions_hook_idx` ON `executions` (`hook_id`,`created_at`);--> statement-breakpoint
CREATE TABLE `hook_versions` (
	`hook_id` text NOT NULL,
	`version` integer NOT NULL,
	`definition` text NOT NULL,
	`created_at` integer NOT NULL,
	`created_by` text,
	PRIMARY KEY(`hook_id`, `version`)
);
--> statement-breakpoint
CREATE TABLE `hooks` (
	`id` text PRIMARY KEY NOT NULL,
	`version` integer NOT NULL,
	`enabled` integer NOT NULL,
	`after_event_id` integer NOT NULL,
	`active_since` integer NOT NULL,
	`next_run_at` integer,
	`consecutive_failures` integer DEFAULT 0 NOT NULL,
	`paused_until` integer,
	`stopped_reason` text,
	`stopped_at` integer,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `jobs` (
	`name` text PRIMARY KEY NOT NULL,
	`position` text,
	`next_at` integer,
	`lease_until` integer,
	`failures` integer DEFAULT 0 NOT NULL,
	`last_error` text,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
ALTER TABLE `observation_events` ADD `cause_execution_id` text;--> statement-breakpoint
ALTER TABLE `observation_events` ADD `depth` integer;