CREATE TABLE "user_home_hosts" (
	"user_id" uuid NOT NULL,
	"hostname" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "user_home_hosts_user_id_hostname_pk" PRIMARY KEY("user_id","hostname")
);
--> statement-breakpoint
ALTER TABLE "user_home_hosts" ADD CONSTRAINT "user_home_hosts_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
-- The home proxy's view (Phase 11 step 2): the admin's bots keep their
-- whole list; another user's bot keeps only hostnames on that user's
-- allowlist, so a hostname taken off it is closed at once, whatever the
-- bot's own list says.
create or replace view home_proxy_access as
  select s.token_hash, s.bot_id,
    case when u.role = 'admin' then b.home_access
    else coalesce(array(
      select h from unnest(b.home_access) as h
      where exists (select 1 from user_home_hosts a
        where a.user_id = b.user_id and a.hostname = h)), '{}'::text[])
    end as home_access
  from sandboxes s join bots b on b.id = s.bot_id join users u on u.id = b.user_id
  where s.token_hash is not null and s.status in ('starting', 'ready');
