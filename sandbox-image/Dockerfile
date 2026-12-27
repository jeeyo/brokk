# syntax=docker/dockerfile:1
#
# brokk-sandbox: the desktop image every bot sandbox runs (Phase 7 addendum,
# "The sandbox image"). Built by .github/workflows/images.yaml with
# sandbox-image/ as its build context:
#
#   docker build -t brokk-sandbox sandbox-image
#
# Base: OpenSandbox's desktop image, found in check C4 (finding S2): Ubuntu
# 22.04 with Xvfb, XFCE, x11vnc, noVNC and websockify, and no browser. Only
# a `latest` tag exists, so it is pinned by digest: the multi-platform index
# as read on 2026-12-20 with
#
#   docker buildx imagetools inspect docker.io/opensandbox/desktop:latest
#
# To move to a newer base, read it again and replace the digest (or pass
# --build-arg BASE_IMAGE=docker.io/opensandbox/desktop:latest@sha256:...).
#
# Added: Node 26.13.1 (the official tarball, checksum checked), the helper
# (playwright-core 1.65.1, npm ci from helper/package-lock.json),
# Playwright's own Chromium for 1.65.1 with its system packages (Ubuntu
# 22.04's chromium-browser package needs snap, which a container cannot
# run), user `desktop` (uid 1000) if the base has none, /opt/brokk/entry.sh
# and /opt/brokk/bin/brokk-sandbox.
#
# Unconfirmed until C4 and the first build: that the base runs under Kata on
# the sandbox node's low-power CPU; that Playwright's Chromium starts headed under XFCE (and with
# Chromium's own sandbox inside the container); that x11vnc with -localhost
# and websockify work as in C4's example; the base image's user.

ARG BASE_IMAGE=docker.io/opensandbox/desktop:latest@sha256:06b5401f8c9e3fd713511e05694a132c786ea051ce73994944d762aa7938256d

FROM ${BASE_IMAGE}

USER root
SHELL ["/bin/bash", "-o", "pipefail", "-c"]
ENV DEBIAN_FRONTEND=noninteractive

# Node 26.13.1, linux-x64, from nodejs.org/dist/v26.13.1/SHASUMS256.txt.
ARG NODE_VERSION=26.13.1
ARG NODE_SHA256=5c063e46bab0fbc1c17cc445d7ff129cbdcd0471be6ed83b6ab864f8143bc864
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates curl xz-utils libatomic1 \
    && rm -rf /var/lib/apt/lists/* \
    && curl -fsSLo /tmp/node.tar.xz "https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-x64.tar.xz" \
    && echo "${NODE_SHA256}  /tmp/node.tar.xz" | sha256sum -c - \
    && tar -xJf /tmp/node.tar.xz -C /usr/local --strip-components=1 --no-same-owner \
      --exclude='*/CHANGELOG.md' --exclude='*/README.md' --exclude='*/LICENSE' \
    && rm /tmp/node.tar.xz \
    && node --version

# User desktop, uid and gid 1000, as in the pod image, so files on a bot's
# volume keep one owner whichever backend runs it. The base has `desktop` at
# 999 (owning only its home); it is moved to 1000. If the base has none, it
# is made.
RUN if getent passwd 1000 >/dev/null && [ "$(getent passwd 1000 | cut -d: -f1)" != desktop ]; then \
      echo "uid 1000 is taken by $(getent passwd 1000 | cut -d: -f1); expected desktop" >&2; exit 1; \
    fi \
    && if id -u desktop >/dev/null 2>&1; then \
      old_uid="$(id -u desktop)"; old_gid="$(id -g desktop)"; \
      groupmod --gid 1000 desktop; \
      usermod --uid 1000 --gid 1000 desktop; \
      find / -xdev \( -uid "$old_uid" -o -gid "$old_gid" \) -not -path '/proc/*' \
        -exec chown -h desktop:desktop {} +; \
    else \
      useradd --create-home --uid 1000 --shell /bin/bash desktop; \
    fi \
    && test "$(id -u desktop)" = 1000 && test "$(id -g desktop)" = 1000

# The helper and its one package.
WORKDIR /opt/brokk/helper
COPY helper/package.json helper/package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force

# Playwright's Chromium for 1.65.1 and its system packages, where every user
# can read it. /opt/brokk/bin/chromium points at the headed build.
ENV PLAYWRIGHT_BROWSERS_PATH=/opt/brokk/ms-playwright
RUN npx --yes playwright@1.65.1 install --with-deps chromium \
    && rm -rf /var/lib/apt/lists/* /root/.npm \
    && mkdir -p /opt/brokk/bin \
    && chrome="$(find /opt/brokk/ms-playwright -path '*/chrome-linux*/chrome' -type f | head -n 1)" \
    && test -n "$chrome" \
    && ln -s "$chrome" /opt/brokk/bin/chromium \
    && chmod -R a+rX /opt/brokk/ms-playwright

# Everything entry.sh starts must be there.
RUN for c in Xvfb startxfce4 dbus-launch x11vnc websockify runuser timeout bash; do \
      command -v "$c" >/dev/null || { echo "missing: $c" >&2; exit 1; }; \
    done

COPY helper/brokk-sandbox.mjs helper/split-proxy.mjs ./
COPY --chmod=0755 brokk-sandbox /opt/brokk/bin/brokk-sandbox
COPY --chmod=0755 entry.sh /opt/brokk/entry.sh
RUN node --check /opt/brokk/helper/brokk-sandbox.mjs \
    && node --check /opt/brokk/helper/split-proxy.mjs

ENV PATH=/opt/brokk/bin:$PATH
WORKDIR /home/desktop
# OpenSandbox's create call names the same entrypoint
# (opensandbox-backend.ts); it runs as root so it can hand the volume's
# folders to `desktop` and start everything as `desktop`.
ENTRYPOINT ["/opt/brokk/entry.sh"]
