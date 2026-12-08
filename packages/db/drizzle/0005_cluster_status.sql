CREATE TYPE "public"."environment_phase" AS ENUM('ready', 'progressing', 'degraded');--> statement-breakpoint
CREATE TABLE "clusters" (
	"name" text PRIMARY KEY NOT NULL,
	"base_domain" text NOT NULL,
	"ingress_class_name" text,
	"token_hash" text NOT NULL,
	"agent_version" text,
	"last_report_at" timestamp with time zone,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "clusters_token_hash_unique" UNIQUE("token_hash")
);
--> statement-breakpoint
CREATE TABLE "environment_status" (
	"environment_id" uuid PRIMARY KEY NOT NULL,
	"cluster_name" text NOT NULL,
	"phase" "environment_phase" NOT NULL,
	"report" jsonb NOT NULL,
	"observed_at" timestamp with time zone NOT NULL,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "environment_status" ADD CONSTRAINT "environment_status_environment_id_environments_id_fk" FOREIGN KEY ("environment_id") REFERENCES "public"."environments"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "environment_status" ADD CONSTRAINT "environment_status_cluster_name_clusters_name_fk" FOREIGN KEY ("cluster_name") REFERENCES "public"."clusters"("name") ON DELETE cascade ON UPDATE no action;