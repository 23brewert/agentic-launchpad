CREATE TYPE "public"."evaluation_status" AS ENUM('pending', 'running', 'completed', 'error');--> statement-breakpoint
CREATE TYPE "public"."gate_verdict" AS ENUM('pass', 'fail');--> statement-breakpoint
CREATE TYPE "public"."promotion_outcome" AS ENUM('admitted', 'blocked');--> statement-breakpoint
CREATE TYPE "public"."threshold_scope" AS ENUM('company', 'team', 'project');--> statement-breakpoint
CREATE TYPE "public"."waiver_status" AS ENUM('requested', 'approved', 'rejected', 'revoked');--> statement-breakpoint
CREATE TABLE "base_image_rules" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"repository" text NOT NULL,
	"tags" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"digests" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"mirrors" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"tiers" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"expires_at" timestamp with time zone,
	"note" text,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "image_evaluations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"image_id" uuid NOT NULL,
	"tier" "environment_tier" NOT NULL,
	"status" "evaluation_status" DEFAULT 'pending' NOT NULL,
	"verdict" "gate_verdict",
	"checks" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"blocking" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"thresholds" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"error" text,
	"attempts" integer DEFAULT 0 NOT NULL,
	"requested_by" text NOT NULL,
	"requested_at" timestamp with time zone DEFAULT now() NOT NULL,
	"started_at" timestamp with time zone,
	"completed_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "images" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"ref" text NOT NULL,
	"digest" text NOT NULL,
	"registered_by" text NOT NULL,
	"evidence" jsonb,
	"evidence_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "promotions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"image_id" uuid NOT NULL,
	"from_tier" "environment_tier",
	"to_tier" "environment_tier" NOT NULL,
	"outcome" "promotion_outcome" NOT NULL,
	"blocking" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"checks" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"actor" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "threshold_layers" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"scope" "threshold_scope" NOT NULL,
	"org_unit_id" uuid,
	"project_id" uuid,
	"layer" jsonb NOT NULL,
	"updated_by" text NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "threshold_layers_scope_check" CHECK (("threshold_layers"."scope" = 'project') = ("threshold_layers"."project_id" is not null) and ("threshold_layers"."org_unit_id" is null) = ("threshold_layers"."project_id" is not null))
);
--> statement-breakpoint
CREATE TABLE "waivers" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"check_id" text NOT NULL,
	"image_digest" text,
	"tiers" jsonb NOT NULL,
	"reason" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"status" "waiver_status" DEFAULT 'requested' NOT NULL,
	"requested_by" text NOT NULL,
	"decided_by" text,
	"decided_at" timestamp with time zone,
	"decision_note" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "image_evaluations" ADD CONSTRAINT "image_evaluations_image_id_images_id_fk" FOREIGN KEY ("image_id") REFERENCES "public"."images"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "images" ADD CONSTRAINT "images_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "promotions" ADD CONSTRAINT "promotions_image_id_images_id_fk" FOREIGN KEY ("image_id") REFERENCES "public"."images"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "threshold_layers" ADD CONSTRAINT "threshold_layers_org_unit_id_org_units_id_fk" FOREIGN KEY ("org_unit_id") REFERENCES "public"."org_units"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "threshold_layers" ADD CONSTRAINT "threshold_layers_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "waivers" ADD CONSTRAINT "waivers_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "image_evaluations_image_idx" ON "image_evaluations" USING btree ("image_id","tier");--> statement-breakpoint
CREATE INDEX "image_evaluations_pending_idx" ON "image_evaluations" USING btree ("requested_at") WHERE "image_evaluations"."status" = 'pending';--> statement-breakpoint
CREATE UNIQUE INDEX "images_project_digest_idx" ON "images" USING btree ("project_id","digest");--> statement-breakpoint
CREATE INDEX "promotions_image_idx" ON "promotions" USING btree ("image_id","to_tier");--> statement-breakpoint
CREATE UNIQUE INDEX "threshold_layers_unit_idx" ON "threshold_layers" USING btree ("org_unit_id") WHERE "threshold_layers"."org_unit_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "threshold_layers_project_idx" ON "threshold_layers" USING btree ("project_id") WHERE "threshold_layers"."project_id" is not null;--> statement-breakpoint
CREATE INDEX "waivers_project_idx" ON "waivers" USING btree ("project_id","status");