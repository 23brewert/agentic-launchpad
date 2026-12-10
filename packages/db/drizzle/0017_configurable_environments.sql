-- Projects may now have several environments on one level, so the unique (project_id, tier)
-- index becomes a plain one. Loosening a constraint is safe for the previous release, which never
-- creates a second environment on a level. Everything else only adds nullable columns.
DROP INDEX "environments_project_tier_idx";--> statement-breakpoint
ALTER TABLE "environments" ADD COLUMN "name" text;--> statement-breakpoint
ALTER TABLE "environments" ADD COLUMN "position" integer;--> statement-breakpoint
ALTER TABLE "image_evaluations" ADD COLUMN "environment" text;--> statement-breakpoint
ALTER TABLE "promotions" ADD COLUMN "from_environment" text;--> statement-breakpoint
ALTER TABLE "promotions" ADD COLUMN "to_environment" text;--> statement-breakpoint
CREATE UNIQUE INDEX "environments_project_name_idx" ON "environments" USING btree ("project_id","name");--> statement-breakpoint
CREATE INDEX "environments_project_tier_idx" ON "environments" USING btree ("project_id","tier");