CREATE TABLE "bots" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"instructions" text NOT NULL,
	"instructions_default_version" text,
	"instructions_edited" boolean DEFAULT false NOT NULL,
	"settings" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"tool_grants" text[] DEFAULT '{}'::text[] NOT NULL,
	"home_access" text[] DEFAULT '{}'::text[] NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "bots_name_unique" UNIQUE("name")
);
--> statement-breakpoint
CREATE TABLE "events" (
	"seq" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "events_seq_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"integration" text NOT NULL,
	"external_id" text NOT NULL,
	"chat_id" text NOT NULL,
	"chat_kind" text NOT NULL,
	"chat_name" text,
	"sender_id" text NOT NULL,
	"sender_name" text,
	"kind" text NOT NULL,
	"body" text,
	"media_ref" text,
	"sent_at" timestamp with time zone NOT NULL,
	"stored_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "heartbeats" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "heartbeats_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"integration" text NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "bot_integration_grants" (
	"bot_id" uuid NOT NULL,
	"integration" text NOT NULL,
	"capabilities" text[] NOT NULL,
	CONSTRAINT "bot_integration_grants_bot_id_integration_pk" PRIMARY KEY("bot_id","integration")
);
--> statement-breakpoint
CREATE TABLE "integrations" (
	"name" text PRIMARY KEY NOT NULL,
	"capabilities" text[] NOT NULL,
	"state" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"set_up_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "sessions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"subject" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "bot_integration_grants" ADD CONSTRAINT "bot_integration_grants_bot_id_bots_id_fk" FOREIGN KEY ("bot_id") REFERENCES "public"."bots"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bot_integration_grants" ADD CONSTRAINT "bot_integration_grants_integration_integrations_name_fk" FOREIGN KEY ("integration") REFERENCES "public"."integrations"("name") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "events_integration_external_id_key" ON "events" USING btree ("integration","external_id");--> statement-breakpoint
CREATE INDEX "events_integration_chat_id_sent_at_idx" ON "events" USING btree ("integration","chat_id","sent_at");--> statement-breakpoint
CREATE INDEX "events_stored_at_idx" ON "events" USING btree ("stored_at");--> statement-breakpoint
CREATE INDEX "heartbeats_integration_at_idx" ON "heartbeats" USING btree ("integration","at");