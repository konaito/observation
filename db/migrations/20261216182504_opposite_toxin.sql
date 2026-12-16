CREATE TABLE `source_credentials` (
	`name` text PRIMARY KEY NOT NULL,
	`version` integer NOT NULL,
	`secret_fingerprint` text NOT NULL,
	`ciphertext` text NOT NULL,
	`iv` text NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
ALTER TABLE `jobs` ADD `stopped_reason` text;--> statement-breakpoint
ALTER TABLE `jobs` ADD `stopped_at` integer;--> statement-breakpoint
ALTER TABLE `jobs` ADD `stopped_fingerprint` text;--> statement-breakpoint
ALTER TABLE `jobs` ADD `last_success_at` integer;--> statement-breakpoint
CREATE INDEX `observation_events_source_received_idx` ON `observation_events` (`source`,`received_at`);--> statement-breakpoint
CREATE INDEX `resources_source_observed_idx` ON `resources` (`source`,`observed_at`);