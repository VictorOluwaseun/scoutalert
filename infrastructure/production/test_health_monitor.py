"""Failure-injection tests for persistent monitoring, recovery safety, and deployment coordination."""

import fcntl
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

DIRECTORY = Path(__file__).parent
SPEC = importlib.util.spec_from_file_location("health_monitor", DIRECTORY / "health-monitor.py")
monitor = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(monitor)
REGISTRY = "109837541388.dkr.ecr.eu-north-1.amazonaws.com/scoutalert"


class HealthMonitorTests(unittest.TestCase):
    """Exercise real state persistence and image replacement with isolated host-command doubles."""

    def setUp(self):
        """Prepare a healthy predecessor, current release, and controllable container observations."""
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.release = self.root / "releases" / "current"
        self.release.mkdir(parents=True)
        self.images = {name: f"{REGISTRY}/{name}@sha256:{'a' * 64}" for name in monitor.IMAGE_KEYS}
        self.previous = {name: f"{REGISTRY}/{name}@sha256:{'b' * 64}" for name in monitor.IMAGE_KEYS}
        (self.root / ".env").write_text("SCOUTALERT_HOST=scoutalert.app\nKEEP_SETTING=preserved\n")
        monitor.replace_images(self.root, self.images)
        self.state = {
            "release": str(self.release), "images": self.images, "previous_images": self.previous,
            "worker_expected": True, "activated_at": 0, "failures": 0,
            "rollback_attempted": False, "status": "healthy", "restart_counts": {"api": 0, "web": 0, "worker": 0},
        }
        monitor.save_state(self.root, self.state)
        self.snapshot = {
            name: {"service": name, "running": True, "restarting": False, "health": "healthy",
                   "image": self.images.get(name, "infrastructure"), "restarts": 0}
            for name in ("api", "web", "worker", "caddy", "postgres", "redis", "temporal")
        }
        self.now = 1000
        self.unhealthy = False
        self.recovery_unhealthy = False
        self.operations = []
        patches = (
            patch.object(monitor.time, "time", side_effect=lambda: self.now),
            patch.object(monitor.time, "sleep"),
            patch.object(monitor, "containers", side_effect=lambda root: self.snapshot),
            patch.object(monitor, "dependencies_healthy", return_value=True),
            patch.object(monitor, "application_failures", side_effect=self.failures),
            patch.object(monitor, "compose", side_effect=self.compose),
            patch.object(monitor, "command", return_value="image-id"),
        )
        self.mocks = [item.start() for item in patches]
        for item in patches:
            self.addCleanup(item.stop)

    def failures(self, root, snapshot, worker_expected, previous_restarts=None):
        """Fail the new application only, unless recovery failure is explicitly injected."""
        current = monitor.image_settings(monitor.read_environment(root / ".env"))
        failed = self.unhealthy and (current == self.images or self.recovery_unhealthy)
        return ["web", "https"] if failed else []

    def compose(self, root, *arguments, **options):
        """Record mutations and make container image references follow a successful Compose up."""
        self.operations.append(arguments)
        if arguments[0] != "up":
            return ""
        images = monitor.image_settings(monitor.read_environment(root / ".env"))
        for name in monitor.IMAGE_KEYS:
            self.snapshot[name]["image"] = images[name]
        return ""

    def tick(self):
        """Advance one minute and run the real decision/recovery logic."""
        self.now += 60
        monitor.check(self.root)
        return monitor.read_state(self.root)

    def test_vicmac_blocks_recovery_with_stale_cloud_worker_state(self):
        """A pre-move monitor state must never resurrect a worker on AWS."""
        (self.root / "temporal-on-vicmac").touch()
        self.unhealthy = True
        for _ in range(4):
            state = self.tick()
        self.assertEqual(state["failures"], 0)
        self.assertEqual(self.operations, [])

    def test_three_failures_restore_previous_images_once(self):
        """A persistent regression recovers once, retains settings, and cannot cascade to older releases."""
        self.unhealthy = True
        self.assertEqual(self.tick()["failures"], 1)
        self.assertEqual(self.tick()["failures"], 2)
        self.assertEqual(self.operations, [])
        state = self.tick()
        self.assertEqual(state["status"], "rolled_back")
        self.assertTrue(state["rollback_attempted"])
        self.assertEqual(monitor.image_settings(monitor.read_environment(self.root / ".env")), self.previous)
        self.assertIn("KEEP_SETTING=preserved", (self.root / ".env").read_text())
        self.assertEqual((self.root / "current-release").read_text().strip(), state["recovered_release"])
        self.assertTrue(all("--no-deps" in operation for operation in self.operations if "up" in operation))
        self.assertFalse(any("migrate" in operation or "down" in operation for operation in self.operations))
        count = len(self.operations)
        self.recovery_unhealthy = True
        for _ in range(4):
            self.tick()
        self.assertEqual(len(self.operations), count)

    def test_transient_failure_and_long_gap_reset_counter(self):
        """Recovery requires consecutive unhealthy samples, not sporadic failures."""
        self.unhealthy = True
        self.tick()
        self.unhealthy = False
        self.assertEqual(self.tick()["failures"], 0)
        self.unhealthy = True
        self.tick()
        self.now += 300
        self.assertEqual(self.tick()["failures"], 1)
        self.assertEqual(self.operations, [])

    def test_grace_period_and_pause_do_not_count_failures(self):
        """Startup and intentional maintenance never initiate image recovery."""
        self.unhealthy = True
        self.state["activated_at"] = self.now
        monitor.save_state(self.root, self.state)
        self.assertEqual(self.tick()["failures"], 0)
        (self.root / "monitor-paused").touch()
        self.state["failures"] = 2
        monitor.save_state(self.root, self.state)
        self.now += 500
        self.assertEqual(self.tick()["failures"], 0)
        self.assertEqual(self.operations, [])

    def test_dependency_outage_breaks_failure_sequence(self):
        """Database/Redis/Temporal failures cannot trigger an application rollback."""
        self.unhealthy = True
        self.tick()
        self.mocks[3].return_value = False
        state = self.tick()
        self.assertEqual(state["status"], "dependency_unhealthy")
        self.assertEqual(state["failures"], 0)
        self.assertEqual(self.operations, [])

    def test_docker_probe_error_does_not_authorize_rollback(self):
        """A monitoring failure must not be counted as an application regression."""
        self.unhealthy = True
        self.tick()
        self.mocks[2].side_effect = RuntimeError("Docker unavailable")
        state = self.tick()
        self.assertEqual(state["status"], "probe_error")
        self.assertEqual(state["failures"], 0)
        self.assertEqual(self.operations, [])

    def test_manual_env_or_container_replacement_blocks_recovery(self):
        """An operator's unregistered image change must not be overwritten."""
        self.unhealthy = True
        self.snapshot["web"]["image"] = self.previous["web"]
        self.assertEqual(self.tick()["status"], "manual_change")
        self.snapshot["web"]["image"] = self.images["web"]
        monitor.replace_images(self.root, self.previous)
        self.assertEqual(self.tick()["status"], "manual_change")
        self.assertEqual(self.operations, [])

    def test_no_predecessor_means_no_rollback(self):
        """Missing release history is reported without guessing a recovery target."""
        self.unhealthy = True
        self.state["previous_images"] = None
        monitor.save_state(self.root, self.state)
        for _ in range(4):
            self.tick()
        self.assertEqual(self.operations, [])

    def test_failed_recovery_is_latched_before_mutation(self):
        """A failed recovery cannot retry indefinitely, even after a monitor restart."""
        self.unhealthy = True
        self.recovery_unhealthy = True
        for _ in range(3):
            state = self.tick()
        self.assertEqual(state["status"], "rollback_failed")
        self.assertTrue(state["rollback_attempted"])
        count = len(self.operations)
        self.tick()
        self.assertEqual(len(self.operations), count)

    def test_missing_recovery_image_leaves_running_services_untouched(self):
        """Verify retained images before stopping services; a missing image requires intervention."""
        self.unhealthy = True
        self.mocks[6].side_effect = RuntimeError("Image removed")
        for _ in range(3):
            state = self.tick()
        self.assertEqual(state["status"], "rollback_failed")
        self.assertEqual(self.operations, [])
        self.assertEqual(monitor.image_settings(monitor.read_environment(self.root / ".env")), self.images)

    def test_paused_worker_is_not_started_by_recovery(self):
        """Respect the worker state captured by the deployment."""
        self.unhealthy = True
        self.state["worker_expected"] = False
        monitor.save_state(self.root, self.state)
        for _ in range(3):
            self.tick()
        self.assertFalse(any("worker" in operation for operation in self.operations))

    def test_interrupted_recovery_never_retries(self):
        """The pre-mutation recovery latch survives termination or machine reboot."""
        self.state.update(status="rolling_back", rollback_attempted=True)
        monitor.save_state(self.root, self.state)
        self.unhealthy = True
        self.tick()
        self.assertEqual(self.operations, [])

    def test_next_deployment_captures_working_predecessor_and_rearms(self):
        """A healthy recovered release can be the predecessor of the next successful deployment."""
        self.unhealthy = True
        for _ in range(3):
            self.tick()
        next_release = self.root / "releases" / "next"
        next_release.mkdir()
        monitor.prepare(self.root, next_release, True)
        monitor.replace_images(self.root, self.images)
        self.compose(self.root, "up", "api", "web", "worker")
        monitor.activate(self.root, next_release, True)
        state = monitor.read_state(self.root)
        self.assertEqual(state["previous_images"], self.previous)
        self.assertFalse(state["rollback_attempted"])
        self.assertEqual(state["status"], "grace")

    def test_unhealthy_release_is_not_promoted_to_working_predecessor(self):
        """Deploying a fix over a broken release retains the last known working target."""
        self.unhealthy = True
        monitor.prepare(self.root, self.release, True)
        saved = json.loads((self.release / "monitor-previous.json").read_text())
        self.assertEqual(saved["images"], self.previous)

    def test_deployment_lock_excludes_monitor_process(self):
        """The actual OS lock prevents a timer process racing an active deployment."""
        with (self.root / "deploy.lock").open("a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            result = subprocess.run(
                [sys.executable, str(DIRECTORY / "health-monitor.py"), "check"],
                env={**os.environ, "SCOUTALERT_DEPLOY_DIR": str(self.root)},
                capture_output=True, text=True, timeout=5,
            )
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("skipping", result.stdout)
        self.assertEqual(monitor.read_state(self.root)["failures"], 0)


