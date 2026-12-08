CREATE TYPE "public"."alert_layer_scope" AS ENUM('company', 'cluster', 'org_unit', 'project');--> statement-breakpoint
CREATE TYPE "public"."alert_state" AS ENUM('pending', 'firing', 'acknowledged', 'resolved');--> statement-breakpoint
ALTER TYPE "public"."role" ADD VALUE 'cluster_viewer';--> statement-breakpoint
CREATE TABLE "alert_routes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"channel_id" uuid NOT NULL,
	"scope_type" "scope_type" NOT NULL,
	"org_unit_id" uuid,
	"project_id" uuid,
	"categories" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"min_severity" text DEFAULT 'warning' NOT NULL,
	"renotify_minutes" integer,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "alert_silences" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"fingerprint" text,
	"cluster_name" text,
	"metric" text,
	"reason" text NOT NULL,
	"created_by" text NOT NULL,
	"starts_at" timestamp with time zone DEFAULT now() NOT NULL,
	"ends_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "alert_threshold_layers" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"scope" "alert_layer_scope" NOT NULL,
	"cluster_name" text,
	"org_unit_id" uuid,
	"project_id" uuid,
	"layer" jsonb NOT NULL,
	"updated_by" text NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "alert_threshold_layers_scope_check" CHECK (("alert_threshold_layers"."scope" = 'company' and "alert_threshold_layers"."cluster_name" is null and "alert_threshold_layers"."org_unit_id" is null and "alert_threshold_layers"."project_id" is null)
        or ("alert_threshold_layers"."scope" = 'cluster' and "alert_threshold_layers"."cluster_name" is not null and "alert_threshold_layers"."org_unit_id" is null and "alert_threshold_layers"."project_id" is null)
        or ("alert_threshold_layers"."scope" = 'org_unit' and "alert_threshold_layers"."org_unit_id" is not null and "alert_threshold_layers"."cluster_name" is null and "alert_threshold_layers"."project_id" is null)
        or ("alert_threshold_layers"."scope" = 'project' and "alert_threshold_layers"."project_id" is not null and "alert_threshold_layers"."cluster_name" is null and "alert_threshold_layers"."org_unit_id" is null))
);
--> statement-breakpoint
CREATE TABLE "alerts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"fingerprint" text NOT NULL,
	"metric" text NOT NULL,
	"category" text NOT NULL,
	"severity" text NOT NULL,
	"state" "alert_state" NOT NULL,
	"cluster_name" text,
	"project_id" uuid,
	"namespace" text,
	"subject" text NOT NULL,
	"value" double precision NOT NULL,
	"threshold" double precision,
	"message" text NOT NULL,
	"action" text,
	"pending_since" timestamp with time zone,
	"first_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"clear_since" timestamp with time zone,
	"resolved_at" timestamp with time zone,
	"acknowledged_by" text,
	"acknowledged_at" timestamp with time zone,
	"notified_at" timestamp with time zone,
	"notified_severity" text
);
--> statement-breakpoint
CREATE TABLE "cluster_capacity" (
	"cluster_name" text PRIMARY KEY NOT NULL,
	"capacity" jsonb,
	"capacity_observed_at" timestamp with time zone,
	"components" jsonb,
	"components_observed_at" timestamp with time zone,
	"not_ready_since" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "cluster_capacity_samples" (
	"cluster_name" text NOT NULL,
	"bucket" text NOT NULL,
	"at" timestamp with time zone NOT NULL,
	"subject" text NOT NULL,
	"resource" text NOT NULL,
	"allocatable" double precision NOT NULL,
	"requested" double precision NOT NULL,
	"used" double precision
);
--> statement-breakpoint
CREATE TABLE "notification_channels" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"kind" text NOT NULL,
	"config" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"secret_key" text,
	"enabled" integer DEFAULT 1 NOT NULL,
	"scope_type" "scope_type" NOT NULL,
	"org_unit_id" uuid,
	"project_id" uuid,
	"last_delivery_at" timestamp with time zone,
	"last_error" text,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "notification_channels_name_unique" UNIQUE("name"),
	CONSTRAINT "notification_channels_scope_check" CHECK (("notification_channels"."scope_type" = 'global' and "notification_channels"."org_unit_id" is null and "notification_channels"."project_id" is null)
        or ("notification_channels"."scope_type" = 'org_unit' and "notification_channels"."org_unit_id" is not null and "notification_channels"."project_id" is null)
        or ("notification_channels"."scope_type" = 'project' and "notification_channels"."project_id" is not null and "notification_channels"."org_unit_id" is null))
);
--> statement-breakpoint
CREATE TABLE "placement_reservations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"cluster_name" text NOT NULL,
	"environment_id" uuid,
	"resources" jsonb NOT NULL,
	"expires_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "alert_routes" ADD CONSTRAINT "alert_routes_channel_id_notification_channels_id_fk" FOREIGN KEY ("channel_id") REFERENCES "public"."notification_channels"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "alert_routes" ADD CONSTRAINT "alert_routes_org_unit_id_org_units_id_fk" FOREIGN KEY ("org_unit_id") REFERENCES "public"."org_units"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "alert_routes" ADD CONSTRAINT "alert_routes_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "alert_threshold_layers" ADD CONSTRAINT "alert_threshold_layers_cluster_name_clusters_name_fk" FOREIGN KEY ("cluster_name") REFERENCES "public"."clusters"("name") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "alert_threshold_layers" ADD CONSTRAINT "alert_threshold_layers_org_unit_id_org_units_id_fk" FOREIGN KEY ("org_unit_id") REFERENCES "public"."org_units"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "alert_threshold_layers" ADD CONSTRAINT "alert_threshold_layers_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "alerts" ADD CONSTRAINT "alerts_cluster_name_clusters_name_fk" FOREIGN KEY ("cluster_name") REFERENCES "public"."clusters"("name") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "alerts" ADD CONSTRAINT "alerts_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cluster_capacity" ADD CONSTRAINT "cluster_capacity_cluster_name_clusters_name_fk" FOREIGN KEY ("cluster_name") REFERENCES "public"."clusters"("name") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cluster_capacity_samples" ADD CONSTRAINT "cluster_capacity_samples_cluster_name_clusters_name_fk" FOREIGN KEY ("cluster_name") REFERENCES "public"."clusters"("name") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notification_channels" ADD CONSTRAINT "notification_channels_org_unit_id_org_units_id_fk" FOREIGN KEY ("org_unit_id") REFERENCES "public"."org_units"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notification_channels" ADD CONSTRAINT "notification_channels_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "placement_reservations" ADD CONSTRAINT "placement_reservations_cluster_name_clusters_name_fk" FOREIGN KEY ("cluster_name") REFERENCES "public"."clusters"("name") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "placement_reservations" ADD CONSTRAINT "placement_reservations_environment_id_environments_id_fk" FOREIGN KEY ("environment_id") REFERENCES "public"."environments"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "alert_routes_scope_idx" ON "alert_routes" USING btree ("scope_type","org_unit_id","project_id");--> statement-breakpoint
