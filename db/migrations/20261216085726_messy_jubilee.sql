CREATE TABLE `observation_events` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`source` text NOT NULL,
	`type` text NOT NULL,
	`dedup_key` text NOT NULL,
	`resource_id` text,
	`actor` text,
	`occurred_at` integer NOT NULL,
	`received_at` integer NOT NULL,
	`before` text,
	`after` text,
	`payload` text
);
--> statement-breakpoint
CREATE UNIQUE INDEX `observation_events_dedup_idx` ON `observation_events` (`source`,`dedup_key`);--> statement-breakpoint
CREATE INDEX `observation_events_resource_idx` ON `observation_events` (`resource_id`,`occurred_at`);--> statement-breakpoint
CREATE TABLE `resource_relations` (
	`from_id` text NOT NULL,
	`origin` text NOT NULL,
	`to_id` text NOT NULL,
	`type` text NOT NULL,
	PRIMARY KEY(`from_id`, `origin`, `to_id`, `type`)
);
--> statement-breakpoint
CREATE INDEX `resource_relations_to_idx` ON `resource_relations` (`to_id`);--> statement-breakpoint
CREATE TABLE `resources` (
	`id` text PRIMARY KEY NOT NULL,
	`source` text NOT NULL,
	`type` text NOT NULL,
	`external_id` text NOT NULL,
	`title` text,
	`url` text,
	`state` text,
	`data` text NOT NULL,
	`created_at` integer,
	`updated_at` integer NOT NULL,
	`observed_at` integer NOT NULL
);
