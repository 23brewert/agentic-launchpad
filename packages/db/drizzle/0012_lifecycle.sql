CREATE TYPE "public"."lifecycle_state" AS ENUM('active', 'warning', 'hibernated');--> statement-breakpoint
CREATE TABLE "environment_lifecycle" (
	"environment_id" uuid PRIMARY KEY NOT NULL,
	"state" "lifecycle_state" DEFAULT 'active' NOT NULL,
	"last_files" jsonb,
	"last_activity_at" timestamp with time zone,
	"warned_for" timestamp with time zone,
	"hibernated_at" timestamp with time zone,
	"reason" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "project_renewals" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"renewed_by" text NOT NULL,
	"note" text,
	"renewed_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "environment_lifecycle" ADD CONSTRAINT "environment_lifecycle_environment_id_environments_id_fk" FOREIGN KEY ("environment_id") REFERENCES "public"."environments"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_renewals" ADD CONSTRAINT "project_renewals_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "project_renewals_project_idx" ON "project_renewals" USING btree ("project_id","renewed_at");