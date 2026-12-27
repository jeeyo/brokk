DROP INDEX "conversations_bot_id_idx";--> statement-breakpoint
ALTER TABLE "conversation_turns" ADD COLUMN "feed_post_id" uuid;--> statement-breakpoint
ALTER TABLE "conversation_turns" ADD COLUMN "alert_id" uuid;--> statement-breakpoint
ALTER TABLE "conversations" ADD COLUMN "read_seq" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "conversation_turns" ADD CONSTRAINT "conversation_turns_feed_post_id_feed_posts_id_fk" FOREIGN KEY ("feed_post_id") REFERENCES "public"."feed_posts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "conversation_turns" ADD CONSTRAINT "conversation_turns_alert_id_alerts_id_fk" FOREIGN KEY ("alert_id") REFERENCES "public"."alerts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
-- Phase 9: one conversation per bot. A bot's conversations are merged into
-- its oldest one, in the order they were started: each later one's turns
-- follow, after a `mark` turn naming it. Runs, requests and views move with
-- them. An empty checkpoint through the turn before the newest one keeps
-- what the bot is given as history as it was (that conversation only); the
-- earlier turns stay on screen and in conversation.md.
DO $$
DECLARE
  b record;
  c record;
  keep uuid;
  top integer;
  newest_mark integer;
BEGIN
  FOR b IN SELECT bot_id FROM conversations GROUP BY bot_id HAVING count(*) > 1 LOOP
    SELECT id INTO keep FROM conversations WHERE bot_id = b.bot_id ORDER BY created_at, id LIMIT 1;
    SELECT coalesce(max(seq), 0) INTO top FROM conversation_turns WHERE conversation_id = keep;
    newest_mark := NULL;
    FOR c IN SELECT id, title, created_at FROM conversations
             WHERE bot_id = b.bot_id AND id <> keep ORDER BY created_at, id LOOP
      top := top + 1;
      INSERT INTO conversation_turns (conversation_id, seq, role, text, created_at)
      VALUES (keep, top, 'mark',
        'Conversation ' || coalesce('"' || c.title || '"', 'without a title')
          || ', started ' || to_char(c.created_at, 'YYYY-MM-DD') || ', continues here.',
        c.created_at);
      newest_mark := top;
      UPDATE conversation_turns SET conversation_id = keep, seq = seq + top WHERE conversation_id = c.id;
      SELECT coalesce(max(seq), top) INTO top FROM conversation_turns WHERE conversation_id = keep;
      UPDATE runs SET conversation_id = keep WHERE conversation_id = c.id;
      UPDATE requests SET conversation_id = keep WHERE conversation_id = c.id;
      UPDATE requests SET relay_conversation_id = keep WHERE relay_conversation_id = c.id;
      UPDATE views SET conversation_id = keep WHERE conversation_id = c.id;
      DELETE FROM conversations WHERE id = c.id;
    END LOOP;
    DELETE FROM conversation_checkpoints WHERE conversation_id = keep;
    INSERT INTO conversation_checkpoints (conversation_id, through_seq, text)
    VALUES (keep, newest_mark, '');
    UPDATE conversations SET title = NULL,
      last_turn_at = (SELECT max(created_at) FROM conversation_turns WHERE conversation_id = keep)
    WHERE id = keep;
  END LOOP;
END $$;--> statement-breakpoint
INSERT INTO conversations (bot_id, created_at)
  SELECT id, created_at FROM bots b
  WHERE NOT EXISTS (SELECT 1 FROM conversations c WHERE c.bot_id = b.id);--> statement-breakpoint
-- What exists now counts as seen.
UPDATE conversations c SET read_seq = coalesce(
  (SELECT max(seq) FROM conversation_turns t WHERE t.conversation_id = c.id), 0);--> statement-breakpoint
ALTER TABLE "conversations" ADD CONSTRAINT "conversations_bot_id_key" UNIQUE("bot_id");