CREATE UNIQUE INDEX "alert_threshold_layers_scope_key" ON "alert_threshold_layers" USING btree ("scope","cluster_name","org_unit_id","project_id");--> statement-breakpoint
CREATE INDEX "alerts_fingerprint_idx" ON "alerts" USING btree ("fingerprint","state");--> statement-breakpoint
CREATE INDEX "alerts_state_idx" ON "alerts" USING btree ("state","last_seen_at");--> statement-breakpoint
CREATE INDEX "alerts_cluster_idx" ON "alerts" USING btree ("cluster_name");--> statement-breakpoint
CREATE UNIQUE INDEX "cluster_capacity_samples_key" ON "cluster_capacity_samples" USING btree ("cluster_name","bucket","at","subject","resource");--> statement-breakpoint
CREATE INDEX "cluster_capacity_samples_at_idx" ON "cluster_capacity_samples" USING btree ("bucket","at");--> statement-breakpoint
CREATE INDEX "placement_reservations_cluster_idx" ON "placement_reservations" USING btree ("cluster_name","expires_at");--> statement-breakpoint
-- Installs upgraded from before capacity checks start warn-only; new installs refuse (docs/capacity.md).
INSERT INTO "settings" ("key", "value", "updated_by") SELECT 'capacity_policy', '{"placement":"warn","devSelfOverride":false,"nPlusOne":true}'::jsonb, 'migration' WHERE EXISTS (SELECT 1 FROM "clusters") ON CONFLICT ("key") DO NOTHING;
