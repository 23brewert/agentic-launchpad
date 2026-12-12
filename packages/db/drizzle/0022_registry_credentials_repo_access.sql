CREATE TABLE "registry_credentials" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"registry" text NOT NULL,
	"store" text NOT NULL,
	"key" text NOT NULL,
	"username_property" text DEFAULT 'username' NOT NULL,
	"password_property" text DEFAULT 'password' NOT NULL,
	"tiers" jsonb NOT NULL,
	"scope_type" "scope_type" NOT NULL,
	"org_unit_id" uuid,
	"project_id" uuid,
	"created_by" text NOT NULL,
	"updated_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "registry_credentials_name_unique" UNIQUE("name"),
	CONSTRAINT "registry_credentials_scope_check" CHECK (("registry_credentials"."scope_type" = 'global' and "registry_credentials"."org_unit_id" is null and "registry_credentials"."project_id" is null)
        or ("registry_credentials"."scope_type" = 'org_unit' and "registry_credentials"."org_unit_id" is not null and "registry_credentials"."project_id" is null)
        or ("registry_credentials"."scope_type" = 'project' and "registry_credentials"."project_id" is not null and "registry_credentials"."org_unit_id" is null))
);
--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN "repo_access" jsonb;--> statement-breakpoint
ALTER TABLE "registry_credentials" ADD CONSTRAINT "registry_credentials_org_unit_id_org_units_id_fk" FOREIGN KEY ("org_unit_id") REFERENCES "public"."org_units"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "registry_credentials" ADD CONSTRAINT "registry_credentials_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;