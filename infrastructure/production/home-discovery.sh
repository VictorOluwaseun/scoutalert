#!/bin/sh
set -eu
umask 077

release="$HOME/.local/share/scoutalert/worker/current"
owner=$(/usr/bin/id -un)
cd "$release/app"

# Only the worker reads its private settings. PM2 can save the launcher at boot.
exec /usr/bin/env -i \
  HOME="$HOME" USER="$owner" LOGNAME="$owner" LANG=C.UTF-8 \
  XDG_RUNTIME_DIR="/run/user/$(/usr/bin/id -u)" \
  NODE_ENV=production PATH="$release/bin:/usr/local/bin:/usr/bin:/bin" \
  /usr/bin/setpriv --no-new-privs "$release/bin/node" \
  --env-file="$HOME/.config/scoutalert/worker.env" dist/main.js
