CREATE TABLE "platform_state" (
	"key" text PRIMARY KEY NOT NULL,
	"value" jsonb NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "conversation_checkpoints" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"conversation_id" uuid NOT NULL,
	"through_seq" integer NOT NULL,
	"text" text NOT NULL,
	"run_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "conversation_turns" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"conversation_id" uuid NOT NULL,
	"seq" integer NOT NULL,
	"role" text NOT NULL,
	"text" text,
	"request_id" uuid,
	"run_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "conversation_turns_conversation_id_seq_key" UNIQUE("conversation_id","seq")
);
--> statement-breakpoint
CREATE TABLE "conversations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"bot_id" uuid NOT NULL,
	"title" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_turn_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "alerts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"bot_id" uuid NOT NULL,
	"run_id" uuid,
	"text" text NOT NULL,
	"draft_reply" text,
	"source_event_seqs" bigint[] NOT NULL,
	"coverage" jsonb NOT NULL,
	"read_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "feed_posts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"bot_id" uuid NOT NULL,
	"run_id" uuid,
	"text" text NOT NULL,
	"coverage" jsonb NOT NULL,
	"handoff_request_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "requests" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"kind" text NOT NULL,
	"subject" text NOT NULL,
	"action" text NOT NULL,
	"bot_id" uuid NOT NULL,
	"run_id" uuid,
	"conversation_id" uuid,
	"relay_conversation_id" uuid,
	"target_id" uuid,
	"target_version" timestamp with time zone,
	"state" text NOT NULL,
	"before" jsonb,
	"after" jsonb,
	"source" jsonb,
	"coverage" jsonb,
	"result" jsonb,
	"failure" text,
	"attempts" integer DEFAULT 0 NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"answered_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"content_emptied_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "run_reads" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "run_reads_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"run_id" uuid NOT NULL,
	"integration" text NOT NULL,
	"source" text NOT NULL,
	"read_name" text,
	"window_from" timestamp with time zone NOT NULL,
	"window_to" timestamp with time zone NOT NULL,
	"event_seqs" bigint[] DEFAULT '{}'::bigint[] NOT NULL,
	"chat_ids" text[] DEFAULT '{}'::text[] NOT NULL,
	"late_seqs" bigint[] DEFAULT '{}'::bigint[] NOT NULL,
	"left_out" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "run_tool_calls" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "run_tool_calls_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"run_id" uuid NOT NULL,
	"tool" text NOT NULL,
	"started_at" timestamp with time zone NOT NULL,
	"duration_ms" integer NOT NULL,
	"outcome" text NOT NULL,
	"error_code" text,
	"arguments" jsonb,
	"result" jsonb
);
--> statement-breakpoint
CREATE TABLE "runs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"bot_id" uuid NOT NULL,
	"origin" text NOT NULL,
	"timer_id" uuid,
	"trigger_id" uuid,
	"conversation_id" uuid,
	"turn_id" uuid,
	"handoff_request_id" uuid,
	"batch_id" uuid,
	"status" text NOT NULL,
	"failure" text,
	"priority" smallint NOT NULL,
	"queued_at" timestamp with time zone DEFAULT now() NOT NULL,
	"started_at" timestamp with time zone,
	"ended_at" timestamp with time zone,
	"start_by" timestamp with time zone,
	"deadline_at" timestamp with time zone,
	"token_hash" "bytea",
	"session_id" text,
	"trace_id" text,
	"instruction" text,
	"prompt" text,
	"output" text,
	"message_count" integer DEFAULT 0 NOT NULL,
	"tokens_in" integer,
	"tokens_out" integer,
	"tokens_reasoning" integer,
	"session_ms" integer,
	"tool_ms" integer,
	"model_ms" integer,
	"tool_calls" integer DEFAULT 0 NOT NULL,
	"content_emptied_at" timestamp with time zone,
	CONSTRAINT "runs_token_hash_key" UNIQUE("token_hash")
);
--> statement-breakpoint
CREATE TABLE "wrong_marks" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"run_id" uuid NOT NULL,
	"target_kind" text NOT NULL,
	"target_id" uuid NOT NULL,
	"note" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "wrong_marks_target_kind_target_id_key" UNIQUE("target_kind","target_id")
);
--> statement-breakpoint
CREATE TABLE "batch_events" (
	"batch_id" uuid NOT NULL,
	"event_seq" bigint NOT NULL,
	CONSTRAINT "batch_events_batch_id_event_seq_pk" PRIMARY KEY("batch_id","event_seq")
);
--> statement-breakpoint
CREATE TABLE "batches" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"trigger_id" uuid,
	"timer_id" uuid,
	"integration" text NOT NULL,
	"status" text NOT NULL,
	"opened_at" timestamp with time zone NOT NULL,
	"closes_at" timestamp with time zone,
	"left_out" integer DEFAULT 0 NOT NULL,
	"window_from" timestamp with time zone,
	"window_to" timestamp with time zone,
	CONSTRAINT "batches_one_owner_check" CHECK (("batches"."trigger_id" is null) <> ("batches"."timer_id" is null))
);
--> statement-breakpoint
CREATE TABLE "timer_marks" (
	"timer_id" uuid NOT NULL,
	"integration" text NOT NULL,
	"seq" bigint NOT NULL,
	"boundary_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "timer_marks_timer_id_integration_pk" PRIMARY KEY("timer_id","integration")
);
--> statement-breakpoint
CREATE TABLE "timers" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"bot_id" uuid NOT NULL,
	"label" text NOT NULL,
	"schedule" jsonb NOT NULL,
	"instruction" text NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"paused_at" timestamp with time zone,
	"failure_streak" integer DEFAULT 0 NOT NULL,
	"last_due_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "triggers" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"bot_id" uuid NOT NULL,
	"label" text NOT NULL,
	"integration" text NOT NULL,
	"filter" jsonb NOT NULL,
	"instruction" text NOT NULL,
	"collect_seconds" integer DEFAULT 300 NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"paused_at" timestamp with time zone,
	"failure_streak" integer DEFAULT 0 NOT NULL,
	"scan_seq" bigint NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "triggers_collect_seconds_check" CHECK ("triggers"."collect_seconds" between 0 and 3600)
);
--> statement-breakpoint
ALTER TABLE "bots" ADD COLUMN "offered_instructions" text;--> statement-breakpoint
ALTER TABLE "bots" ADD COLUMN "offered_instructions_version" text;--> statement-breakpoint
ALTER TABLE "conversation_checkpoints" ADD CONSTRAINT "conversation_checkpoints_conversation_id_conversations_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "public"."conversations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "conversation_checkpoints" ADD CONSTRAINT "conversation_checkpoints_run_id_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."runs"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "conversation_turns" ADD CONSTRAINT "conversation_turns_conversation_id_conversations_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "public"."conversations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "conversation_turns" ADD CONSTRAINT "conversation_turns_request_id_requests_id_fk" FOREIGN KEY ("request_id") REFERENCES "public"."requests"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "conversation_turns" ADD CONSTRAINT "conversation_turns_run_id_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."runs"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "conversations" ADD CONSTRAINT "conversations_bot_id_bots_id_fk" FOREIGN KEY ("bot_id") REFERENCES "public"."bots"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "alerts" ADD CONSTRAINT "alerts_bot_id_bots_id_fk" FOREIGN KEY ("bot_id") REFERENCES "public"."bots"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "alerts" ADD CONSTRAINT "alerts_run_id_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."runs"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "feed_posts" ADD CONSTRAINT "feed_posts_bot_id_bots_id_fk" FOREIGN KEY ("bot_id") REFERENCES "public"."bots"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "feed_posts" ADD CONSTRAINT "feed_posts_run_id_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."runs"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "feed_posts" ADD CONSTRAINT "feed_posts_handoff_request_id_requests_id_fk" FOREIGN KEY ("handoff_request_id") REFERENCES "public"."requests"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "requests" ADD CONSTRAINT "requests_bot_id_bots_id_fk" FOREIGN KEY ("bot_id") REFERENCES "public"."bots"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "requests" ADD CONSTRAINT "requests_run_id_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."runs"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "requests" ADD CONSTRAINT "requests_conversation_id_conversations_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "public"."conversations"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "requests" ADD CONSTRAINT "requests_relay_conversation_id_conversations_id_fk" FOREIGN KEY ("relay_conversation_id") REFERENCES "public"."conversations"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "run_reads" ADD CONSTRAINT "run_reads_run_id_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "run_tool_calls" ADD CONSTRAINT "run_tool_calls_run_id_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "runs" ADD CONSTRAINT "runs_bot_id_bots_id_fk" FOREIGN KEY ("bot_id") REFERENCES "public"."bots"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "runs" ADD CONSTRAINT "runs_timer_id_timers_id_fk" FOREIGN KEY ("timer_id") REFERENCES "public"."timers"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "runs" ADD CONSTRAINT "runs_trigger_id_triggers_id_fk" FOREIGN KEY ("trigger_id") REFERENCES "public"."triggers"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "runs" ADD CONSTRAINT "runs_conversation_id_conversations_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "public"."conversations"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "runs" ADD CONSTRAINT "runs_turn_id_conversation_turns_id_fk" FOREIGN KEY ("turn_id") REFERENCES "public"."conversation_turns"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "runs" ADD CONSTRAINT "runs_handoff_request_id_requests_id_fk" FOREIGN KEY ("handoff_request_id") REFERENCES "public"."requests"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "runs" ADD CONSTRAINT "runs_batch_id_batches_id_fk" FOREIGN KEY ("batch_id") REFERENCES "public"."batches"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "wrong_marks" ADD CONSTRAINT "wrong_marks_run_id_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "batch_events" ADD CONSTRAINT "batch_events_batch_id_batches_id_fk" FOREIGN KEY ("batch_id") REFERENCES "public"."batches"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "batch_events" ADD CONSTRAINT "batch_events_event_seq_events_seq_fk" FOREIGN KEY ("event_seq") REFERENCES "public"."events"("seq") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "batches" ADD CONSTRAINT "batches_trigger_id_triggers_id_fk" FOREIGN KEY ("trigger_id") REFERENCES "public"."triggers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "batches" ADD CONSTRAINT "batches_timer_id_timers_id_fk" FOREIGN KEY ("timer_id") REFERENCES "public"."timers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "timer_marks" ADD CONSTRAINT "timer_marks_timer_id_timers_id_fk" FOREIGN KEY ("timer_id") REFERENCES "public"."timers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "timer_marks" ADD CONSTRAINT "timer_marks_integration_integrations_name_fk" FOREIGN KEY ("integration") REFERENCES "public"."integrations"("name") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "timers" ADD CONSTRAINT "timers_bot_id_bots_id_fk" FOREIGN KEY ("bot_id") REFERENCES "public"."bots"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "triggers" ADD CONSTRAINT "triggers_bot_id_bots_id_fk" FOREIGN KEY ("bot_id") REFERENCES "public"."bots"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "triggers" ADD CONSTRAINT "triggers_integration_integrations_name_fk" FOREIGN KEY ("integration") REFERENCES "public"."integrations"("name") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "conversation_checkpoints_conversation_id_through_seq_idx" ON "conversation_checkpoints" USING btree ("conversation_id","through_seq");--> statement-breakpoint
CREATE INDEX "conversations_bot_id_idx" ON "conversations" USING btree ("bot_id");--> statement-breakpoint
CREATE INDEX "alerts_created_at_idx" ON "alerts" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "alerts_bot_id_created_at_idx" ON "alerts" USING btree ("bot_id","created_at");--> statement-breakpoint
CREATE INDEX "alerts_run_id_idx" ON "alerts" USING btree ("run_id");--> statement-breakpoint
CREATE INDEX "feed_posts_created_at_idx" ON "feed_posts" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "feed_posts_bot_id_created_at_idx" ON "feed_posts" USING btree ("bot_id","created_at");--> statement-breakpoint
CREATE INDEX "feed_posts_run_id_idx" ON "feed_posts" USING btree ("run_id");--> statement-breakpoint
CREATE INDEX "requests_state_expires_at_idx" ON "requests" USING btree ("state","expires_at");--> statement-breakpoint
CREATE INDEX "requests_bot_id_created_at_idx" ON "requests" USING btree ("bot_id","created_at");--> statement-breakpoint
CREATE INDEX "run_reads_run_id_idx" ON "run_reads" USING btree ("run_id");--> statement-breakpoint
CREATE INDEX "run_tool_calls_run_id_idx" ON "run_tool_calls" USING btree ("run_id");--> statement-breakpoint
CREATE INDEX "runs_status_priority_queued_at_idx" ON "runs" USING btree ("status","priority","queued_at");--> statement-breakpoint
CREATE INDEX "runs_bot_id_queued_at_idx" ON "runs" USING btree ("bot_id","queued_at");--> statement-breakpoint
CREATE INDEX "runs_conversation_id_idx" ON "runs" USING btree ("conversation_id");--> statement-breakpoint
CREATE INDEX "runs_timer_id_idx" ON "runs" USING btree ("timer_id");--> statement-breakpoint
CREATE INDEX "runs_trigger_id_idx" ON "runs" USING btree ("trigger_id");--> statement-breakpoint
CREATE INDEX "wrong_marks_run_id_idx" ON "wrong_marks" USING btree ("run_id");--> statement-breakpoint
CREATE INDEX "batch_events_event_seq_idx" ON "batch_events" USING btree ("event_seq");--> statement-breakpoint
CREATE INDEX "batches_trigger_id_status_idx" ON "batches" USING btree ("trigger_id","status");--> statement-breakpoint
CREATE INDEX "batches_timer_id_idx" ON "batches" USING btree ("timer_id");--> statement-breakpoint
CREATE INDEX "timers_bot_id_idx" ON "timers" USING btree ("bot_id");--> statement-breakpoint
CREATE INDEX "triggers_bot_id_idx" ON "triggers" USING btree ("bot_id");--> statement-breakpoint
-- Deleting a timer or trigger cascades to its batches and sets the runs'
-- timer_id or trigger_id to null in one statement. Checked immediately, the
-- runs' batch_id would be checked before the batches' own set-null runs, and
-- the delete would fail. Checked at commit, both have run.
ALTER TABLE "runs" ALTER CONSTRAINT "runs_batch_id_batches_id_fk" DEFERRABLE INITIALLY DEFERRED;--> statement-breakpoint
ALTER TABLE "runs" ALTER CONSTRAINT "runs_timer_id_timers_id_fk" DEFERRABLE INITIALLY DEFERRED;--> statement-breakpoint
ALTER TABLE "runs" ALTER CONSTRAINT "runs_trigger_id_triggers_id_fk" DEFERRABLE INITIALLY DEFERRED;
