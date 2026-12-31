"""Probe Temporal on its own host and recover a hung server under its existing supervisor."""

import fcntl
import ipaddress
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import time
from datetime import datetime, timezone
from typing import NamedTuple


NATIVE = __name__ == "__main__" and sys.argv[1:] in (["home-check"], ["home-probe"])
ROOT = Path.home() / ".local/share/scoutalert/temporal" if NATIVE else Path("/opt/scoutalert")
STATE = ROOT / "watchdog-state.json" if NATIVE else Path("/var/lib/scoutalert-temporal-watchdog/state.json")
PROBE = Path(__file__).with_name("grpc_health_probe")
FAILURES = 3
GRACE = 180
COOLDOWN = 1800
MAX_GAP = 105
INSPECT = (
    '{"id":{{json .Id}},"status":{{json .State.Status}},"started":{{json .State.StartedAt}},'
    '"project":{{json (index .Config.Labels "com.docker.compose.project")}},'
    '"service":{{json (index .Config.Labels "com.docker.compose.service")}},'
    '"address":{{with index .NetworkSettings.Networks "scoutalert_data"}}{{json .IPAddress}}{{else}}null{{end}},'
    # Docker 25 omits Health entirely for services without a built-in health check.
    '"health":{{with index .State "Health"}}{{json .Status}}{{else}}null{{end}}}'
)


class Target(NamedTuple):
    """Pin a check to one service invocation and its private endpoint."""

    identifier: str
    started: str
    address: str

    def age(self, now):
        """systemd uses monotonic microseconds. Docker supplies a UTC timestamp."""
        if self.started.isdecimal():
            return time.monotonic() - int(self.started) / 1_000_000
        start = datetime.strptime(self.started[:19], "%Y-%m-%dT%H:%M:%S").replace(tzinfo=timezone.utc)
        return now - start.timestamp()


def native_target():
    """Only allow recovery of the enabled home service when its private database answers."""
    status = subprocess.run(
        ["systemctl", "--user", "show", "scoutalert-temporal.service",
         "--property=ActiveState,UnitFileState,InvocationID,ExecMainStartTimestampMonotonic"],
        capture_output=True, text=True, check=True, timeout=6,
    )
    unit = dict(line.split("=", 1) for line in status.stdout.splitlines())
    if unit["ActiveState"] != "active" or unit["UnitFileState"] != "enabled":
        return None
    started = unit["ExecMainStartTimestampMonotonic"]
    if int(started) <= 0 or not re.fullmatch("[a-f0-9]{32}", unit["InvocationID"]):
        raise ValueError("Missing Temporal process identity")
    database = subprocess.run(
        [str(ROOT / "pgsql/usr/lib/postgresql/18/bin/pg_isready"), "-q", "-t", "3",
         "-h", str(ROOT / "socket"), "-p", "55432", "-d", "temporal"],
        capture_output=True, timeout=5,
    )
    if database.returncode:
        return None
    return Target(unit["InvocationID"], started, "127.0.0.1")


def inspect_target():
    """Exclude deliberate stops, maintenance and database outages on the selected host."""
    if NATIVE:
        return native_target()
    if (ROOT / "temporal-on-vicmac").exists():
        return None
    result = subprocess.run(
        ["docker", "inspect", "--type", "container", "--format", INSPECT,
         "scoutalert-temporal-1", "scoutalert-postgres-1"],
        capture_output=True, text=True, check=True, timeout=6,
    )
    server, database = map(json.loads, result.stdout.splitlines())
    for item, name in ((server, "temporal"), (database, "postgres")):
        if item["project"] != "scoutalert" or item["service"] != name:
            raise ValueError("Unexpected container identity")
        if item["status"] != "running":
            return None
    if database["health"] != "healthy":
        return None
    address = ipaddress.IPv4Address(server["address"])
    if not address.is_private or address.is_loopback or address.is_unspecified:
        raise ValueError("Unexpected Temporal endpoint")
    if not re.fullmatch("[0-9a-f]{64}", server["id"]):
        raise ValueError("Invalid container ID")
    return Target(server["id"], server["started"], str(address))


