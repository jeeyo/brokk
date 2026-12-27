# syntax=docker/dockerfile:1
#
# Image for brokk-harness: OpenCode 2.3.0 as a server with brokk's five
# agents, the start-up check and the workspace endpoint
# (brokk-phase-3-addendum.md, "brokk-harness").
#
# Needs Docker's BuildKit (docker buildx), for RUN --mount and this file's
# own ignore file, apps/harness/Dockerfile.dockerignore.
#
#   docker build -f apps/harness/Dockerfile -t brokk-harness .
#   docker run --read-only --tmpfs /work --tmpfs /tmp \
#     -e BROKK_TOOL_SERVER_URL=... -e OPENCODE_PASSWORD=... \
#     -e BROKK_HARNESS_WORKSPACE_TOKEN=... brokk-harness
#
# The image keeps the repository layout under /app, as apps/core/Dockerfile does;
# start.js finds opencode.jsonc, agents/ and origin-tools.json in
# /app/apps/harness. It runs as the node user (uid 1000) with a read-only
# root filesystem on the cluster; /work and /tmp are emptyDir volumes.
#
# The base is Debian (glibc) rather than Alpine: C6 ran OpenCode's macOS
# build only, and the npm package's Linux build is unconfirmed on musl
# (addendum, "What Phase 3 depends on").

ARG NODE_IMAGE=node:26.13.1-bookworm-slim

FROM ${NODE_IMAGE} AS build
# Node 25 and later ship without corepack, so pnpm comes from npm.
RUN npm install --global pnpm@10.34.9
WORKDIR /src
COPY . .
RUN --mount=type=cache,id=brokk-pnpm-store,target=/pnpm-store \
    pnpm install --frozen-lockfile --store-dir /pnpm-store \
      --filter "@brokk/harness..."
RUN pnpm --filter "@brokk/harness..." run build
# Keep only what runs: production dependencies of brokk-harness and the
# workspace package it uses.
RUN --mount=type=cache,id=brokk-pnpm-store,target=/pnpm-store \
    rm -rf node_modules apps/*/node_modules packages/*/node_modules \
    && pnpm install --frozen-lockfile --prod --offline --store-dir /pnpm-store \
      --filter "@brokk/harness..."

FROM ${NODE_IMAGE}
ENV NODE_ENV=production
# OpenCode itself, pinned.
RUN npm install --global @opencode/cli@2.3.0 \
    && npm cache clean --force \
    && opencode --version
WORKDIR /app
COPY --from=build /src/package.json ./
COPY --from=build /src/node_modules ./node_modules
COPY --from=build /src/packages/telemetry/package.json packages/telemetry/
COPY --from=build /src/packages/telemetry/dist packages/telemetry/dist
COPY --from=build /src/packages/telemetry/node_modules packages/telemetry/node_modules
COPY --from=build /src/apps/harness/package.json apps/harness/
COPY --from=build /src/apps/harness/dist apps/harness/dist
COPY --from=build /src/apps/harness/node_modules apps/harness/node_modules
COPY --from=build /src/apps/harness/opencode.jsonc apps/harness/
COPY --from=build /src/apps/harness/origin-tools.json apps/harness/
COPY --from=build /src/apps/harness/agents apps/harness/agents
# Mount point for the work disk, owned by the node user. On the cluster it
# is an emptyDir; start.js empties it at every start.
RUN mkdir -p /work && chown node:node /work && chmod 700 /work
# The node image's unprivileged user (uid 1000). Nothing in /app is writable.
USER node
# 4096: OpenCode's server (brokk-core only). 8090: the workspace endpoint.
EXPOSE 4096 8090
CMD ["node", "apps/harness/dist/start.js"]
