"""Poll the private ScoutAlert release channel and hand over only the existing discovery process."""

import fcntl
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import re
import shutil
import subprocess
import sys
import tarfile
import tempfile
import time

HOME = Path.home()
ROOT = HOME / ".local/share/scoutalert/worker"
CONFIG = HOME / ".config/scoutalert"
RELEASES = ROOT / "releases"
CURRENT = ROOT / "current"
PENDING = ROOT / "pending-update.json"
RECEIPT = ROOT / "worker-receipt.json"
PREFIX = "releases/github/vicmac/"
APP = "scoutalert-discovery"
RELEASE_ID = re.compile(r"[0-9a-f]{40}-[1-9][0-9]{0,19}-[1-9][0-9]{0,5}")
MODULES = ("worker", "core", "adapters", "workflows")


def write_state(path, data):
    """Persist handoff intent before changing a symlink, including across a power outage."""
    temp = path.with_suffix(".next")
    with temp.open("w") as stream:
        json.dump(data, stream)
        stream.flush()
        os.fsync(stream.fileno())
    os.replace(temp, path)
    sync_directory(path.parent)


def sync_directory(directory):
    """Make rename and removal operations durable on the Linux host."""
    descriptor = os.open(directory, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(descriptor)
    finally:
        os.close(descriptor)


def validate(manifest):
    """Never accept commands, paths, bucket names or PM2 targets in the remote manifest."""
    if set(manifest) != {"release", "sha256", "runtime"} or not RELEASE_ID.fullmatch(manifest["release"]):
        raise ValueError("Invalid release identifier")
    for key in ("sha256", "runtime"):
        if not re.fullmatch("[a-f0-9]{64}", manifest[key]):
            raise ValueError("Invalid release checksum")
    return manifest


def object_request(operation, key, file):
    """Use the existing home identity with only scoped downloads and a single receipt upload."""
    arguments = ["aws", "s3api", operation, "--bucket", os.environ["SCOUTALERT_RELEASE_BUCKET"],
                 "--key", PREFIX + key, "--region", os.environ["AWS_REGION"]]
    if operation == "get-object":
        arguments.append(str(file))
    else:
        arguments.extend(["--body", str(file), "--server-side-encryption", "AES256"])
    subprocess.run(arguments, stdout=subprocess.DEVNULL, check=True, timeout=55)


def desired(directory):
    """Read the last release promoted after AWS application health checks."""
    path = directory / "desired.json"
    object_request("get-object", "desired.json", path)
    return validate(json.loads(path.read_text()))


def compiled_paths(app):
    """Resolve workspace symlinks only inside the staged application."""
    locations = {}
    for name in MODULES:
        package = app if name == "worker" else app / "node_modules/@repo" / name
        package = package.resolve(strict=True)
        dist = package / "dist"
        if not package.is_relative_to(app) or dist.is_symlink() or not dist.is_dir():
            raise ValueError("Package outside staging tree")
        locations[name] = dist
    if len(set(locations.values())) != len(MODULES):
        raise ValueError("Overlapping package paths")
    return locations


def inventory(locations):
    """Reject foreign files and links before comparing a cached release to the original bundle."""
    contents = set()
    for dist in locations.values():
        for item in dist.rglob("*"):
            if item.is_symlink() or not (item.is_file() or item.is_dir()):
                raise ValueError("Unexpected compiled file")
            if item.is_file():
                contents.add(item)
    return contents


def unpack(archive, app, verify=False):
    """Replace cloned JS directories without writing to shared inodes, or verify an existing release."""
    locations = compiled_paths(app)
    existing = inventory(locations) if verify else set()
    if not verify:
        for dist in locations.values():
            shutil.rmtree(dist)
    total = 0
    with tarfile.open(archive, "r:gz") as files:
        for index, item in enumerate(files):
            total += item.size
            parts = PurePosixPath(item.name).parts
            if (not item.isfile() or not item.name.endswith(".js") or item.size < 1 or
                    index >= 5000 or total > 64 * 1024 * 1024 or len(parts) < 2 or
                    parts[0] not in locations or ".." in parts or item.name != "/".join(parts)):
                raise ValueError("Invalid worker archive entry")
            dest = locations[parts[0]].joinpath(*parts[1:])
            if verify:
                compare_entry(files, item, dest, existing)
                continue
            dest.parent.mkdir(parents=True, exist_ok=True)
            with files.extractfile(item) as source, dest.open("xb") as target:
                shutil.copyfileobj(source, target)
    if existing:
        raise ValueError("Unexpected files in cached bundle")
    for name, entry in (("worker", "main.js"), ("core", "notifications/public.js"),
                        ("adapters", "database/public.js"), ("workflows", "scouting/public.js")):
        if not (locations[name] / entry).is_file():
            raise ValueError("Incomplete worker archive")


def compare_entry(files, item, dest, remaining):
    """Reject missing, duplicated or changed cached entries before executing any candidate code."""
    if dest not in remaining or dest.stat().st_size != item.size:
        raise ValueError("Cached bundle inventory mismatch")
    with files.extractfile(item) as source:
        if source.read() != dest.read_bytes():
            raise ValueError("Cached bundle contents changed")
    remaining.remove(dest)


def stage(manifest, archive, previous):
    """Reuse the provisioned Node and Linux modules only for the exact verified dependency set."""
    if manifest["runtime"] != (CONFIG / "native-runtime.sha256").read_text().strip():
        raise ValueError("Provision matching native dependencies before updating")
    if archive.stat().st_size > 32 * 1024 * 1024 or hashlib.sha256(archive.read_bytes()).hexdigest() != manifest["sha256"]:
        raise ValueError("Worker archive checksum mismatch")
    target = RELEASES / ("native-" + manifest["sha256"])
    if target.exists():
        if target.is_symlink() or (target / "app").is_symlink() or (target / ".bundle").read_text() != manifest["sha256"]:
            raise ValueError("Unexpected existing release")
        unpack(archive, target / "app", verify=True)
        return target
    with tempfile.TemporaryDirectory(dir=RELEASES) as temp:
        candidate = Path(temp) / "release"
        candidate.mkdir()
        subprocess.run(["cp", "-al", str(previous / "app"), str(previous / "bin"), str(candidate)],
                       check=True, timeout=90)
        unpack(archive, candidate / "app")
        (candidate / ".bundle").write_text(manifest["sha256"])
        candidate.rename(target)
        sync_directory(RELEASES)
    return target


def pm2(*args):
    """Use only the running owner's PM2 daemon. Keep deployment credentials out of PM2."""
    daemon = int((HOME / ".pm2/pm2.pid").read_text())
    node = Path(f"/proc/{daemon}/exe").resolve(strict=True)
    env = {"HOME": str(HOME), "PATH": f"{node.parent}:/usr/local/bin:/usr/bin:/bin", "LANG": "C.UTF-8"}
    return subprocess.run([str(node.parent / "pm2"), *args], capture_output=True, text=True,
                          check=True, env=env, timeout=105).stdout


def worker():
    """Pin the exact process, launcher and PM2 ID. Never operate on another PM2 application."""
    jobs = json.loads(pm2("jlist"))
    rows = [job for job in jobs if job["name"] == APP]
    if (len(rows) != 1 or rows[0]["pm2_env"]["pm_exec_path"] != str(ROOT / "home-discovery.sh")
            or any(job["pm2_env"].get("namespace") == APP for job in jobs)):
        raise RuntimeError("Missing or ambiguous discovery launcher")
    return rows[0]


def probe(directory, mode, *args):
    """Run checks under worker settings with the same privilege boundary and no AWS deployment environment."""
    env = {"HOME": str(HOME), "USER": HOME.name, "LOGNAME": HOME.name, "NODE_ENV": "production",
           "LANG": "C.UTF-8", "XDG_RUNTIME_DIR": f"/run/user/{os.getuid()}",
           "PATH": f"{directory}/bin:/usr/local/bin:/usr/bin:/bin"}
    command = ["/usr/bin/setpriv", "--no-new-privs", str(directory / "bin/node"),
               "--env-file=" + str(CONFIG / "worker.env"), str(ROOT / "verify-worker.cjs"), mode, *map(str, args)]
    result = subprocess.run(command, cwd=directory / "app", env=env, timeout=190 if mode == "ready" else 50)
    if mode == "idle" and result.returncode == 75:
        return False
    result.check_returncode()
    return True


def process_directory(pid):
    """Bind a successful health check to the Linux process running from this release."""
    return Path(f"/proc/{pid}/cwd").resolve(strict=True)


def switch(target, pm_id):
    """Change the stable launcher target atomically and verify the new PID against real Temporal activity."""
    if worker()["pm_id"] != pm_id or target.parent != RELEASES or target.is_symlink() or not target.is_dir():
        raise RuntimeError("Deployment target changed")
    link = ROOT / "current.next"
    link.unlink(missing_ok=True)
    link.symlink_to(target)
    os.replace(link, CURRENT)
    sync_directory(ROOT)
    started = time.time_ns() // 1_000_000
    pm2("restart", APP, "--silent")
    job = worker()
    if job["pm_id"] != pm_id or job["pid"] <= 1 or job["pm2_env"]["status"] != "online":
        raise RuntimeError("Discovery did not restart")
    probe(target, "ready", job["pid"], started)
    if worker()["pid"] != job["pid"] or process_directory(job["pid"]) != target / "app":
        raise RuntimeError("Discovery restarted or ran from the wrong directory")


def finish(manifest, status):
    """Persist the result before acknowledgement so network retries never restart the process twice."""
    write_state(RECEIPT, {**manifest, "status": status})
    PENDING.unlink(missing_ok=True)
    sync_directory(ROOT)


def recover():
    """Restore only the recorded predecessor after a failed or interrupted handoff."""
    state = json.loads(PENDING.read_text())
    manifest = validate(state["manifest"])
    previous = (RELEASES / state["previous"]).resolve(strict=True)
    target = RELEASES / ("native-" + manifest["sha256"])
    if (previous.parent != RELEASES or not CURRENT.is_symlink() or CURRENT.resolve() not in (target, previous)
            or worker()["pm2_env"]["status"] == "stopped"):
        raise RuntimeError("Manual worker change during handoff")
    if state.get("recovering"):
        raise RuntimeError("Recovery already attempted. Inspect the discovery worker before retrying")
    write_state(PENDING, {**state, "recovering": True})
    switch(previous, state["pm_id"])
    finish(manifest, "rolled_back")


def acknowledge():
    """Publish only the release identity, checksums and status, with no app or host secrets."""
    object_request("put-object", "receipt.json", RECEIPT)
    write_state(ROOT / "acknowledged.json", json.loads(RECEIPT.read_text()))


def paused():
    """Honor both long-running maintenance holds and short deployment-only holds."""
    return (CONFIG / "discovery-paused").exists() or (CONFIG / "deployment-paused").exists()


def reconcile(directory):
    """Serialize with local maintenance. Offline hosts catch up to the latest approved release."""
    if paused():
        return
    if PENDING.exists():
        recover()
        acknowledge()
        return
    manifest = desired(directory)
    previous = CURRENT.resolve(strict=True)
    if previous.parent != RELEASES or not CURRENT.is_symlink():
        raise RuntimeError("Unexpected worker installation")
    prior = json.loads(RECEIPT.read_text()) if RECEIPT.exists() else {}
    if all(prior.get(key) == value for key, value in manifest.items()):
        acknowledged = ROOT / "acknowledged.json"
        if not acknowledged.exists() or json.loads(acknowledged.read_text()) != prior:
            acknowledge()
        return
    job = worker()
    if job["pm2_env"]["status"] != "online" or job["pid"] <= 1:
        print("Worker intentionally offline or restarting. Deferring.")
        return
    if manifest["runtime"] != (CONFIG / "native-runtime.sha256").read_text().strip():
        finish(manifest, "runtime_mismatch")
        acknowledge()
        raise ValueError("Provision matching native dependencies before updating")
    if not probe(previous, "idle"):
        print("Search still active. Deferring.")
        return
    archive = directory / "worker.tar.gz"
    object_request("get-object", "bundles/" + manifest["sha256"] + ".tar.gz", archive)
    target = stage(manifest, archive, previous)
    probe(target, "preflight")
    if desired(directory) != manifest or not probe(previous, "idle"):
        print("Newer release or active search. Deferring.")
        return
    if paused() or worker()["pid"] != job["pid"] or CURRENT.resolve() != previous:
        raise RuntimeError("Worker changed during staging")
    if target == previous:
        probe(previous, "ready", job["pid"], time.time_ns() // 1_000_000)
        finish(manifest, "healthy")
        acknowledge()
        return
    write_state(PENDING, {"manifest": manifest, "previous": previous.name, "pm_id": job["pm_id"]})
    try:
        switch(target, job["pm_id"])
    except Exception:
        recover()
        acknowledge()
        raise
    finish(manifest, "healthy")
    acknowledge()


def main():
    """One bounded user-timer tick. Never accept a process name from a caller."""
    os.umask(0o077)
    with (ROOT / "pm2-handoff.lock").open("a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return
        with tempfile.TemporaryDirectory(dir=ROOT) as directory:
            reconcile(Path(directory))


if __name__ == "__main__":
    try:
        main()
    except (ValueError, RuntimeError) as error:
        sys.exit(f"ScoutAlert worker update failed: {error}")
    except Exception as error:
        sys.exit(f"ScoutAlert worker update failed ({type(error).__name__}). Inspect release state.")
