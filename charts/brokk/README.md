# brokk's Helm chart

Installs brokk: `brokk-core` (the web UI, scheduler and tool server),
`brokk-harness` (the bots' conversations with the model), a PostgreSQL
database, and the integrations you switch on.

## What you need

- A model server with an OpenAI-compatible address. Bots run at the same time
  and brokk doesn't limit their requests, so set there how many it answers at
  once and let it hold the rest. Waiting counts towards a run's time limit,
  `core.runDeadlineSeconds`: raise it if runs stop before they finish.
- [CloudNativePG](https://cloudnative-pg.io)'s operator, or a PostgreSQL 17
  of your own made with character type `C.UTF-8` (`postgresql.create: false`).
- For sandboxes: a RuntimeClass that isolates pods, such as Kata Containers,
  and Kubernetes 1.30 or later.
- A namespace used by nothing else: the network policies deny by default for
  every pod in it. One release per namespace.

## Secrets

The chart holds no secrets and makes none. Create these first, in brokk's
namespace. Only the first four are always needed.

| Secret                                         | Keys                                                                                                          | For                    |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------- | ---------------------- |
| `brokk-core-secrets`                           | `BROKK_SESSION_KEY`; with OIDC also `BROKK_OIDC_CLIENT_ID`, `BROKK_OIDC_CLIENT_SECRET`, `BROKK_OWNER_SUBJECT` | always                 |
| `brokk-harness-api`                            | `OPENCODE_PASSWORD`, `BROKK_HARNESS_WORKSPACE_TOKEN`                                                          | always                 |
| `brokk-db-event-source`, `brokk-db-home-proxy` | `username`, `password` (type `kubernetes.io/basic-auth`)                                                      | always                 |
| `brokk-owner-login`                            | `BROKK_OWNER_PASSWORD_HASH`                                                                                   | `login.kind: password` |
| `brokk-push-keys`                              | `BROKK_PUSH_VAPID_PUBLIC_KEY`, `BROKK_PUSH_VAPID_PRIVATE_KEY`                                                 | `push`                 |
| `brokk-<name>-api`                             | `BROKK_<NAME>_API_TOKEN`                                                                                      | each integration       |
| `brokk-tavily`                                 | `BROKK_TAVILY_API_KEY`                                                                                        | `sandbox.tavily`       |
| `brokk-database`                               | `uri`                                                                                                         | your own PostgreSQL    |

```bash
kubectl create namespace brokk
hex() { openssl rand -hex 32; }
kubectl -n brokk create secret generic brokk-core-secrets \
  --from-literal=BROKK_SESSION_KEY="$(hex)"
kubectl -n brokk create secret generic brokk-harness-api \
  --from-literal=OPENCODE_PASSWORD="$(hex)" \
  --from-literal=BROKK_HARNESS_WORKSPACE_TOKEN="$(hex)"
kubectl -n brokk create secret generic brokk-db-event-source \
  --type=kubernetes.io/basic-auth \
  --from-literal=username=brokk_event_source --from-literal=password="$(hex)"
kubectl -n brokk create secret generic brokk-db-home-proxy \
  --type=kubernetes.io/basic-auth \
  --from-literal=username=brokk_home_proxy --from-literal=password="$(hex)"
# From a checkout, after `pnpm install && pnpm build`:
kubectl -n brokk create secret generic brokk-owner-login \
  --from-literal=BROKK_OWNER_PASSWORD_HASH="$(printf %s "$PASSWORD" | node apps/core/dist/auth/password.js)"
```

## Install

[`ci/minimal-values.yaml`](ci/minimal-values.yaml) is the smallest working set
of values; [`values.yaml`](values.yaml) explains every one.

```bash
helm install brokk charts/brokk --namespace brokk --values my-values.yaml
```

Network policies are on. The chart stops with a message when it does not know
where a server is that brokk has to reach (`networkPolicy.peers`).

## Web search

By default `web_search` opens DuckDuckGo in the sandbox's browser, and
DuckDuckGo often refuses it as a bot. `sandbox.tavily: true` uses
[Tavily](https://tavily.com)'s search API instead: `brokk-core` calls it with
your key, and Tavily receives the bots' search queries. Create the secret
first; `brokk-core` does not start without it. This reads the key without
showing it:

```bash
read -rs KEY && printf %s "$KEY" | kubectl -n brokk create secret generic \
  brokk-tavily --from-file=BROKK_TAVILY_API_KEY=/dev/stdin; unset KEY
```

## Your data

The database and the volume claims stay when the release is uninstalled, or
when a change to the values stops rendering them, under Helm and ArgoCD both.
Their names start with the release's name, so do not rename it.

## LINE

`line` uses LINEJS, an unofficial client that signs in as a second device.
Check LINE's terms first: LINE may restrict an account that uses it.
