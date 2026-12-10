CREATE TABLE "staff_project_drafts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" text NOT NULL,
	"project_id" uuid NOT NULL,
	"author_id" text NOT NULL,
	"grant_digest" text NOT NULL,
	"previous_description" text,
	"description" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"published_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "staff_project_drafts" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "staff_project_drafts" ADD CONSTRAINT "staff_project_drafts_org_id_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "staff_project_drafts" ADD CONSTRAINT "staff_project_drafts_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "staff_project_drafts" ADD CONSTRAINT "staff_project_drafts_author_id_user_id_fk" FOREIGN KEY ("author_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "staff_project_drafts_org_id_project_id_created_at_index" ON "staff_project_drafts" USING btree ("org_id","project_id","created_at");--> statement-breakpoint
CREATE INDEX "staff_project_drafts_author_id_index" ON "staff_project_drafts" USING btree ("author_id");--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "staff_project_drafts" AS PERMISSIVE FOR ALL TO public USING (org_id = current_setting('app.org_id', true)) WITH CHECK (org_id = current_setting('app.org_id', true));