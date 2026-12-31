"""Host-level health supervision and one-shot image recovery; never reverses migrations.

The systemd timer uses the same flock as deploy.sh. Deployment lifecycle commands
are invoked by deploy.sh while it already owns that lock. Only image references,
health observations, and release paths are persisted; runtime secrets stay untouched.
"""

import fcntl
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import time

IMAGE_KEYS = {service: f"SCOUTALERT_{service.upper()}_IMAGE" for service in ("api", "web", "worker")}
FAILURE_LIMIT = 3
GRACE_SECONDS = 180
STATE_FILE = "health-monitor-state.json"
INSPECT_FORMAT = (
    '{"service":{{json (index .Config.Labels "com.docker.compose.service")}},'
    '"image":{{json .Config.Image}},"running":{{.State.Running}},'
    '"restarting":{{.State.Restarting}},"restarts":{{.RestartCount}},'
    '"health":{{if .State.Health}}{{json .State.Health.Status}}{{else}}"none"{{end}}}'
)


def command(arguments, timeout=30):
    """Execute a bounded host command without leaking raw subprocess output on errors."""
    result = subprocess.run(arguments, capture_output=True, text=True, timeout=timeout)
    if result.returncode:
        raise RuntimeError(f"{arguments[0]} failed (exit {result.returncode})")
    return result.stdout


def compose(root, *arguments, timeout=30):
    """Use the existing production Compose file and host env without altering data services."""
    return command([
        "docker", "compose", "--project-directory", str(root), "-f", str(root / "compose.yaml"),
        "--profile", "app", "--profile", "worker", *arguments,
    ], timeout=timeout)


def atomic_write(path, contents):
    """Durably replace owner-only state before any recovery mutation can begin."""
    temporary = path.with_name(path.name + ".tmp")
    with temporary.open("w") as output:
        os.chmod(temporary, 0o600)
        output.write(contents)
        output.flush()
        os.fsync(output.fileno())
    os.replace(temporary, path)
    descriptor = os.open(path.parent, os.O_RDONLY)
    try:
        os.fsync(descriptor)
    finally:
        os.close(descriptor)


def save_state(root, state):
    """Atomically persist the failure counter and the recovery latch."""
    atomic_write(root / STATE_FILE, json.dumps(state, indent=2) + "\n")


def read_state(root):
    """Load an existing monitor state; a missing state never authorizes rollback."""
    path = root / STATE_FILE
    return json.loads(path.read_text()) if path.exists() else None


def read_environment(path):
    """Read the simple host-managed env format without evaluating shell expressions."""
    return dict(line.split("=", 1) for line in path.read_text().splitlines()
                if "=" in line and not line.lstrip().startswith("#"))


def image_settings(environment):
    """Accept only this account's ECR application images, including retained immutable tags."""
    images = {service: environment[key] for service, key in IMAGE_KEYS.items()}
    for service, reference in images.items():
        pattern = (rf"109837541388\.dkr\.ecr\.eu-north-1\.amazonaws\.com/scoutalert/{service}"
                   r"(?:@sha256:[0-9a-f]{64}|:[A-Za-z0-9_][A-Za-z0-9_.-]{0,127})")
        if not re.fullmatch(pattern, reference):
            raise ValueError(f"Invalid {service} image reference")
    return images


def containers(root):
    """Inspect only lifecycle metadata; do not read container environment secrets or logs."""
    identifiers = compose(root, "ps", "--all", "--quiet").split()
    if not identifiers:
        return {}
    output = command(["docker", "inspect", "--format", INSPECT_FORMAT, *identifiers])
    return {item["service"]: item for item in map(json.loads, output.splitlines())}


def service_healthy(snapshot, service, require_health=False):
    """Require a running, non-restarting container and its configured Docker health check."""
    item = snapshot.get(service, {})
    expected = ("healthy",) if require_health else ("healthy", "none")
    return bool(item.get("running") and not item.get("restarting") and item.get("health") in expected)


def dependencies_healthy(root, snapshot):
    """Suppress application rollback for data-service or Temporal outages."""
    if not all(service_healthy(snapshot, name, True) for name in ("postgres", "redis")):
        return False
    if (root / "temporal-on-vicmac").exists():
        return not any(snapshot.get(name, {}).get("running") for name in ("temporal", "worker"))
    if not service_healthy(snapshot, "temporal"):
        return False
    try:
        compose(root, "run", "--rm", "--no-deps", "temporal-admin", "--command-timeout", "5s",
                "operator", "cluster", "health", timeout=25)
    except (RuntimeError, subprocess.TimeoutExpired):
        return False
    return True


