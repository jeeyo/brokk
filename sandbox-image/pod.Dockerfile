# syntax=docker/dockerfile:1
#
# brokk-sandbox-pod: the helper container of a browser-only sandbox, when
# brokk-core starts sandboxes itself as Kata pods (BROKK_SANDBOX_BACKEND=pod).
# The browser is not in this
# image: Lightpanda runs beside it as a sidecar container
# (BROKK_SANDBOX_BROWSER_IMAGE), and the helper drives it over
# 127.0.0.1:9222 for web_search and web_fetch. Bots get no shell here; the
# helper's own command runner stays for brokk-core's file and skill
# delivery. Built by .github/workflows/images.yaml with sandbox-image/ as
# its context:
#
#   docker build -f sandbox-image/pod.Dockerfile -t brokk-sandbox-pod sandbox-image
#
# Base: Debian bookworm slim, pinned by digest. Added: Node 26.13.1
# (checksum checked), the helper with its one package (playwright-core, npm
# ci from helper/package-lock.json; no browser download) and the split
# proxy. User `desktop` (uid 1000): the helper's paths are the desktop
# image's, so the tools behave the same in both.
ARG BASE_IMAGE=docker.io/library/debian:bookworm-slim@sha256:8fc23199a66929a35c183c2592c022cd5a99f07fd512fc0e1b9cee4b7329fe2c
FROM ${BASE_IMAGE}

SHELL ["/bin/bash", "-o", "pipefail", "-c"]
ENV DEBIAN_FRONTEND=noninteractive

# Node 26.13.1, from nodejs.org/dist/v26.13.1/SHASUMS256.txt (linux-x64 and
# linux-arm64, so the image also builds on an arm64 laptop).
ARG NODE_VERSION=26.13.1
ARG NODE_SHA256_X64=5c063e46bab0fbc1c17cc445d7ff129cbdcd0471be6ed83b6ab864f8143bc864
ARG NODE_SHA256_ARM64=89e1853138db51e8b82d3e98ba9c0d3f2956a28e5e55ea1b7e12d25aae92d5dd
ARG TARGETARCH
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates curl xz-utils libatomic1 \
    && rm -rf /var/lib/apt/lists/* \
    && case "${TARGETARCH:-amd64}" in \
         amd64) arch=x64; sum="$NODE_SHA256_X64" ;; \
         arm64) arch=arm64; sum="$NODE_SHA256_ARM64" ;; \
         *) echo "unsupported arch ${TARGETARCH}" >&2; exit 1 ;; \
       esac \
    && curl -fsSLo /tmp/node.tar.xz "https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-${arch}.tar.xz" \
    && if [ -n "$sum" ]; then echo "${sum}  /tmp/node.tar.xz" | sha256sum -c -; \
       else echo "no checksum for ${arch}" >&2; exit 1; fi \
    && tar -xJf /tmp/node.tar.xz -C /usr/local --strip-components=1 --no-same-owner \
      --exclude='*/CHANGELOG.md' --exclude='*/README.md' --exclude='*/LICENSE' \
    && rm /tmp/node.tar.xz \
    && node --version

RUN useradd --create-home --uid 1000 --shell /bin/bash desktop

WORKDIR /opt/brokk/helper
COPY helper/package.json helper/package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force
COPY helper/brokk-sandbox.mjs helper/split-proxy.mjs ./
COPY --chmod=0755 brokk-sandbox /opt/brokk/bin/brokk-sandbox
COPY --chmod=0755 pod-entry.sh /opt/brokk/entry.sh
RUN node --check /opt/brokk/helper/brokk-sandbox.mjs \
    && node --check /opt/brokk/helper/split-proxy.mjs

ENV PATH=/opt/brokk/bin:$PATH \
    BROKK_SANDBOX_KIND=pod
WORKDIR /home/desktop
USER 1000:1000
ENTRYPOINT ["/opt/brokk/entry.sh"]
