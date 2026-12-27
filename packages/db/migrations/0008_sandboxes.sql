CREATE TABLE "sandboxes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"bot_id" uuid,
	"claim_name" text NOT NULL,
	"claim_state" text NOT NULL,
	"status" text NOT NULL,
	"backend_id" text,
	"token_hash" "bytea",
	"view_since" timestamp with time zone,
	"view_seen_at" timestamp with time zone,
	"waiting_for_slot" boolean DEFAULT false NOT NULL,
	"started_at" timestamp with time zone,
	"ready_at" timestamp with time zone,
	"stopped_at" timestamp with time zone,
	"last_used_at" timestamp with time zone,
	"stop_reason" text,
	"failure" text,
	"starts" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "sandboxes_bot_id_key" UNIQUE("bot_id"),
	CONSTRAINT "sandboxes_claim_name_key" UNIQUE("claim_name"),
	CONSTRAINT "sandboxes_token_hash_key" UNIQUE("token_hash")
);
--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "waiting_since" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "sandbox_waits" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "trace_parent" text;--> statement-breakpoint
ALTER TABLE "sandboxes" ADD CONSTRAINT "sandboxes_bot_id_bots_id_fk" FOREIGN KEY ("bot_id") REFERENCES "public"."bots"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "sandboxes_status_idx" ON "sandboxes" USING btree ("status");--> statement-breakpoint
-- Phase 7: what the home proxy reads, and nothing else. A view runs with its
-- owner's rights, so brokk_home_proxy needs a right on this view only
-- (restricted-accounts.ts grants it). Rows only for sandboxes that are
-- starting or ready with a token, so a stopped sandbox's token is refused.
create or replace view home_proxy_access as
  select s.token_hash, s.bot_id, b.home_access
  from sandboxes s join bots b on b.id = s.bot_id
  where s.token_hash is not null and s.status in ('starting', 'ready');--> statement-breakpoint
-- digester gets the tool grant browser (not shell), as the design's CUJ 6
-- and Risks entry assume (Phase 7 addendum, open point 5).
update bots set tool_grants = array_append(tool_grants, 'browser')
  where name = 'digester' and not ('browser' = any(tool_grants));--> statement-breakpoint
-- One sandboxes row per bot holding browser or shell.
insert into sandboxes (bot_id, claim_name, claim_state, status)
  select id, 'bot-' || id::text, 'none', 'stopped' from bots
  where tool_grants && array['browser', 'shell']::text[]
  on conflict do nothing;
