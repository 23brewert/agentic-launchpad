CREATE TABLE "secret_stores" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"provider" text NOT NULL,
	"config" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"auth" jsonb NOT NULL,
	"key_prefix" text,
	"tiers" jsonb NOT NULL,
	"refresh_interval" text DEFAULT '1h' NOT NULL,
	"scope_type" "scope_type" NOT NULL,
	"org_unit_id" uuid,
	"project_id" uuid,
	"created_by" text NOT NULL,
	"updated_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "secret_stores_name_unique" UNIQUE("name"),
	CONSTRAINT "secret_stores_scope_check" CHECK (("secret_stores"."scope_type" = 'global' and "secret_stores"."org_unit_id" is null and "secret_stores"."project_id" is null)
        or ("secret_stores"."scope_type" = 'org_unit' and "secret_stores"."org_unit_id" is not null and "secret_stores"."project_id" is null)
        or ("secret_stores"."scope_type" = 'project' and "secret_stores"."project_id" is not null and "secret_stores"."org_unit_id" is null))
);
--> statement-breakpoint
ALTER TABLE "secret_stores" ADD CONSTRAINT "secret_stores_org_unit_id_org_units_id_fk" FOREIGN KEY ("org_unit_id") REFERENCES "public"."org_units"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "secret_stores" ADD CONSTRAINT "secret_stores_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;