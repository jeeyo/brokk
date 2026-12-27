# syntax=docker/dockerfile:1
#
# Image for brokk-core, which also serves the built web UI, and for its
# start-up step (migrations and restricted accounts).
#
# Needs Docker's BuildKit (docker buildx), for RUN --mount and this file's
# own ignore file, apps/core/Dockerfile.dockerignore. The root .dockerignore holds
# the same entries, so even the old builder never sends node_modules, the
# package store or a .env file.
#
#   docker build -f apps/core/Dockerfile -t brokk-core .
#   docker run brokk-core                                   # brokk-core
#   docker run brokk-core node packages/db/dist/migrate.js  # start-up step
#
# The image keeps the repository layout, because brokk-core finds the web UI
# at apps/web/dist relative to its own files, and the start-up step is
# packages/db/dist/migrate.js from /app.

ARG NODE_IMAGE=node:26.13.1-alpine

FROM ${NODE_IMAGE} AS build
# Node 25 and later ship without corepack, so pnpm comes from npm.
RUN npm install --global pnpm@10.34.9
WORKDIR /src
COPY . .
RUN --mount=type=cache,id=brokk-pnpm-store,target=/pnpm-store \
    pnpm install --frozen-lockfile --store-dir /pnpm-store \
      --filter "@brokk/core..." --filter "@brokk/web..."
RUN pnpm --filter "@brokk/core..." --filter "@brokk/web..." run build
# Keep only what runs: production dependencies of brokk-core and the
# workspace packages it uses.
RUN --mount=type=cache,id=brokk-pnpm-store,target=/pnpm-store \
    rm -rf node_modules apps/*/node_modules packages/*/node_modules \
    && pnpm install --frozen-lockfile --prod --offline --store-dir /pnpm-store \
      --filter "@brokk/core..."

FROM ${NODE_IMAGE}
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /src/package.json ./
COPY --from=build /src/node_modules ./node_modules
COPY --from=build /src/packages/db/package.json packages/db/
COPY --from=build /src/packages/db/dist packages/db/dist
COPY --from=build /src/packages/db/migrations packages/db/migrations
COPY --from=build /src/packages/db/node_modules packages/db/node_modules
COPY --from=build /src/packages/telemetry/package.json packages/telemetry/
COPY --from=build /src/packages/telemetry/dist packages/telemetry/dist
COPY --from=build /src/packages/telemetry/node_modules packages/telemetry/node_modules
COPY --from=build /src/packages/integration-api/package.json packages/integration-api/
COPY --from=build /src/packages/integration-api/dist packages/integration-api/dist
COPY --from=build /src/packages/integration-api/node_modules packages/integration-api/node_modules
# Phase 6: the view catalog (catalog.json and the check), for view_render.
COPY --from=build /src/packages/views/package.json packages/views/
COPY --from=build /src/packages/views/dist packages/views/dist
COPY --from=build /src/packages/views/node_modules packages/views/node_modules
COPY --from=build /src/apps/core/package.json apps/core/
COPY --from=build /src/apps/core/dist apps/core/dist
COPY --from=build /src/apps/core/node_modules apps/core/node_modules
# The web build includes apps/web/public: sw.js, manifest.json and
# the icons (Phase 6), served from here by brokk-core.
COPY --from=build /src/apps/web/dist apps/web/dist
# Skills (skills/<name>/SKILL.md and scripts), copied into a bot's sandbox
# when it holds one (apps/core/src/skills/catalog.ts reads /app/skills).
COPY --from=build /src/skills skills
# Shipped bot defaults (bots/digester/instructions.md), read by
# bots/seed.ts at every start: BROKK_BOT_DEFAULTS_DIR=/app/bots (Phase 3).
COPY --from=build /src/bots bots
# The node image's unprivileged user (uid 1000). Nothing in /app is writable.
USER node
# 8080: web UI and API. 8081: the tool server, for brokk-harness only.
EXPOSE 8080 8081
CMD ["node", "apps/core/dist/main.js"]
