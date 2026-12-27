# Images, the chart and dashboards

## How a change reaches a cluster

1. Merge it into `main`. `.github/workflows/images.yaml` builds every image and
   pushes `ghcr.io/jeeyo/brokk/<component>:sha-<first 7 characters>`.
2. When all of them are built, set `appVersion` in `charts/brokk/Chart.yaml` to
   that tag, in a second pull request
   (`chore(chart): use the images built at <commit>`).
3. Whoever runs a cluster moves to the new chart. Real values, hostnames and
   secrets belong to that cluster and never go in this repository.

A sandbox image is pinned by digest in the cluster's values, and the sandbox
namespace's admission policy allows only that image. Change both together, or no
sandbox starts.

## Images

- Each app has a `Dockerfile` built from the repository root. It copies in only
  the workspace packages it names, so add the lines when an app starts using
  another package.
- Each `apps/*/Dockerfile.dockerignore` must list the same entries as
  `.dockerignore`. CI compares them.
- A new image also needs an entry in the matrix in `images.yaml`.
- `sandbox-image/Dockerfile` is the desktop sandbox and
  `sandbox-image/pod.Dockerfile` the light one. Both use the helper in
  `sandbox-image/helper/`, a separate npm package. Test a change to the helper
  in the image, under the chart's CPU and memory limits.
- Containers run as a normal user with a read-only disk. Write only to `/tmp` or
  a mounted volume.

## The chart

```bash
for f in charts/brokk/ci/*.yaml; do
  helm lint --strict charts/brokk --values "$f"
  helm template brokk charts/brokk --namespace brokk --values "$f" > /dev/null
done
```

- `values.yaml` explains every value. Give a new one a safe default, and add it
  to `ci/full-values.yaml` so CI renders it.
- The chart holds no secrets and makes none. A new secret goes in the table in
  the chart's README.
- Network policies deny by default. Anything that makes a new connection needs a
  rule in `templates/network-policy.yaml`.
- Never rename a volume claim or the database: people's data is in them.

## Dashboards

Edit `dashboards/*.json` and `dashboards/alerts.yaml` directly; the chart ships
them through a link. Metric names come from `dashboards/names.ts`.

```bash
pnpm dashboards:check
```
