-- Phase 11 step 5: the registry of published bots. A version is never
-- changed once published; an installed bot remembers its registry bot, its
-- version and the content it was installed with.
CREATE TABLE "registry_bots" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"slug" text NOT NULL,
	"name" text NOT NULL,
	"description" text NOT NULL,
	"publisher_id" uuid,
	"source_bot_id" uuid,
	"status" text DEFAULT 'listed' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "registry_bots_slug_key" UNIQUE("slug"),
	CONSTRAINT "registry_bots_source_bot_id_key" UNIQUE("source_bot_id"),
	CONSTRAINT "registry_bots_status_check" CHECK ("registry_bots"."status" in ('listed', 'unpublished', 'removed'))
);
--> statement-breakpoint
CREATE TABLE "registry_versions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"registry_bot_id" uuid NOT NULL,
	"number" integer NOT NULL,
	"notes" text NOT NULL,
	"content" jsonb NOT NULL,
	"deprecated" boolean DEFAULT false NOT NULL,
	"removed_at" timestamp with time zone,
	"published_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "registry_versions_bot_number_key" UNIQUE("registry_bot_id","number"),
	CONSTRAINT "registry_versions_number_check" CHECK ("registry_versions"."number" >= 1)
);
--> statement-breakpoint
ALTER TABLE "bots" ADD COLUMN "registry_bot_id" uuid;--> statement-breakpoint
ALTER TABLE "bots" ADD COLUMN "registry_version" integer;--> statement-breakpoint
ALTER TABLE "bots" ADD COLUMN "registry_content" jsonb;--> statement-breakpoint
ALTER TABLE "bots" ADD COLUMN "registry_dismissed" integer;--> statement-breakpoint
ALTER TABLE "registry_bots" ADD CONSTRAINT "registry_bots_publisher_id_users_id_fk" FOREIGN KEY ("publisher_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "registry_bots" ADD CONSTRAINT "registry_bots_source_bot_id_bots_id_fk" FOREIGN KEY ("source_bot_id") REFERENCES "public"."bots"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "registry_versions" ADD CONSTRAINT "registry_versions_registry_bot_id_registry_bots_id_fk" FOREIGN KEY ("registry_bot_id") REFERENCES "public"."registry_bots"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "registry_versions_bot_idx" ON "registry_versions" USING btree ("registry_bot_id");--> statement-breakpoint
ALTER TABLE "bots" ADD CONSTRAINT "bots_registry_bot_id_registry_bots_id_fk" FOREIGN KEY ("registry_bot_id") REFERENCES "public"."registry_bots"("id") ON DELETE set null ON UPDATE no action;