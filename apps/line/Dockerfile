# syntax=docker/dockerfile:1
#
# Image for brokk-line, which reads the owner's LINE account through LINEJS
# and writes each message as an event.
#
# Needs Docker's BuildKit (docker buildx), for RUN --mount and this file's
# own ignore file, apps/line/Dockerfile.dockerignore (the same entries as the
# root .dockerignore).
#
#   docker build -f apps/line/Dockerfile -t brokk-line .
#   docker run brokk-line
#
# The image keeps the repository layout under /app, as apps/core/Dockerfile does.
# It runs as the node user (uid 1000) with a read-only root filesystem on the
# cluster; /state (token, LINEJS storage, sync position) and /media (images)
# are volumes, and a writable /tmp is mounted.

ARG NODE_IMAGE=node:26.13.1-alpine

FROM ${NODE_IMAGE} AS build
# Node 25 and later ship without corepack, so pnpm comes from npm.
RUN npm install --global pnpm@10.34.9
WORKDIR /src
COPY . .
RUN --mount=type=cache,id=brokk-pnpm-store,target=/pnpm-store \
    pnpm install --frozen-lockfile --store-dir /pnpm-store \
      --filter "@brokk/line..."
RUN pnpm --filter "@brokk/line..." run build
# Keep only what runs: production dependencies of brokk-line and the
# workspace packages it uses.
RUN --mount=type=cache,id=brokk-pnpm-store,target=/pnpm-store \
    rm -rf node_modules apps/*/node_modules packages/*/node_modules \
    && pnpm install --frozen-lockfile --prod --offline --store-dir /pnpm-store \
      --filter "@brokk/line..."

FROM ${NODE_IMAGE}
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /src/package.json ./
COPY --from=build /src/node_modules ./node_modules
COPY --from=build /src/packages/db/package.json packages/db/
COPY --from=build /src/packages/db/dist packages/db/dist
COPY --from=build /src/packages/db/node_modules packages/db/node_modules
COPY --from=build /src/packages/telemetry/package.json packages/telemetry/
COPY --from=build /src/packages/telemetry/dist packages/telemetry/dist
COPY --from=build /src/packages/telemetry/node_modules packages/telemetry/node_modules
COPY --from=build /src/packages/integration-api/package.json packages/integration-api/
COPY --from=build /src/packages/integration-api/dist packages/integration-api/dist
COPY --from=build /src/packages/integration-api/node_modules packages/integration-api/node_modules
COPY --from=build /src/apps/line/package.json apps/line/
COPY --from=build /src/apps/line/dist apps/line/dist
COPY --from=build /src/apps/line/node_modules apps/line/node_modules
# Mount points for the two volumes, owned by the node user. On the cluster
# fsGroup 1000 makes the mounted volumes writable for it.
RUN mkdir -p /state /media && chown node:node /state /media && chmod 700 /state /media
# The node image's unprivileged user (uid 1000). Nothing in /app is writable.
USER node
EXPOSE 8080
CMD ["node", "apps/line/dist/main.js"]
