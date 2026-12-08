CREATE TYPE "public"."role" AS ENUM('platform_admin', 'security_admin', 'org_unit_admin', 'project_maintainer', 'developer', 'approver', 'viewer');--> statement-breakpoint
CREATE TYPE "public"."scope_type" AS ENUM('global', 'org_unit', 'project');--> statement-breakpoint
CREATE TYPE "public"."subject_type" AS ENUM('user', 'group');--> statement-breakpoint
CREATE TABLE "role_bindings" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"subject_type" "subject_type" NOT NULL,
	"subject" text NOT NULL,
	"role" "role" NOT NULL,
	"scope_type" "scope_type" NOT NULL,
	"org_unit_id" uuid,
	"project_id" uuid,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "role_bindings_unique" UNIQUE NULLS NOT DISTINCT("subject_type","subject","role","scope_type","org_unit_id","project_id"),
	CONSTRAINT "role_bindings_scope_check" CHECK (("role_bindings"."scope_type" = 'global' and "role_bindings"."org_unit_id" is null and "role_bindings"."project_id" is null)
        or ("role_bindings"."scope_type" = 'org_unit' and "role_bindings"."org_unit_id" is not null and "role_bindings"."project_id" is null)
        or ("role_bindings"."scope_type" = 'project' and "role_bindings"."project_id" is not null and "role_bindings"."org_unit_id" is null))
);
--> statement-breakpoint
ALTER TABLE "role_bindings" ADD CONSTRAINT "role_bindings_org_unit_id_org_units_id_fk" FOREIGN KEY ("org_unit_id") REFERENCES "public"."org_units"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "role_bindings" ADD CONSTRAINT "role_bindings_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "role_bindings_subject_idx" ON "role_bindings" USING btree ("subject_type","subject");