CREATE TABLE "staff_tool_grants" (
	"user_id" text NOT NULL,
	"tool_id" text NOT NULL,
	"role" text NOT NULL,
	CONSTRAINT "staff_tool_grants_user_id_tool_id_pk" PRIMARY KEY("user_id","tool_id"),
	CONSTRAINT "staff_tool_role" CHECK ("staff_tool_grants"."role" in ('member', 'admin'))
);
--> statement-breakpoint
ALTER TABLE "session" ADD COLUMN "mfa_verified" boolean DEFAULT false NOT NULL;
--> statement-breakpoint
ALTER TABLE "staff_tool_grants" ADD CONSTRAINT "staff_tool_grants_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;
