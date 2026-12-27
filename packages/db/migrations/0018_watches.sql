CREATE TABLE "watch_items" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "watch_items_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"watch_id" uuid NOT NULL,
	"key" text NOT NULL,
	"hash" text NOT NULL,
	"event_seq" bigint,
	"content" jsonb,
	"outcome" text NOT NULL,
	"probability" real,
	"fired" boolean DEFAULT false NOT NULL,
	"pending" boolean DEFAULT false NOT NULL,
	"run_id" uuid,
	"judged_at" timestamp with time zone NOT NULL,
	CONSTRAINT "watch_items_watch_id_key_key" UNIQUE("watch_id","key")
);
--> statement-breakpoint
CREATE TABLE "watches" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"bot_id" uuid NOT NULL,
	"label" text NOT NULL,
	"source" jsonb NOT NULL,
	"questions" jsonb NOT NULL,
	"match" text NOT NULL,
	"sensitivity" text NOT NULL,
	"instruction" text NOT NULL,
	"every_minutes" integer NOT NULL,
	"hours" jsonb,
	"max_wakes_per_day" integer NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"paused_at" timestamp with time zone,
	"failure_streak" integer DEFAULT 0 NOT NULL,
	"scan_seq" bigint DEFAULT 0 NOT NULL,
	"last_checked_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "watches_every_minutes_check" CHECK ("watches"."every_minutes" between 1 and 1440)
);
--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "watch_id" uuid;--> statement-breakpoint
ALTER TABLE "watch_items" ADD CONSTRAINT "watch_items_watch_id_watches_id_fk" FOREIGN KEY ("watch_id") REFERENCES "public"."watches"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "watch_items" ADD CONSTRAINT "watch_items_event_seq_events_seq_fk" FOREIGN KEY ("event_seq") REFERENCES "public"."events"("seq") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "watches" ADD CONSTRAINT "watches_bot_id_bots_id_fk" FOREIGN KEY ("bot_id") REFERENCES "public"."bots"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "watch_items_pending_idx" ON "watch_items" USING btree ("watch_id") WHERE "watch_items"."pending";--> statement-breakpoint
CREATE INDEX "watch_items_run_id_idx" ON "watch_items" USING btree ("run_id");--> statement-breakpoint
CREATE INDEX "watch_items_event_seq_idx" ON "watch_items" USING btree ("event_seq");--> statement-breakpoint
CREATE INDEX "watch_items_judged_at_idx" ON "watch_items" USING btree ("judged_at");--> statement-breakpoint
CREATE INDEX "watches_bot_id_idx" ON "watches" USING btree ("bot_id");--> statement-breakpoint
ALTER TABLE "runs" ADD CONSTRAINT "runs_watch_id_watches_id_fk" FOREIGN KEY ("watch_id") REFERENCES "public"."watches"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "runs_watch_id_idx" ON "runs" USING btree ("watch_id");