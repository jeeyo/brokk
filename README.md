# brokk

A platform for personal agents ("bots") that runs on its owner's home
Kubernetes cluster. Bots read the owner's messages and calendar through
integrations, post what matters to a phone-first web UI, and ask before
doing anything that lasts.

Comments in the code sometimes name a phase or its addendum: those are design
notes kept outside this repository.

## Layout

```
packages/db/          schema, migrations, restricted database accounts, client
packages/telemetry/   OpenTelemetry setup, allowed fields, logger, propagation
apps/core/            brokk-core: the server
apps/web/             the web UI
test/fakes/           stand-ins for login, LINE and the model
e2e/                  browser tests
charts/brokk/         Helm chart that deploys brokk (its README says how)
dashboards/           Grafana dashboards, alert rules and metric names
```

## Working on it

Node 26 and pnpm 10. If your shell's default Node is older, put Homebrew's
first: `export PATH=/opt/homebrew/bin:$PATH`.

```bash
pnpm install
pnpm build      # every package, in dependency order
pnpm lint       # type check, ESLint and Prettier
pnpm test       # unit tests
```

The database tests (`@brokk/db`, and the session store in `apps/core`) need
a real PostgreSQL 17 and are skipped without one. Point them at a superuser
on a server used only for tests, created with character type `C.UTF-8` as
brokk's databases are (without it `pg_trgm` makes no trigrams from Thai, and
the Thai search test fails):

```bash
docker run --rm -d --name brokk-test-pg -p 127.0.0.1:55432:5432 \
  -e POSTGRES_PASSWORD=test \
  -e POSTGRES_INITDB_ARGS="--encoding=UTF8 --lc-collate=C --lc-ctype=C.UTF-8" \
  postgres:17.12
BROKK_TEST_DATABASE_URL=postgres://postgres:test@localhost:55432/postgres \
  pnpm test
```

The tests create and drop their own databases and the two restricted
accounts on that server.

## Running it locally

`docker-compose.dev.yaml` starts PostgreSQL, the start-up step (migrations
and restricted accounts), brokk-core and the login fake:

```bash
docker compose -f docker-compose.dev.yaml up --build
```

Building the image needs Docker's BuildKit (`docker buildx`):
`apps/core/Dockerfile` uses `RUN --mount` cache mounts and its own ignore file,
`apps/core/Dockerfile.dockerignore`. Docker Desktop and current Docker Engine use
BuildKit by default. The root `.dockerignore` lists the same entries, so the
old builder, which reads only that file, never copies `node_modules`, the
package store or a `.env` file into the build context; it stops at
`RUN --mount` instead.

The browser tests run against the stack's PostgreSQL:

```bash
docker compose -f docker-compose.dev.yaml up -d postgres
pnpm --filter @brokk/e2e exec playwright install chromium   # once
pnpm --filter @brokk/e2e e2e
```

They start the login fake (port 19090) and brokk-core (port 18080)
themselves. The login fake's `POST /control/next-account` chooses the account
for the next login; the stranger test uses it.

Settings are read from the environment; each app's are in its `src/config.ts`
or `src/settings.ts`. With `OTEL_EXPORTER_OTLP_ENDPOINT` unset, no telemetry is
sent and log lines go to stdout.

## Images

`.github/workflows/images.yaml` builds each image (`apps/core/Dockerfile` for
brokk-core) on every push to `main` and pushes it to
`ghcr.io/<owner>/<repository>/<component>`, tagged `sha-<commit>`. This
repository's images are public; the chart's `appVersion` names the tag it uses.

## License

Copyright 2026 jeeyo. Licensed under the [Apache License 2.0](LICENSE).
