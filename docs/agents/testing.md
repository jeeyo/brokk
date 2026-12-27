# Testing and running brokk locally

Run `pnpm install` and `pnpm build` first. Tests import other packages from
their `dist/`, so build again after changing a package that others use.

## Unit tests

```bash
pnpm test                                                        # everything
pnpm --filter @brokk/core exec vitest run src/runs/prompt.test.ts # one file
```

`pnpm test` runs one package at a time on purpose: they share one PostgreSQL,
and side by side their writes make each other's tests time out.

## Database tests

They are skipped unless `BROKK_TEST_DATABASE_URL` is set. Point it at a
superuser on a PostgreSQL 17 used only for tests: the tests create and drop
databases and the restricted accounts there.

```bash
docker run --rm -d --name brokk-test-pg -p 127.0.0.1:55432:5432 \
  -e POSTGRES_PASSWORD=test \
  -e POSTGRES_INITDB_ARGS="--encoding=UTF8 --lc-collate=C --lc-ctype=C.UTF-8" \
  postgres:17.12
```

```bash
BROKK_TEST_DATABASE_URL=postgres://postgres:test@localhost:55432/postgres pnpm test
```

```bash
docker stop brokk-test-pg
```

Keep the character type `C.UTF-8`. Without it, `pg_trgm` makes no trigrams from
Thai and the Thai search test fails.

Files that need the database are named `*.db.test.ts`, except in
`packages/db/test/`.

## Other optional tests

| Setting                                                | Turns on                                                                   |
| ------------------------------------------------------ | -------------------------------------------------------------------------- |
| `BROKK_TEST_OPENCODE=1`                                | Tests against the real OpenCode 2.3.0; needs `opencode` on the path        |
| `BROKK_TEST_RADICALE_URL`, `BROKK_TEST_SLOW_PROXY_URL` | Calendar tests against Radicale, `http://127.0.0.1:5232` and `:5233` below |

## The whole stack

```bash
docker compose -f docker-compose.dev.yaml up --build
```

It serves brokk on <http://localhost:8080> with stand-ins for login, LINE, the
model, push and sandboxes. The comment at the top of
[docker-compose.dev.yaml](../../docker-compose.dev.yaml) lists the ports, the
test accounts and how to control each stand-in. It needs Docker's BuildKit, the
default in current Docker.

To see changes to the web app's looks at once, sign in on port 8080, then open
the address this prints:

```bash
pnpm --filter @brokk/web dev
```

It can show pages but not change anything: brokk-core refuses changes from an
address other than its own. `BROKK_CORE_URL` points it at another brokk-core.

## Browser tests

They need Chromium and OpenCode, installed once:

```bash
pnpm --filter @brokk/e2e exec playwright install chromium
```

```bash
npm install --global @opencode/cli@2.3.0
```

Then the services they don't start themselves:

```bash
docker compose -f docker-compose.dev.yaml up -d --build postgres radicale slow-proxy brokk-caldav
```

```bash
pnpm build && pnpm --filter @brokk/e2e e2e
```

- One file: add its name, for example `e2e login.spec.ts`.
- CI doesn't run them. Run the ones your change touches, and check a phone
  width (390 px) for anything on screen.
- Ports and settings are in `e2e/env.ts`. If port 5432 is taken, set
  `BROKK_DEV_PG_PORT` for Compose and `E2E_DATABASE_URL` for the tests.
- They keep data between runs. For a clean start, `docker compose -f
docker-compose.dev.yaml down -v` deletes the local stack's data.

## Testing prompts with a real model

`test/eval/run.ts` plays invented chats to a real model and scores the alerts
and dates it gets right. It needs a model server and a scratch database; the
comment at the top of the file says how to run it. Use it after changing a
prompt or `bots/digester/instructions.md`.
