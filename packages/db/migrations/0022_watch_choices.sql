-- Watches are judged by Laya, which picks one of a few short choices. A
-- question cannot be turned into a choice here, so a watch from before keeps
-- its place but is off until it is given choices.
ALTER TABLE "watches" ADD COLUMN "choices" jsonb;--> statement-breakpoint
UPDATE "watches" SET "choices" = '[]'::jsonb, "enabled" = false, "updated_at" = now();--> statement-breakpoint
ALTER TABLE "watches" ALTER COLUMN "choices" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "watches" ADD COLUMN "owner_names" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "watches" DROP COLUMN "questions";--> statement-breakpoint
ALTER TABLE "watches" DROP COLUMN "match";