class HealthProbeTests(unittest.TestCase):
    """Verify the actual probes independently of the recovery-policy fixtures."""

    def test_vicmac_requires_cloud_scheduler_and_worker_to_remain_stopped(self):
        """Only the two application stores should be probed on the AWS host."""
        with tempfile.TemporaryDirectory() as directory, patch.object(monitor, "compose") as compose:
            root = Path(directory)
            (root / "temporal-on-vicmac").touch()
            snapshot = {name: {"running": True, "health": "healthy"} for name in ("postgres", "redis")}
            self.assertTrue(monitor.dependencies_healthy(root, snapshot))
            for name in ("worker", "temporal"):
                self.assertFalse(monitor.dependencies_healthy(root, {**snapshot, name: {"running": True}}))
            snapshot["redis"]["health"] = "unhealthy"
            self.assertFalse(monitor.dependencies_healthy(root, snapshot))
            compose.assert_not_called()

    def test_docker_health_and_worker_restarts_are_detected(self):
        """A merely running API is insufficient; a restarting worker is unhealthy too."""
        with tempfile.TemporaryDirectory() as directory, patch.object(monitor, "command", return_value=""):
            root = Path(directory)
            (root / ".env").write_text("SCOUTALERT_HOST=scoutalert.app\n")
            snapshot = {name: {"running": True, "restarting": False, "health": "healthy", "restarts": 0}
                        for name in ("api", "web", "worker", "caddy")}
            snapshot["api"]["health"] = "unhealthy"
            snapshot["worker"]["restarts"] = 2
            snapshot["web"]["restarts"] = 2
            before = {"worker": 1, "web": 1}
            self.assertEqual(monitor.application_failures(root, snapshot, True, before), ["api", "web_restart", "worker_restart"])
            self.assertEqual(monitor.application_failures(root, snapshot, False, before), ["api", "web_restart"])

    def test_https_failure_is_counted_without_exposing_response(self):
        """Even healthy containers require a successful bounded HTTPS user-route response."""
        with tempfile.TemporaryDirectory() as directory, patch.object(monitor, "command", side_effect=RuntimeError("curl failed")):
            root = Path(directory)
            (root / ".env").write_text("SCOUTALERT_HOST=scoutalert.app\n")
            self.assertIn("https", monitor.application_failures(root, {}, False))


if __name__ == "__main__":
    unittest.main()
