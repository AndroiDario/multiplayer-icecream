ALTER TABLE `players` ADD `color` text;--> statement-breakpoint
ALTER TABLE `players` ADD `emoji` text;--> statement-breakpoint
ALTER TABLE `quarter_decisions` ADD `rationale` text;--> statement-breakpoint
ALTER TABLE `quarter_decisions` ADD `predicted_profit` integer;--> statement-breakpoint
CREATE UNIQUE INDEX `decisions_player_quarter_unique` ON `quarter_decisions` (`player_id`,`quarter`);--> statement-breakpoint
ALTER TABLE `rooms` ADD `mode` text;--> statement-breakpoint
ALTER TABLE `rooms` ADD `turn_duration_seconds` integer;--> statement-breakpoint
CREATE UNIQUE INDEX `results_player_quarter_unique` ON `quarter_results` (`player_id`,`quarter`);--> statement-breakpoint
CREATE UNIQUE INDEX `research_player_quarter_type_unique` ON `research_purchases` (`player_id`,`quarter`,`type`);