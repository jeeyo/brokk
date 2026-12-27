# syntax=docker/dockerfile:1
#
# Image for brokk-prometheus (Phase 12), which serves each Prometheus
# instance in its instance file as a read-only integration.
#
# Needs Docker's BuildKit (docker buildx), for RUN --mount and this file's
# own ignore file, apps/prometheus/Dockerfile.dockerignore (the same entries as the
# root .dockerignore).
#
#   docker build -f apps/prometheus/Dockerfile -t brokk-prometheus .
#   docker run brokk-prometheus
#
# The image keeps the repository layout under /app, as apps/core/Dockerfile does.
# It runs as the node user (uid 1000) with a read-only root filesystem on the
# cluster. It keeps no state; the instance file is mounted from a ConfigMap
# at /etc/brokk-prometheus/instances.json.

ARG NODE_IMAGE=node:26.13.1-alpine

FROM ${NODE_IMAGE} AS build
# Node 25 and later ship without corepack, so pnpm comes from npm.
RUN npm install --global pnpm@10.34.9
WORKDIR /src
COPY . .
RUN --mount=type=cache,id=brokk-pnpm-store,target=/pnpm-store \
    pnpm install --frozen-lockfile --store-dir /pnpm-store \
      --filter "@brokk/prometheus..."
RUN pnpm --filter "@brokk/prometheus..." run build
# Keep only what runs: production dependencies of brokk-prometheus and the
# workspace packages it uses.
RUN --mount=type=cache,id=brokk-pnpm-store,target=/pnpm-store \
    rm -rf node_modules apps/*/node_modules packages/*/node_modules \
    && pnpm install --frozen-lockfile --prod --offline --store-dir /pnpm-store \
      --filter "@brokk/prometheus..."

FROM ${NODE_IMAGE}
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /src/package.json ./
COPY --from=build /src/node_modules ./node_modules
# @brokk/integration-api depends on @brokk/db (for types only); copied so the
# workspace link resolves, as in apps/freshrss/Dockerfile.
COPY --from=build /src/packages/db/package.json packages/db/
COPY --from=build /src/packages/db/dist packages/db/dist
COPY --from=build /src/packages/db/node_modules packages/db/node_modules
COPY --from=build /src/packages/telemetry/package.json packages/telemetry/
COPY --from=build /src/packages/telemetry/dist packages/telemetry/dist
COPY --from=build /src/packages/telemetry/node_modules packages/telemetry/node_modules
COPY --from=build /src/packages/integration-api/package.json packages/integration-api/
COPY --from=build /src/packages/integration-api/dist packages/integration-api/dist
COPY --from=build /src/packages/integration-api/node_modules packages/integration-api/node_modules
COPY --from=build /src/apps/prometheus/package.json apps/prometheus/
COPY --from=build /src/apps/prometheus/dist apps/prometheus/dist
COPY --from=build /src/apps/prometheus/node_modules apps/prometheus/node_modules
# The node image's unprivileged user (uid 1000). Nothing in /app is writable.
USER node
EXPOSE 8080
CMD ["node", "apps/prometheus/dist/main.js"]
