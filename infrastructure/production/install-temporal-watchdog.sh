#!/bin/bash
# Standalone host installation. Never start, create or replace a Docker container.
set -euo pipefail
umask 077
cd "$(dirname "$0")"
destination=/usr/local/lib/scoutalert-temporal-watchdog
unit=scoutalert-temporal-watchdog
case "$(uname -m)" in
  aarch64) arch=arm64; checksum=565ac711945e3e027cb4edcb4e9c7f02a47187fe2c95933b8848983a0ff96a29 ;;
  x86_64) arch=amd64; checksum=8ead5bb481af9ae94f809dca53b1f3eed3e5ffd43d7193eb80cc9a01bc9f21cc ;;
  *) echo 'Unsupported Linux architecture' >&2; exit 1 ;;
esac
staging=$(mktemp -d)
trap 'rm -rf "$staging"' EXIT
if [ -f grpc_health_probe ]; then
  cp grpc_health_probe "$staging/grpc_health_probe"
else
  curl --proto '=https' --proto-redir '=https' -fsSL --max-time 60 \
    "https://github.com/grpc-ecosystem/grpc-health-probe/releases/download/v0.4.65/grpc_health_probe-linux-$arch" \
    -o "$staging/grpc_health_probe"
fi
printf '%s  %s\n' "$checksum" "$staging/grpc_health_probe" | sha256sum -c -
chmod 0700 "$staging/grpc_health_probe"
install -m 0600 temporal_watchdog.py "$staging/temporal_watchdog.py"
exec 9>>/opt/scoutalert/deploy.lock
flock -w 15 9
/usr/bin/python3 -I -B "$staging/temporal_watchdog.py" probe
install -d -m 0755 "$destination"
for file in grpc_health_probe temporal_watchdog.py; do
  install -m 0700 "$staging/$file" "$destination/$file.next"
  mv "$destination/$file.next" "$destination/$file"
done
systemd-analyze verify "$PWD/$unit.service" "$PWD/$unit.timer"
for suffix in service timer; do
  install -m 0644 "$unit.$suffix" "/etc/systemd/system/$unit.$suffix"
done
systemctl daemon-reload
flock -u 9
systemctl enable --now "$unit.timer"
