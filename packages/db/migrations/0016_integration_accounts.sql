-- Phase 11 step 4: every integration holds one sign-in per brokk user (an
-- account, the user's id). Events and heartbeats say whose sign-in they came
-- from; everything that exists was the first admin's. No foreign key to
-- users: an event source writes with an insert-only login and must not fail
-- on a user deleted while it holds events (brokk-core deletes a user's
-- events and heartbeats with the user).
DROP INDEX "events_integration_external_id_key";--> statement-breakpoint
DROP INDEX "events_integration_chat_id_sent_at_idx";--> statement-breakpoint
DROP INDEX "events_integration_edit_of_idx";--> statement-breakpoint
DROP INDEX "heartbeats_integration_at_idx";--> statement-breakpoint
ALTER TABLE "events" ADD COLUMN "account" uuid NOT NULL DEFAULT '00000000-0000-4000-8000-000000000001';--> statement-breakpoint
ALTER TABLE "events" ALTER COLUMN "account" DROP DEFAULT;--> statement-breakpoint
ALTER TABLE "heartbeats" ADD COLUMN "account" uuid NOT NULL DEFAULT '00000000-0000-4000-8000-000000000001';--> statement-breakpoint
ALTER TABLE "heartbeats" ALTER COLUMN "account" DROP DEFAULT;--> statement-breakpoint
CREATE UNIQUE INDEX "events_integration_account_external_id_key" ON "events" USING btree ("integration","account","external_id");--> statement-breakpoint
CREATE INDEX "events_integration_account_chat_id_sent_at_idx" ON "events" USING btree ("integration","account","chat_id","sent_at");--> statement-breakpoint
CREATE INDEX "events_integration_account_edit_of_idx" ON "events" USING btree ("integration","account","edit_of") WHERE "events"."edit_of" is not null;--> statement-breakpoint
CREATE INDEX "heartbeats_integration_account_at_idx" ON "heartbeats" USING btree ("integration","account","at");
