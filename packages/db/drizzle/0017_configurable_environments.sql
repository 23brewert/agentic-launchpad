ALTER TABLE "environments" ADD COLUMN "name" text;--> statement-breakpoint
CREATE UNIQUE INDEX "environments_project_name_idx" ON "environments" USING btree ("project_id","name");