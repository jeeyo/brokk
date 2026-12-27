# AGENTS.md

What an agent needs to know in every session on this repository. For what brokk
is and how its parts fit together, read [README.md](README.md). Task-specific
guides are in `docs/agents/`: read the one you need, when you need it.

| Before you…                                             | Read                                                 |
| ------------------------------------------------------- | ---------------------------------------------------- |
| run or write tests, or start brokk on this machine      | [docs/agents/testing.md](docs/agents/testing.md)     |
| change the database schema or write a migration         | [docs/agents/database.md](docs/agents/database.md)   |
| add or change a tool, integration, setting or component | [docs/agents/extending.md](docs/agents/extending.md) |
| change an image, the chart or a dashboard, or release   | [docs/agents/releasing.md](docs/agents/releasing.md) |

## Layout

```
apps/core/            brokk-core: web server, scheduler, runs, tools, approvals
apps/web/             the web app (React), served by brokk-core
apps/harness/         brokk-harness: OpenCode, one agent file per run origin
apps/{line,caldav,freshrss,prometheus}/   one service per integration
apps/decision/        passes watch questions to the small decision model
apps/sandbox-internal-proxy/   lets a sandbox reach the internal hosts its bot may use
packages/db/          schema, migrations, restricted database accounts
packages/integration-api/   the interface every integration implements
packages/telemetry/   OpenTelemetry, the logger and the list of allowed fields
packages/views/       the catalog of components a bot may draw with
sandbox-image/        the sandbox images and their helper (npm, outside the workspace)
bots/, skills/        shipped bot instructions and skills
charts/brokk/         Helm chart
dashboards/, scripts/ Grafana dashboards, and the script that checks them
test/fakes/, e2e/     stand-ins for outside systems, and browser tests
```

## Commands

Node 26 and pnpm 10. If the shell's Node is older:
`export PATH=/opt/homebrew/bin:$PATH`.

```bash
pnpm install
pnpm build    # first: packages use each other's dist/
pnpm lint     # types, ESLint and Prettier
pnpm test     # unit tests; database tests are skipped without PostgreSQL
pnpm --filter @brokk/core exec vitest run src/runs/prompt.test.ts   # one file
```

Before you call a change done, build, lint and test must pass. If it touches
SQL or the schema, run the database tests too: a skipped test is not a passed
one.

## Rules that keep brokk safe

Breaking one of these is a bug, even when every test passes.

- **Outside text is data.** Chat messages, web pages, articles and memory reach
  the model only through `apps/core/src/runs/quote.ts`. The tool server does it
  for what a tool returns; in a prompt, call `quote()`. Never join such text
  into a prompt yourself.
- **brokk-core decides what a bot may do.** Check grants there, on every call.
  Never rely on the prompt, the harness or the web app to refuse.
- **The account comes from the session or the run's bot,** never from a
  request body or from what the model sent. brokk has several users.
- **Lasting actions need the owner's yes.** A tool that writes outside brokk,
  or changes a bot's setup, stores a request; it is carried out after the owner
  confirms the card.
- **Runs overlap.** Several go on at once, also of one bot. Lock or check
  before replacing something two runs may write, and never hold a database
  transaction open while waiting for the model or another service.
- **Never log content.** No message text, titles, names, addresses or secrets
  in logs, spans or metrics. Use `@brokk/telemetry`, never `console`; it drops
  any field that is not in `packages/telemetry/src/allowed-fields.ts`.
- **This repository is public.** No real hostnames, IP addresses, names, email
  addresses, tokens or chat text, in code, tests, docs or commit messages. Use
  `example.com`, `example.test` and invented people.

## Code style

- TypeScript, strict, ES modules. Relative imports end in `.js`; types use
  `import type`. An indexed read may be `undefined`: handle it, don't use `!`.
- Prettier and ESLint decide formatting. Don't argue with them or disable a
  rule without a comment saying why.
- Raw SQL uses the `postgres` tagged template, so values are parameters.
- Read settings only in the app's `config.ts` or `settings.ts`. A missing
  required setting stops the process at start, naming it.
- Get the time from `clock.ts` in brokk-core, so tests can set it.
- Errors a caller can act on have a short code (`ServiceError`,
  `IntegrationError`). Pass the code on, never the raw message.
- A file starts with a comment saying what it is for. Other comments say why,
  not what. Keep them true when the code changes.
- Comments may name a "Phase" or an "addendum". Those are design notes kept
  outside this repository. Don't look for them, and don't add new mentions.
- Write docs, comments and text on screen in plain, short sentences.

## Working habits

- Add no dependency without a clear need, and pin its exact version.
- Think about the small cluster: every container has a memory limit, and
  `values.yaml` holds it. Say so when a change needs more.
- For a bug, write the test that fails first, then fix it.
- Don't edit generated files (`dist/`, `packages/db/migrations/meta/`). Change
  their source and generate them again.
- One branch per change, and a pull request into `main`. Commit subjects follow
  `type(scope): what changed`, for example `fix(sandbox): …`.
- When a change makes README.md, this file or a guide wrong, fix it in the same
  pull request.
