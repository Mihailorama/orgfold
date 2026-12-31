CREATE TABLE "stack_update" (
	"singleton" boolean PRIMARY KEY DEFAULT true NOT NULL,
	"report" jsonb,
	"reported_at" timestamp with time zone DEFAULT now() NOT NULL,
	"approved_at" timestamp with time zone,
	"approved_by" text,
	"phase" text,
	"result" jsonb,
	CONSTRAINT "one_stack_update" CHECK ("stack_update"."singleton")
);
--> statement-breakpoint
ALTER TABLE "stack_update" ADD CONSTRAINT "stack_update_approved_by_user_id_fk" FOREIGN KEY ("approved_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;