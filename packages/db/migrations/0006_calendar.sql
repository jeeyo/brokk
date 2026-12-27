CREATE TABLE "calendar_items" (
	"id" uuid PRIMARY KEY NOT NULL,
	"kind" text NOT NULL,
	"collection" text NOT NULL,
	"item_ref" text NOT NULL,
	"uid" text NOT NULL,
	"created_request_id" uuid,
	"created_by_bot_id" uuid,
	"version" text,
	"state" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone,
	CONSTRAINT "calendar_items_item_ref_unique" UNIQUE("item_ref"),
	CONSTRAINT "calendar_items_uid_unique" UNIQUE("uid"),
	CONSTRAINT "calendar_items_created_request_id_unique" UNIQUE("created_request_id")
);
--> statement-breakpoint
ALTER TABLE "requests" ADD COLUMN "item_id" uuid;--> statement-breakpoint
ALTER TABLE "requests" ADD COLUMN "item_version" text;--> statement-breakpoint
ALTER TABLE "requests" ADD COLUMN "next_attempt_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "requests" ADD COLUMN "executing_since" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "calendar_items" ADD CONSTRAINT "calendar_items_created_request_id_requests_id_fk" FOREIGN KEY ("created_request_id") REFERENCES "public"."requests"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "calendar_items" ADD CONSTRAINT "calendar_items_created_by_bot_id_bots_id_fk" FOREIGN KEY ("created_by_bot_id") REFERENCES "public"."bots"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "requests" ADD CONSTRAINT "requests_item_id_calendar_items_id_fk" FOREIGN KEY ("item_id") REFERENCES "public"."calendar_items"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
-- Phase 5: the calendar server is a known integration with the read and
-- action capabilities, and digester holds both when it already exists
-- (seed.ts grants them when it creates digester later).
insert into integrations (name, capabilities) values ('caldav', '{read,action}')
  on conflict (name) do nothing;--> statement-breakpoint
insert into bot_integration_grants (bot_id, integration, capabilities)
  select id, 'caldav', '{read,action}' from bots where name = 'digester'
  on conflict do nothing;
