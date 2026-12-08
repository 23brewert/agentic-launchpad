CREATE TABLE "upgrade_policy_layers" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_unit_id" uuid,
	"project_id" uuid,
	"layer" jsonb NOT NULL,
	"updated_by" text NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "upgrade_policy_layers_target_check" CHECK (("upgrade_policy_layers"."org_unit_id" is null) <> ("upgrade_policy_layers"."project_id" is null))
);
--> statement-breakpoint
ALTER TABLE "upgrade_policy_layers" ADD CONSTRAINT "upgrade_policy_layers_org_unit_id_org_units_id_fk" FOREIGN KEY ("org_unit_id") REFERENCES "public"."org_units"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "upgrade_policy_layers" ADD CONSTRAINT "upgrade_policy_layers_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "upgrade_policy_layers_unit_idx" ON "upgrade_policy_layers" USING btree ("org_unit_id") WHERE "upgrade_policy_layers"."org_unit_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "upgrade_policy_layers_project_idx" ON "upgrade_policy_layers" USING btree ("project_id") WHERE "upgrade_policy_layers"."project_id" is not null;