def application_failures(root, snapshot, worker_expected, previous_restarts=None):
    """Probe API/web health, local HTTPS, worker liveness, and repeated application restarts."""
    failures = [name for name in ("api", "web") if not service_healthy(snapshot, name, True)]
    if not service_healthy(snapshot, "caddy"):
        failures.append("caddy")
    if worker_expected and not service_healthy(snapshot, "worker"):
        failures.append("worker")
    before = previous_restarts or {}
    for name, count in restart_counts(snapshot, worker_expected).items():
        if count > before.get(name, count):
            failures.append(f"{name}_restart")
    host = read_environment(root / ".env").get("SCOUTALERT_HOST", "scoutalert.app")
    if not re.fullmatch(r"[A-Za-z0-9.-]+", host):
        raise ValueError("Invalid production hostname")
    try:
        command([
            "curl", "--fail", "--silent", "--show-error", "--location", "--max-redirs", "5",
            "--connect-timeout", "5", "--max-time", "15", "--resolve", f"{host}:443:127.0.0.1",
            "--output", "/dev/null", f"https://{host}/onboarding",
        ], timeout=20)
    except (RuntimeError, subprocess.TimeoutExpired):
        failures.append("https")
    return failures


def restart_counts(snapshot, worker_expected):
    """Track supervised application restarts so crash loops between probes are visible."""
    services = ("api", "web", "worker") if worker_expected else ("api", "web")
    return {name: snapshot.get(name, {}).get("restarts", 0) for name in services}


def images_match(snapshot, images, worker_expected):
    """Refuse recovery over a manual container replacement; stopped/missing containers can be recovered."""
    services = ("api", "web", "worker") if worker_expected else ("api", "web")
    return all(service not in snapshot or snapshot[service].get("image") == images[service] for service in services)


def prepare(root, release, worker_expected):
    """Capture a verified working predecessor before a deployment changes application containers.

    Called under deploy.sh's lock. An unhealthy current release is never promoted
    to a recovery target; a previously recorded fallback is retained instead.
    """
    images = image_settings(read_environment(root / ".env"))
    snapshot = containers(root)
    healthy = (images_match(snapshot, images, worker_expected)
               and dependencies_healthy(root, snapshot)
               and not application_failures(root, snapshot, worker_expected))
    existing = read_state(root) or {}
    fallback = existing.get("previous_images") if existing.get("images") == images else None
    previous = images if healthy else fallback
    atomic_write(release / "monitor-previous.json", json.dumps({"images": previous}) + "\n")
    print("Recovery target prepared." if previous else "No verified recovery target available.")


def activate(root, release, worker_expected):
    """Arm monitoring after deployment health checks, with a fresh startup grace period."""
    images = image_settings(read_environment(root / ".env"))
    snapshot = containers(root)
    if not images_match(snapshot, images, worker_expected):
        raise RuntimeError("Deployed containers do not match release images")
    previous = json.loads((release / "monitor-previous.json").read_text())["images"]
    # Rerunning the same images must not replace a useful predecessor with itself.
    existing = read_state(root) or {}
    if previous == images:
        previous = existing.get("previous_images")
    if previous == images:
        previous = None
    state = {
        "release": str(release), "images": images, "previous_images": previous,
        "worker_expected": worker_expected, "activated_at": time.time(), "failures": 0,
        "rollback_attempted": False, "status": "grace",
        "restart_counts": restart_counts(snapshot, worker_expected),
    }
    save_state(root, state)


def replace_images(root, images):
    """Restore only application references, preserving current host settings and all runtime secrets."""
    image_settings({IMAGE_KEYS[name]: value for name, value in images.items()})
    lines = [line for line in (root / ".env").read_text().splitlines()
             if line.split("=", 1)[0] not in IMAGE_KEYS.values()]
    lines.extend(f"{IMAGE_KEYS[name]}={value}" for name, value in images.items())
    atomic_write(root / ".env", "\n".join(lines) + "\n")


