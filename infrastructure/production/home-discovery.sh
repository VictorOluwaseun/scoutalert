#!/bin/sh
set -eu
umask 077

release="$HOME/.local/share/scoutalert/worker/current"
owner=$(/usr/bin/id -un)
cd "$release/app"

# Keep the worker paused across a power loss during a scheduler handoff.
while [ -e "$HOME/.config/scoutalert/discovery-paused" ]; do
  sleep 10
done

# PM2 can start before networking. Wait here while the independent timer repairs the routes.
probe="$HOME/.local/share/scoutalert/worker/check-connections.cjs"
if [ -f "$probe" ]; then
  until /usr/bin/timeout -k 3s 25s "$release/bin/node" "$probe"; do
    sleep 20
  done
fi

# PM2 saves the launcher without the worker's private settings.
exec /usr/bin/env -i \
  HOME="$HOME" USER="$owner" LOGNAME="$owner" LANG=C.UTF-8 \
  XDG_RUNTIME_DIR="/run/user/$(/usr/bin/id -u)" \
  NODE_ENV=production PATH="$release/bin:/usr/local/bin:/usr/bin:/bin" \
  /usr/bin/setpriv --no-new-privs "$release/bin/node" \
  --env-file="$HOME/.config/scoutalert/worker.env" dist/main.js
