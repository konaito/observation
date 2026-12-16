CREATE TABLE `ai_calls` (
	`id` text PRIMARY KEY NOT NULL,
	`judgment_id` text,
	`hook_id` text NOT NULL,
	`at` integer NOT NULL,
	`cost_nusd` integer NOT NULL,
	`state` text NOT NULL,
	`model` text,
	`input_tokens` integer,
	`output_tokens` integer,
	`stop_reason` text,
	`ms` integer,
	`error` text,
	`finished_at` integer
);
--> statement-breakpoint
CREATE INDEX `ai_calls_at_idx` ON `ai_calls` (`at`,`cost_nusd`);--> statement-breakpoint
CREATE INDEX `ai_calls_hook_idx` ON `ai_calls` (`hook_id`,`at`);--> statement-breakpoint
CREATE TABLE `judgments` (
	`execution_id` text PRIMARY KEY NOT NULL,
	`hook_id` text NOT NULL,
	`hook_version` integer NOT NULL,
	`event_id` integer NOT NULL,
	`state` text NOT NULL,
	`outcome` text,
	`input` text,
	`request` text,
	`reason` text,
	`attempts` integer NOT NULL,
	`due_at` integer NOT NULL,
	`lease_until` integer,
	`error` text,
	`model` text,
	`cost_nusd` integer,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`finished_at` integer
);
--> statement-breakpoint
CREATE INDEX `judgments_open_idx` ON `judgments` (`state`,`due_at`) WHERE finished_at IS NULL;--> statement-breakpoint
CREATE INDEX `judgments_input_idx` ON `judgments` (`created_at`) WHERE input IS NOT NULL;--> statement-breakpoint
CREATE INDEX `resources_observed_idx` ON `resources` (`observed_at`);