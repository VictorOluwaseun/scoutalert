"""Read-only EC2 gate for the native worker. Sent over SSM from the same production release."""

import json
from pathlib import Path
import subprocess
import sys
import time


def healthy(root, release):
    """Require a post-grace sample for this exact release under home scheduler ownership."""
    expected = str(root / "releases" / release)
    state = json.loads((root / "health-monitor-state.json").read_text())
    if (not (root / "temporal-on-vicmac").is_file() or (root / "monitor-paused").exists()
            or (root / "current-release").read_text().strip() != expected
            or state["release"] != expected or state["worker_expected"] is not False
            or state["rollback_attempted"] is not False):
        raise RuntimeError("AWS release or home ownership changed")
    checked = state.get("last_check", 0)
    return (state["status"] == "healthy" and state["failures"] == 0
            and checked >= state["activated_at"] and 0 <= time.time() - checked < 180)


def acknowledged(bucket, region, manifest):
    """Ignore a missing or older receipt. A negative receipt for this release is final."""
    result = subprocess.run([
        "aws", "s3", "cp", f"s3://{bucket}/releases/github/vicmac/receipt.json", "-",
        "--only-show-errors", "--region", region,
    ], capture_output=True, timeout=45)
    if result.returncode:
        return False
    receipt = json.loads(result.stdout)
    if any(receipt.get(key) != value for key, value in manifest.items()):
        return False
    if receipt.get("status") != "healthy":
        raise RuntimeError("vicmac rejected the release. Inspect the worker update journal.")
    return True


def check(root, mode, bucket, region, manifest):
    """Bound both waits so an offline home host cannot block subsequent releases indefinitely."""
    deadline = time.monotonic() + (360 if mode == "aws" else 960)
    while time.monotonic() < deadline:
        ready = healthy(root, manifest["release"])
        if ready and (mode == "aws" or acknowledged(bucket, region, manifest)):
            return
        time.sleep(15)
    raise TimeoutError("No matching healthy release for " + mode)


if __name__ == "__main__":
    check(Path("/opt/scoutalert"), sys.argv[1], sys.argv[2], sys.argv[3], json.loads(sys.argv[4]))
