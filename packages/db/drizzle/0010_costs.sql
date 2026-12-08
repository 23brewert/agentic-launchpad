CREATE TYPE "public"."budget_scope" AS ENUM('org_unit', 'cost_center', 'project');--> statement-breakpoint
CREATE TABLE "budgets" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"scope_type" "budget_scope" NOT NULL,
	"org_unit_id" uuid,
	"cost_center_id" uuid,
	"project_id" uuid,
	"amount" numeric(14, 2) NOT NULL,
	"currency" text NOT NULL,
	"thresholds" jsonb DEFAULT '[80,100]'::jsonb NOT NULL,
	"created_by" text NOT NULL,
	"updated_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "budgets_scope_check" CHECK (("budgets"."scope_type" = 'org_unit' and "budgets"."org_unit_id" is not null and "budgets"."cost_center_id" is null and "budgets"."project_id" is null)
        or ("budgets"."scope_type" = 'cost_center' and "budgets"."cost_center_id" is not null and "budgets"."org_unit_id" is null and "budgets"."project_id" is null)
        or ("budgets"."scope_type" = 'project' and "budgets"."project_id" is not null and "budgets"."org_unit_id" is null and "budgets"."cost_center_id" is null))
);
--> statement-breakpoint
CREATE TABLE "cost_daily" (
	"day" date NOT NULL,
	"cluster_name" text NOT NULL,
	"project_id" uuid NOT NULL,
	"tier" "environment_tier" NOT NULL,
	"namespace" text NOT NULL,
	"cpu_cost" double precision DEFAULT 0 NOT NULL,
	"ram_cost" double precision DEFAULT 0 NOT NULL,
	"gpu_cost" double precision DEFAULT 0 NOT NULL,
	"pv_cost" double precision DEFAULT 0 NOT NULL,
	"network_cost" double precision DEFAULT 0 NOT NULL,
	"other_cost" double precision DEFAULT 0 NOT NULL,
	"total_cost" double precision NOT NULL,
	"collected_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "clusters" ADD COLUMN "opencost_url" text;--> statement-breakpoint
ALTER TABLE "budgets" ADD CONSTRAINT "budgets_org_unit_id_org_units_id_fk" FOREIGN KEY ("org_unit_id") REFERENCES "public"."org_units"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "budgets" ADD CONSTRAINT "budgets_cost_center_id_cost_centers_id_fk" FOREIGN KEY ("cost_center_id") REFERENCES "public"."cost_centers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "budgets" ADD CONSTRAINT "budgets_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cost_daily" ADD CONSTRAINT "cost_daily_cluster_name_clusters_name_fk" FOREIGN KEY ("cluster_name") REFERENCES "public"."clusters"("name") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cost_daily" ADD CONSTRAINT "cost_daily_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "budgets_unit_idx" ON "budgets" USING btree ("org_unit_id") WHERE "budgets"."org_unit_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "budgets_cost_center_idx" ON "budgets" USING btree ("cost_center_id") WHERE "budgets"."cost_center_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "budgets_project_idx" ON "budgets" USING btree ("project_id") WHERE "budgets"."project_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "cost_daily_key_idx" ON "cost_daily" USING btree ("day","cluster_name","project_id","tier");--> statement-breakpoint
CREATE INDEX "cost_daily_project_idx" ON "cost_daily" USING btree ("project_id","day");