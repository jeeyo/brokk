#!/bin/bash
# The browser-only pod sandbox's entrypoint (pod.Dockerfile), as user desktop:
# the bot's folders on its volume, the shell's proxy settings, the split
# proxy, then nothing more (the pod stays up until brokk-core deletes it;
# commands arrive through the Kubernetes exec call).
#
# Settings (environment, given by brokk-core; never printed):
#   BROKK_INTERNAL_DOMAIN, BROKK_SANDBOX_INTERNAL_PROXY_URL, BROKK_SANDBOX_INTERNAL_PROXY_TOKEN  split proxy
set -euo pipefail

DATA=/home/desktop/data
mkdir -p "$DATA/files/uploads"

# The split proxy on 127.0.0.1:3128; it logs nothing. The helper gives the
# shell its proxy settings.
node /opt/brokk/helper/split-proxy.mjs >/dev/null 2>&1 &

# Stay up; end cleanly when the pod is deleted.
trap 'exit 0' TERM INT
while true; do sleep 3600 & wait $!; done