def serving(address):
    """Check gRPC health with pinned probe v0.4.65. Ambiguous probe errors cannot authorize restarts."""
    result = subprocess.run(
        [str(PROBE), "-addr=" + address, "-service=temporal.api.workflowservice.v1.WorkflowService",
         "-connect-timeout=3s", "-rpc-timeout=5s"],
        capture_output=True, text=True, timeout=12, env={"NO_PROXY": "*"},
    )
    if result.returncode == 0:
        return True
    if result.returncode == 2 or (result.returncode == 3 and "timeout:" in result.stderr):
        return False
    if result.returncode == 4 and "NOT_SERVING" in result.stderr:
        return False
    raise RuntimeError("Inconclusive health probe")


def persist(state):
    """Write the restart latch durably before issuing a restart command."""
    pending = STATE.with_suffix(".tmp")
    with pending.open("w") as stream:
        json.dump(state, stream)
        stream.flush()
        os.fsync(stream.fileno())
    os.replace(pending, STATE)
    directory = os.open(STATE.parent, os.O_RDONLY)
    try:
        os.fsync(directory)
    finally:
        os.close(directory)


def clear_failures(state):
    """Discard an interrupted streak while preserving restart limits across process changes."""
    if state.pop("streak", None) is not None:
        persist(state)


def healthy(state):
    """Require positive evidence of recovery before another incident can trigger a restart."""
    if "streak" in state or state.get("awaiting_health"):
        state.pop("streak", None)
        state["awaiting_health"] = False
        persist(state)
        print("Temporal recovered. WorkflowService is SERVING.")


def eligible():
    """Respect the existing deployment maintenance marker and deliberate service stops."""
    if (ROOT / "monitor-paused").exists():
        return None
    return inspect_target()


def restart(target):
    """Use the native supervisor or the pinned container ID. Never start a stopped home unit."""
    if NATIVE:
        subprocess.run(
            ["systemctl", "--user", "try-restart", "scoutalert-temporal.service"],
            capture_output=True, check=True, timeout=150,
        )
        return
    subprocess.run(
        ["docker", "restart", "-t", "60", target.identifier],
        capture_output=True, check=True, timeout=90,
    )


def check(state, now):
    """Count adjacent failed timer ticks on the same start, then confirm under the deployment lock."""
    target = eligible()
    if not target:
        clear_failures(state)
        print("Skipped for maintenance, inactive server or unhealthy PostgreSQL.")
        return
    endpoint = target.address + ":7233"
    if serving(endpoint):
        healthy(state)
        return
    if target.age(now) < GRACE or now < state.get("retry_after", 0) or state.get("awaiting_health"):
        clear_failures(state)
        print("Temporal unavailable. Startup grace or restart protection is active.")
        return

    previous = state.get("streak", {})
    same = previous.get("target") == list(target)
    consecutive = same and 0 < now - previous["at"] <= MAX_GAP
    failures = previous["count"] + 1 if consecutive else 1
    print(f"Temporal health check failed ({failures}/{FAILURES}).", flush=True)
    if failures < FAILURES:
        state["streak"] = {"target": list(target), "count": failures, "at": now}
        persist(state)
        return

    if eligible() != target:
        clear_failures(state)
        return
    if serving(endpoint):
        healthy(state)
        return
    if eligible() != target:
        clear_failures(state)
        return

    state.pop("streak", None)
    state.update(retry_after=now + COOLDOWN, awaiting_health=True)
    persist(state)
    print("Confirmed unresponsive Temporal. Restarting the existing service.", flush=True)
    restart(target)
    print("Restart command completed. Waiting for a passing health check.")


def run():
    """Serialize systemd ticks with deploy.sh. Unknown errors invalidate the streak and fail closed."""
    with (ROOT / "deploy.lock").open("rb") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            print("Skipped while deployment or another check is active.")
            return
        state = json.loads(STATE.read_text()) if STATE.exists() else {}
        try:
            check(state, int(time.time()))
        except Exception:
            clear_failures(state)
            raise


def main():
    """Expose an explicitly read-only preflight and a separate supervised check command."""
    if sys.argv[1:] == ["home-probe" if NATIVE else "probe"]:
        target = inspect_target()
        if not target or not serving(target.address + ":7233"):
            raise RuntimeError("Temporal unavailable")
        print("Temporal WorkflowService is SERVING. PostgreSQL is healthy.")
        return
    if sys.argv[1:] != ["home-check" if NATIVE else "check"]:
        raise SystemExit("Expected probe, check, home-probe or home-check")
    run()


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        sys.exit(f"Temporal watchdog failed ({type(error).__name__}). Verify the service and probe.")
