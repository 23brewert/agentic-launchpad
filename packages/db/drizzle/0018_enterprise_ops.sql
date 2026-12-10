CREATE TYPE "public"."agent_request_state" AS ENUM('verifying', 'pending', 'claimed', 'done', 'failed');--> statement-breakpoint
CREATE TYPE "public"."deployment_run_state" AS ENUM('running', 'waiting_approval', 'rolling_out', 'succeeded', 'failed', 'aborted', 'superseded');--> statement-breakpoint
CREATE TABLE "agent_requests" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"cluster_name" text NOT NULL,
	"kind" text NOT NULL,
	"request" jsonb NOT NULL,
	"state" "agent_request_state" DEFAULT 'pending' NOT NULL,
	"result" jsonb,
	"error" text,
	"requested_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"claimed_at" timestamp with time zone,
	"completed_at" timestamp with time zone,
	"expires_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "deployment_runs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"environment_id" uuid,
	"environment" text NOT NULL,
	"tier" "environment_tier" NOT NULL,
	"cluster_name" text,
	"namespace" text,
	"state" "deployment_run_state" DEFAULT 'running' NOT NULL,
	"steps" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"requested_by" text NOT NULL,
	"actor_type" "actor_type" NOT NULL,
	"approval_id" uuid,
	"source_run_id" uuid,
	"kind" text DEFAULT 'deploy' NOT NULL,
	"spec" text,
	"images" jsonb,
	"commit_sha" text,
	"commit_changed" boolean,
	"error" text,
	"finished_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "agent_requests" ADD CONSTRAINT "agent_requests_cluster_name_clusters_name_fk" FOREIGN KEY ("cluster_name") REFERENCES "public"."clusters"("name") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "deployment_runs" ADD CONSTRAINT "deployment_runs_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "deployment_runs" ADD CONSTRAINT "deployment_runs_environment_id_environments_id_fk" FOREIGN KEY ("environment_id") REFERENCES "public"."environments"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "agent_requests_cluster_state_idx" ON "agent_requests" USING btree ("cluster_name","state","created_at");--> statement-breakpoint
CREATE INDEX "deployment_runs_state_idx" ON "deployment_runs" USING btree ("state","created_at");--> statement-breakpoint
CREATE INDEX "deployment_runs_project_idx" ON "deployment_runs" USING btree ("project_id","created_at");--> statement-breakpoint
CREATE INDEX "deployment_runs_environment_idx" ON "deployment_runs" USING btree ("environment_id","created_at");