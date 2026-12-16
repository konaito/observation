CREATE TABLE `interventions` (
	`id` text PRIMARY KEY NOT NULL,
	`execution_id` text NOT NULL,
	`kind` text NOT NULL,
	`status` text NOT NULL,
	`question` text,
	`decision` text,
	`text` text,
	`responded_by` text,
	`responded_at` integer,
	`created_at` integer NOT NULL,
	`expires_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `interventions_pending_idx` ON `interventions` (`expires_at`) WHERE status = 'pending';--> statement-breakpoint
ALTER TABLE `executions` ADD `approval` text;--> statement-breakpoint
ALTER TABLE `executions` ADD `check_at` integer;--> statement-breakpoint
ALTER TABLE `executions` ADD `run_id` text;--> statement-breakpoint
ALTER TABLE `executions` ADD `run_state` text;--> statement-breakpoint
ALTER TABLE `executions` ADD `run_finished_at` integer;--> statement-breakpoint
ALTER TABLE `executions` ADD `result` text;--> statement-breakpoint
CREATE INDEX `executions_check_idx` ON `executions` (`check_at`) WHERE check_at IS NOT NULL AND status IN ('sent', 'failed', 'expired');