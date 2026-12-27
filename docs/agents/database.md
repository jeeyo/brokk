# Changing the database

PostgreSQL 17, with Drizzle for the schema and migrations. The schema is in
`packages/db/src/schema/`, the migrations in `packages/db/migrations/`.

## Add a migration

1. Change the schema files.
2. Generate the SQL. This needs no database: it compares the schema with the
   last snapshot.

   ```bash
   pnpm --filter @brokk/db generate --name what_changed
   ```

3. Read the SQL it wrote. Add by hand what Drizzle can't work out: filling a
   new column for existing rows, extensions, or rights for a restricted account.
4. Start the file with a comment saying why, if the SQL alone doesn't.
5. Build, then run the database tests ([testing.md](testing.md)).

Commit the SQL file with its snapshot and `_journal.json`. Never edit those two
by hand.

## Rules

- **Never change a migration that is on `main`.** Databases have already run it.
  Add a new one.
- **Existing data must survive.** Add a required column with a default, or as
  optional, then fill it, then make it required. `0022_watch_choices.sql` is an
  example. For a risky change, write a test that migrates a database with old
  rows in it, as `packages/db/test/migration-0009.test.ts` does.
- **Every new table that holds a user's data** needs a way to reach that user,
  usually through the bot, and every query must filter by it.
- **Old content is removed on a schedule.** If a table holds message text or
  tool results, add it to `apps/core/src/retention/job.ts`.

## Applying migrations

`node packages/db/dist/migrate.js` applies them and sets the rights of the
restricted accounts. It runs before brokk-core starts, on the cluster and in
Compose, and is safe to run again. By hand:

```bash
BROKK_DATABASE_URL=postgres://... node packages/db/dist/migrate.js
```

## Restricted accounts

Set up in `packages/db/src/restricted-accounts.ts`:

| Account              | Used by                       | May                                            |
| -------------------- | ----------------------------- | ---------------------------------------------- |
| `brokk_event_source` | brokk-line and brokk-freshrss | Insert events and heartbeats, and read nothing |
| `brokk_home_proxy`   | brokk-sandbox-internal-proxy  | Read one view, `home_proxy_access`             |

Only brokk-core uses the owner's account. Don't widen the other two to save a
request to brokk-core.
