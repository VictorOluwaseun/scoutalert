#!/bin/bash
# Install the host watchdog without restarting application or data containers.
# deploy.sh holds the shared deployment lock while running this installer.
set -euo pipefail
release_dir=$(cd "$(dirname "$0")" && pwd)
deployment_root=${SCOUTALERT_DEPLOY_DIR:-/opt/scoutalert}
unit_dir=${SCOUTALERT_SYSTEMD_DIR:-/etc/systemd/system}
install -m 0600 "$release_dir/health-monitor.py" "$deployment_root/health-monitor.py.next"
mv "$deployment_root/health-monitor.py.next" "$deployment_root/health-monitor.py"
install -m 0644 "$release_dir/scoutalert-health.service" "$unit_dir/scoutalert-health.service"
install -m 0644 "$release_dir/scoutalert-health.timer" "$unit_dir/scoutalert-health.timer"
systemctl daemon-reload
systemctl enable --now scoutalert-health.timer
