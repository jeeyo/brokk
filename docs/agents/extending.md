# Adding to brokk

## A tool

1. Write it in `apps/core/src/tools/` as a `ToolDef` (`types.ts`) and add it to
   `allTools` in `index.ts`.
2. Say which run origins may call it in `apps/core/src/runs/origin.ts`.
3. Copy that to `apps/harness/origin-tools.json` and to each agent file in
   `apps/harness/agents/`. The harness denies everything not listed.
   `origin.test.ts` fails until all three agree.
4. Return errors as a `ToolErrorCode`, never as free text. A new code goes in
   `tools/types.ts` and in the list in `packages/db/src/schema/runs.ts`.
5. If it changes something outside brokk or a bot's own setup, it must only
   store a request. See `propose.ts` and `request-tools.ts`.

The description is what the model reads to decide when to call the tool. Say
what it returns, and what to do after the errors it may give.

## An integration

An integration is a service of its own that answers the interface in
`packages/integration-api`. `apps/prometheus` is the simplest to copy; for one
that receives new items, `apps/freshrss`.

1. Declare it in `packages/integration-api/src/<name>.ts`: its capabilities
   (`events`, `read`, `action`), its reads and actions, and how users sign in.
2. Build the service in `apps/<name>/` with that package's server.
3. Register it in `apps/core/src/integrations/registry.ts` and add its feature
   and settings to `config.ts`. Most need a migration for the `integrations`
   row.
4. Add a stand-in to `test/fakes/`, and use it in tests.
5. Give it an image and a place in the chart ([releasing.md](releasing.md)),
   then a row in the README's integrations table.

The service gets an account id and never a user's name. It keeps sign-ins on its
own volume, and brokk-core never stores them. Read tools, watches and the
Integrations page come from the declaration, so they need no code of their own.

## A skill

A folder in `skills/` with a `SKILL.md` and its scripts, run in a bot's shell.
Copy the header of `skills/activity-analysis/SKILL.md`. It names the Python or
Node.js packages the skill needs, with exact versions; brokk installs those the
sandbox lacks before the first use.

## A setting

Add it to the part it belongs to in the app's `config.ts` or `settings.ts`, with
a check and a clear message. Then add it to the chart if someone who deploys
brokk would change it, and to `docker-compose.dev.yaml` if the stack needs it.

## A telemetry field

Add the name to `packages/telemetry/src/allowed-fields.ts`; anything else is
dropped. Only ids, counts, durations, states and names of tools belong there. A
new metric also goes in `dashboards/names.ts`.

## Something in the web app

React with Tailwind and Radix, in `apps/web/src/`. The API's types come from
`apps/core/src/http/api-types.ts`. Design for a phone first, and keep long Thai
and English text from overflowing.
