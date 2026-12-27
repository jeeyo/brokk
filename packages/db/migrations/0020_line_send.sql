CREATE TABLE "bot_line_send_chats" (
	"bot_id" uuid NOT NULL,
	"chat_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "bot_line_send_chats_bot_id_chat_id_pk" PRIMARY KEY("bot_id","chat_id")
);
--> statement-breakpoint
CREATE TABLE "line_sent_messages" (
	"account" uuid NOT NULL,
	"external_id" text NOT NULL,
	"bot_id" uuid,
	"sent_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "line_sent_messages_account_external_id_pk" PRIMARY KEY("account","external_id")
);
--> statement-breakpoint
ALTER TABLE "bot_line_send_chats" ADD CONSTRAINT "bot_line_send_chats_bot_id_bots_id_fk" FOREIGN KEY ("bot_id") REFERENCES "public"."bots"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "line_sent_messages" ADD CONSTRAINT "line_sent_messages_account_users_id_fk" FOREIGN KEY ("account") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "line_sent_messages" ADD CONSTRAINT "line_sent_messages_bot_id_bots_id_fk" FOREIGN KEY ("bot_id") REFERENCES "public"."bots"("id") ON DELETE set null ON UPDATE no action;