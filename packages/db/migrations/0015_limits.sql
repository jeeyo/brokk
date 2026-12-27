CREATE TABLE "sandbox_use" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"bot_id" uuid,
	"started_at" timestamp with time zone NOT NULL,
	"stopped_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "user_limits" (
	"user_id" uuid PRIMARY KEY NOT NULL,
	"runs_per_day" integer NOT NULL,
	"attachment_mb" integer NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "user_limits_runs_per_day" CHECK ("user_limits"."runs_per_day" >= 0),
	CONSTRAINT "user_limits_attachment_mb" CHECK ("user_limits"."attachment_mb" >= 0)
);
--> statement-breakpoint
ALTER TABLE "sandbox_use" ADD CONSTRAINT "sandbox_use_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sandbox_use" ADD CONSTRAINT "sandbox_use_bot_id_bots_id_fk" FOREIGN KEY ("bot_id") REFERENCES "public"."bots"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "user_limits" ADD CONSTRAINT "user_limits_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "sandbox_use_user_started_idx" ON "sandbox_use" USING btree ("user_id","started_at");--> statement-breakpoint
-- Sandbox minutes (Phase 11 step 3): a row opens when a bot's sandbox
-- becomes ready and closes when it leaves ready, whichever way it stops.
CREATE FUNCTION sandbox_use_track() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.status = 'ready' AND OLD.status IS DISTINCT FROM 'ready' AND NEW.bot_id IS NOT NULL THEN
    INSERT INTO sandbox_use (user_id, bot_id, started_at)
      SELECT b.user_id, b.id, now() FROM bots b WHERE b.id = NEW.bot_id;
  ELSIF OLD.status = 'ready' AND NEW.status IS DISTINCT FROM 'ready' THEN
    UPDATE sandbox_use SET stopped_at = now()
      WHERE bot_id = OLD.bot_id AND stopped_at IS NULL;
  END IF;
  RETURN NEW;
END $$;--> statement-breakpoint
CREATE TRIGGER sandbox_use_track AFTER UPDATE OF status ON sandboxes
  FOR EACH ROW EXECUTE FUNCTION sandbox_use_track();
