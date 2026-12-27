ALTER TABLE "events" ADD COLUMN "from_owner" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "events" ADD COLUMN "mentions_owner" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "events" ADD COLUMN "edit_of" text;--> statement-breakpoint
CREATE INDEX "events_integration_edit_of_idx" ON "events" USING btree ("integration","edit_of") WHERE "events"."edit_of" is not null;--> statement-breakpoint
-- Phase 2: LINE is a known integration with the event-source and read
-- capabilities. Kept as it is if already present (set up or changed later).
INSERT INTO "integrations" ("name", "capabilities") VALUES ('line', '{events,read}') ON CONFLICT ("name") DO NOTHING;
