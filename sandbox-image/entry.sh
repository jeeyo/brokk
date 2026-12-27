#!/bin/bash
# The sandbox's entrypoint (OpenSandbox's create call names it). In order:
# the bot's folders on its volume, the split proxy, the screen (Xvfb, XFCE,
# x11vnc on localhost:5900 with this start's password, websockify on 6080),
# then Chromium on the screen, restarted within 2 seconds whenever it exits
# (the owner may close its window in remote view).
#
# Settings (environment, given by brokk-core at create; never printed):
#   BROKK_INTERNAL_DOMAIN, BROKK_SANDBOX_INTERNAL_PROXY_URL, BROKK_SANDBOX_INTERNAL_PROXY_TOKEN  split proxy
#   BROKK_VNC_PASSWORD                                               the screen
#   BROKK_SCREEN_SIZE                                                e.g. 1280x800x24
#
# Nothing started here writes a page address, a command or a page's text to
# the container's output: every process's output goes to /dev/null.
set -euo pipefail

DATA=/home/desktop/data
SCREEN_SIZE="${BROKK_SCREEN_SIZE:-1280x800x24}"
export DISPLAY=:0

as_desktop() {
  if [ "$(id -u)" = 0 ]; then
    runuser -u desktop -- env HOME=/home/desktop USER=desktop LOGNAME=desktop "$@"
  else
    "$@"
  fi
}

# 1. Folders on the bot's volume.
mkdir -p "$DATA/chromium" "$DATA/files"
if [ "$(id -u)" = 0 ]; then
  chown desktop:desktop "$DATA" "$DATA/chromium" "$DATA/files"
fi

# 2. The shell's proxy settings: everything through the split proxy.
if [ -w /etc/profile.d ]; then
  cat > /etc/profile.d/brokk-proxy.sh <<'PROFILE'
export http_proxy=http://127.0.0.1:3128
export https_proxy=http://127.0.0.1:3128
export HTTP_PROXY=http://127.0.0.1:3128
export HTTPS_PROXY=http://127.0.0.1:3128
export no_proxy=localhost,127.0.0.1
export NO_PROXY=localhost,127.0.0.1
PROFILE
  chmod 0644 /etc/profile.d/brokk-proxy.sh
fi

# 3. The split proxy on 127.0.0.1:3128. It logs nothing.
as_desktop node /opt/brokk/helper/split-proxy.mjs >/dev/null 2>&1 &

# 4. The screen.
as_desktop Xvfb :0 -screen 0 "$SCREEN_SIZE" -nolisten tcp >/dev/null 2>&1 &
for _ in $(seq 1 50); do
  [ -e /tmp/.X11-unix/X0 ] && break
  sleep 0.1
done
as_desktop dbus-launch startxfce4 >/dev/null 2>&1 &

# The VNC password, in a file only `desktop` can read. VNC's own
# authentication uses the first 8 characters, as noVNC sends them.
VNC_DIR=/home/desktop/.vnc
mkdir -p "$VNC_DIR"
x11vnc -storepasswd "${BROKK_VNC_PASSWORD:?BROKK_VNC_PASSWORD is not set}" "$VNC_DIR/passwd" >/dev/null 2>&1
unset BROKK_VNC_PASSWORD
if [ "$(id -u)" = 0 ]; then
  chown -R desktop:desktop "$VNC_DIR"
fi
chmod 0700 "$VNC_DIR"
chmod 0600 "$VNC_DIR/passwd"
as_desktop x11vnc -display :0 -localhost -rfbport 5900 -rfbauth "$VNC_DIR/passwd" \
  -forever -shared -quiet >/dev/null 2>&1 &
# No web directory: the web UI brings its own noVNC.
as_desktop websockify 6080 localhost:5900 >/dev/null 2>&1 &

# 5. Chromium on the screen, its profile on the bot's volume, DevTools on
#    127.0.0.1:9222 only (the helper drives it there).
while true; do
  as_desktop /opt/brokk/bin/chromium \
    --user-data-dir="$DATA/chromium" \
    --remote-debugging-address=127.0.0.1 \
    --remote-debugging-port=9222 \
    --proxy-server=http://127.0.0.1:3128 \
    --disable-dev-shm-usage \
    --no-first-run \
    --no-default-browser-check \
    --start-maximized \
    about:blank >/dev/null 2>&1 || true
  sleep 1
done
