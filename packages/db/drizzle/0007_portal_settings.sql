CREATE TYPE "public"."mirror_kind" AS ENUM('artifactory', 'harbor', 'pull_through', 'other');--> statement-breakpoint
CREATE TABLE "registry_mirrors" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"kind" "mirror_kind" NOT NULL,
	"endpoint" text NOT NULL,
	"upstream" text NOT NULL,
	"note" text,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "registry_mirrors_name_unique" UNIQUE("name"),
	CONSTRAINT "registry_mirrors_endpoint_unique" UNIQUE("endpoint")
);
--> statement-breakpoint
CREATE TABLE "settings" (
	"key" text PRIMARY KEY NOT NULL,
	"value" jsonb NOT NULL,
	"updated_by" text NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
