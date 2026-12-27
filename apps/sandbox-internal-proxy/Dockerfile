# syntax=docker/dockerfile:1
#
# Image for brokk-sandbox-internal-proxy, which opens a connection to an internal hostname
# for a sandbox only when the sandbox's token belongs to a running sandbox
# and the hostname is on its bot's list (Phase 7).
#
# Needs Docker's BuildKit (docker buildx), for RUN --mount and this file's
# own ignore file, apps/sandbox-internal-proxy/Dockerfile.dockerignore.
#
#   docker build -f apps/sandbox-internal-proxy/Dockerfile -t brokk-sandbox-internal-proxy .
#
# Runs as the node user (uid 1000) with a read-only root filesystem on the
# cluster; it keeps no files.

ARG NODE_IMAGE=node:26.13.1-alpine

FROM ${NODE_IMAGE} AS build
RUN npm install --global pnpm@10.34.9
WORKDIR /src
COPY . .
RUN --mount=type=cache,id=brokk-pnpm-store,target=/pnpm-store \
    pnpm install --frozen-lockfile --store-dir /pnpm-store \
      --filter "@brokk/sandbox-internal-proxy..."
RUN pnpm --filter "@brokk/sandbox-internal-proxy..." run build
RUN --mount=type=cache,id=brokk-pnpm-store,target=/pnpm-store \
    rm -rf node_modules apps/*/node_modules packages/*/node_modules \
    && pnpm install --frozen-lockfile --prod --offline --store-dir /pnpm-store \
      --filter "@brokk/sandbox-internal-proxy..."

FROM ${NODE_IMAGE}
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /src/package.json ./
COPY --from=build /src/node_modules ./node_modules
COPY --from=build /src/packages/telemetry/package.json packages/telemetry/
COPY --from=build /src/packages/telemetry/dist packages/telemetry/dist
COPY --from=build /src/packages/telemetry/node_modules packages/telemetry/node_modules
COPY --from=build /src/apps/sandbox-internal-proxy/package.json apps/sandbox-internal-proxy/
COPY --from=build /src/apps/sandbox-internal-proxy/dist apps/sandbox-internal-proxy/dist
COPY --from=build /src/apps/sandbox-internal-proxy/node_modules apps/sandbox-internal-proxy/node_modules
USER node
EXPOSE 3128
CMD ["node", "apps/sandbox-internal-proxy/dist/main.js"]
