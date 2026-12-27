CREATE TABLE "memory_pages" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"scope" text NOT NULL,
	"bot_id" uuid,
	"writer_bot_id" uuid,
	"writer_name" text,
	"title" text NOT NULL,
	"body" text NOT NULL,
	"links" uuid[] DEFAULT '{}'::uuid[] NOT NULL,
	"source_event_seqs" bigint[] DEFAULT '{}'::bigint[] NOT NULL,
	"source_run_id" uuid,
	"source_request_id" uuid,
	"written_by" text NOT NULL,
	"run_origin" text,
	"run_read_chat" boolean DEFAULT false NOT NULL,
	"search_text" text GENERATED ALWAYS AS (title || ' ' || body) STORED NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "memory_pages_scope_check" CHECK ((scope = 'private' and bot_id is not null and writer_bot_id is null) or (scope = 'shared' and bot_id is null)),
	CONSTRAINT "memory_pages_written_by_check" CHECK (written_by in ('run', 'owner'))
);
--> statement-breakpoint
ALTER TABLE "memory_pages" ADD CONSTRAINT "memory_pages_bot_id_bots_id_fk" FOREIGN KEY ("bot_id") REFERENCES "public"."bots"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "memory_pages" ADD CONSTRAINT "memory_pages_writer_bot_id_bots_id_fk" FOREIGN KEY ("writer_bot_id") REFERENCES "public"."bots"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "memory_pages" ADD CONSTRAINT "memory_pages_source_run_id_runs_id_fk" FOREIGN KEY ("source_run_id") REFERENCES "public"."runs"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "memory_pages" ADD CONSTRAINT "memory_pages_source_request_id_requests_id_fk" FOREIGN KEY ("source_request_id") REFERENCES "public"."requests"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "memory_pages_private_title_key" ON "memory_pages" USING btree ("bot_id",lower(title)) WHERE scope = 'private';--> statement-breakpoint
CREATE UNIQUE INDEX "memory_pages_shared_title_key" ON "memory_pages" USING btree (lower(title)) WHERE scope = 'shared';--> statement-breakpoint
CREATE INDEX "memory_pages_bot_id_updated_at_idx" ON "memory_pages" USING btree ("bot_id","updated_at");--> statement-breakpoint
CREATE INDEX "memory_pages_scope_updated_at_idx" ON "memory_pages" USING btree ("scope","updated_at");--> statement-breakpoint
CREATE INDEX "memory_pages_search_trgm_idx" ON "memory_pages" USING gin ("search_text" gin_trgm_ops);