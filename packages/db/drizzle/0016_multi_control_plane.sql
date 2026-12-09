CREATE TYPE "public"."cluster_fleet_mode" AS ENUM('central', 'standalone');--> statement-breakpoint
ALTER TABLE "clusters" ADD COLUMN "fleet_mode" "cluster_fleet_mode" DEFAULT 'central' NOT NULL;--> statement-breakpoint
ALTER TABLE "clusters" ADD COLUMN "fleet_cluster_name" text;--> statement-breakpoint
ALTER TABLE "clusters" ADD COLUMN "fleet_workspace" text;--> statement-breakpoint
ALTER TABLE "clusters" ADD COLUMN "fleet_client_secret_name" text;