def rollback(root, state):
    """Attempt a single durable image rollback; latch before mutation so crashes cannot cause loops."""
    state.update(rollback_attempted=True, status="rolling_back", rollback_at=time.time())
    save_state(root, state)
    try:
        images = state["previous_images"]
        for reference in images.values():
            command(["docker", "image", "inspect", reference, "--format", "{{.Id}}"])
        if state["worker_expected"]:
            compose(root, "stop", "worker", timeout=90)
        replace_images(root, images)
        compose(root, "up", "-d", "--no-deps", "--wait", "--wait-timeout", "180", "api", "web", "caddy", timeout=210)
        if state["worker_expected"]:
            compose(root, "up", "-d", "--no-deps", "--wait", "--wait-timeout", "120", "worker", timeout=150)
        # Recheck after startup so an immediately crashing worker cannot count as recovery.
        started = restart_counts(containers(root), state["worker_expected"])
        time.sleep(20)
        snapshot = containers(root)
        problems = application_failures(root, snapshot, state["worker_expected"], started)
        if not images_match(snapshot, images, state["worker_expected"]) or problems:
            raise RuntimeError("Recovery health checks failed")
        recovery = root / "releases" / f"recovered-{Path(state['release']).name}"
        recovery.mkdir(parents=True, exist_ok=True)
        atomic_write(recovery / "images.env", "".join(f"{IMAGE_KEYS[name]}={value}\n" for name, value in images.items()))
        atomic_write(root / "current-release", str(recovery) + "\n")
        state.update(images=images, status="rolled_back", failures=0,
                     recovered_release=str(recovery), recovered_at=time.time(),
                     restart_counts=restart_counts(snapshot, state["worker_expected"]))
        print("AUTOMATIC ROLLBACK SUCCEEDED: previous application images are healthy.")
    except (RuntimeError, OSError, ValueError, subprocess.TimeoutExpired):
        state["status"] = "rollback_failed"
        print("AUTOMATIC ROLLBACK FAILED: manual intervention required; no automatic retry.")
    save_state(root, state)


def check(root):
    """Evaluate one timer tick under the deployment lock, persisting consecutive-failure state."""
    state = read_state(root)
    if not state:
        return
    cloud_worker_conflict = state["worker_expected"] and (root / "temporal-on-vicmac").exists()
    if cloud_worker_conflict or (root / "monitor-paused").exists():
        state.update(failures=0, last_check=time.time())
        save_state(root, state)
        return
    if state["status"] in ("rolling_back", "rollback_failed"):
        print(f"Recovery latch active: {state['status']}; a new deployment rearms monitoring.")
        return
    now = time.time()
    if now - state["activated_at"] < GRACE_SECONDS:
        return
    try:
        snapshot = containers(root)
    except (RuntimeError, subprocess.TimeoutExpired):
        state.update(status="probe_error", failures=0, last_check=now)
        save_state(root, state)
        print("Container inspection unavailable; rollback suppressed.")
        return
    current = image_settings(read_environment(root / ".env"))
    if current != state["images"] or not images_match(snapshot, current, state["worker_expected"]):
        state.update(status="manual_change", failures=0)
        save_state(root, state)
        print("Image settings changed outside the registered release; rollback suppressed.")
        return
    if not dependencies_healthy(root, snapshot):
        state.update(status="dependency_unhealthy", failures=0, last_check=now)
        save_state(root, state)
        print("Data-service health check failed; application rollback suppressed.")
        return
    failures = application_failures(root, snapshot, state["worker_expected"], state.get("restart_counts"))
    # A long interruption breaks consecutive sampling (for example, host reboot or maintenance).
    count = state["failures"] if now - state.get("last_check", now) < 180 else 0
    state.update(failures=count + 1 if failures else 0, last_check=now,
                 status="unhealthy" if failures else "healthy", failed_checks=failures,
                 restart_counts=restart_counts(snapshot, state["worker_expected"]))
    save_state(root, state)
    print(f"Health: {state['status']}; consecutive failures: {state['failures']}.")
    if state["failures"] < FAILURE_LIMIT:
        return
    if state["rollback_attempted"]:
        print("Previous recovery attempt already consumed; manual intervention required.")
        return
    if not state.get("previous_images"):
        print("No verified predecessor; automatic recovery unavailable.")
        return
    rollback(root, state)


def main():
    """Run timer checks with a nonblocking lock or lifecycle hooks under deploy.sh's existing lock."""
    os.umask(0o077)
    root = Path(os.environ.get("SCOUTALERT_DEPLOY_DIR", "/opt/scoutalert")).resolve()
    operation = sys.argv[1]
    if operation in ("prepare", "activate"):
        release = Path(sys.argv[2]).resolve()
        if release.parent != root / "releases":
            raise ValueError("Release must be inside the production releases directory")
        {"prepare": prepare, "activate": activate}[operation](root, release, sys.argv[3] == "true")
        return
    if operation not in ("check", "probe"):
        raise ValueError("Expected prepare, activate, check, or probe")
    with (root / "deploy.lock").open("a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            print("Deployment or recovery is running; skipping this health check.")
            return
        if operation == "check":
            check(root)
            return
        snapshot = containers(root)
        worker_expected = bool(snapshot.get("worker", {}).get("running"))
        failures = application_failures(root, snapshot, worker_expected)
        if not dependencies_healthy(root, snapshot) or failures:
            raise RuntimeError("Read-only health probe failed")
        print("Read-only health probe passed; no monitoring state or images changed.")


if __name__ == "__main__":
    try:
        main()
    except (RuntimeError, OSError, ValueError, KeyError, subprocess.TimeoutExpired) as error:
        print(f"Health monitor could not complete ({type(error).__name__}); no new rollback authorized.", file=sys.stderr)
        sys.exit(1)
