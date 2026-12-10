CREATE TABLE "context_document_versions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"document_id" uuid NOT NULL,
	"version" integer NOT NULL,
	"title" text NOT NULL,
	"category" text NOT NULL,
	"priority" text NOT NULL,
	"summary" text NOT NULL,
	"body" text NOT NULL,
	"change_note" text,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "context_documents" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"slug" text NOT NULL,
	"title" text NOT NULL,
	"category" text NOT NULL,
	"priority" text DEFAULT 'reference' NOT NULL,
	"summary" text NOT NULL,
	"body" text NOT NULL,
	"scope_type" "scope_type" NOT NULL,
	"org_unit_id" uuid,
	"project_id" uuid,
	"version" integer DEFAULT 1 NOT NULL,
	"created_by" text NOT NULL,
	"updated_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "context_documents_scope_check" CHECK (("context_documents"."scope_type" = 'global' and "context_documents"."org_unit_id" is null and "context_documents"."project_id" is null)
        or ("context_documents"."scope_type" = 'org_unit' and "context_documents"."org_unit_id" is not null and "context_documents"."project_id" is null)
        or ("context_documents"."scope_type" = 'project' and "context_documents"."project_id" is not null and "context_documents"."org_unit_id" is null))
);
--> statement-breakpoint
ALTER TABLE "context_document_versions" ADD CONSTRAINT "context_document_versions_document_id_context_documents_id_fk" FOREIGN KEY ("document_id") REFERENCES "public"."context_documents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "context_documents" ADD CONSTRAINT "context_documents_org_unit_id_org_units_id_fk" FOREIGN KEY ("org_unit_id") REFERENCES "public"."org_units"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "context_documents" ADD CONSTRAINT "context_documents_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "context_document_versions_doc_idx" ON "context_document_versions" USING btree ("document_id","version");--> statement-breakpoint
CREATE UNIQUE INDEX "context_documents_global_slug_idx" ON "context_documents" USING btree ("slug") WHERE "context_documents"."scope_type" = 'global';--> statement-breakpoint
CREATE UNIQUE INDEX "context_documents_unit_slug_idx" ON "context_documents" USING btree ("org_unit_id","slug") WHERE "context_documents"."org_unit_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "context_documents_project_slug_idx" ON "context_documents" USING btree ("project_id","slug") WHERE "context_documents"."project_id" is not null;