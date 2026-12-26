-- void:allow-destructive
ALTER TABLE `yonabe_requests` RENAME TO `action_requests`;--> statement-breakpoint
DROP INDEX `yonabe_requests_item_idx`;--> statement-breakpoint
DROP INDEX `yonabe_requests_branch_idx`;--> statement-breakpoint
CREATE INDEX `action_requests_item_idx` ON `action_requests` (`repo`,`number`,`requested_at`);--> statement-breakpoint
CREATE INDEX `action_requests_branch_idx` ON `action_requests` (`repo`,`branch`);