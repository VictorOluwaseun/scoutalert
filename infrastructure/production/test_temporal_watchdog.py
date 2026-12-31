"""Protect the watchdog restart boundary without operating any Docker containers."""

import fcntl
import json
import os
from pathlib import Path
import signal
import socket
import subprocess
import tempfile
import time
import unittest
from unittest.mock import patch

import temporal_watchdog as watchdog


SERVER = watchdog.Target("a" * 64, "2026-01-01T00:00:00.000000000Z", "172.18.0.4")
START = 1800000000


class WatchdogTests(unittest.TestCase):
    """Exercise repeated timer invocations with real persisted state and simulated service metadata."""

    def setUp(self):
        """Replace only host boundaries and give each test a separate deployment lock."""
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        (self.root / "deploy.lock").touch()
        self.state = self.root / "state.json"
        paths = patch.multiple(watchdog, ROOT=self.root, STATE=self.state)
        paths.start()
        self.addCleanup(paths.stop)
        self.inspect = self.substitute("inspect_target", SERVER)
        self.probe = self.substitute("serving", False)
        self.restart = self.substitute("restart", None)

    def substitute(self, name, value):
        """Prevent real Docker calls even if a protection fails."""
        replacement = patch.object(watchdog, name, return_value=value)
        self.addCleanup(replacement.stop)
        return replacement.start()

    def tick(self, *minutes):
        """Drive independent timer checks without waiting for production intervals."""
        for minute in minutes:
            with patch.object(watchdog.time, "time", return_value=START + minute * 60):
                watchdog.run()

    def test_rechecks_then_latches_until_recovered_and_cooled_down(self):
        """A persistent fault cannot cycle the server, even when its ID or PID changes."""
        self.tick(0, 1)
        self.restart.assert_not_called()
        self.tick(2)
        self.restart.assert_called_once_with(SERVER)
        self.assertEqual(self.probe.call_count, 4)
        self.inspect.return_value = SERVER._replace(started="2026-02-01T01:01:01Z")
        self.tick(3, 4, 5)
        self.probe.return_value = True
        self.tick(6)
        self.probe.return_value = False
        self.tick(7, 8, 9)
        self.restart.assert_called_once()
        self.tick(32, 33, 34)
        self.assertEqual(self.restart.call_count, 2)

    def test_restart_timeout_is_latched_before_command(self):
        """Losing the Docker acknowledgement cannot result in another restart during the outage."""
        self.restart.side_effect = subprocess.TimeoutExpired("docker", 90)
        with self.assertRaises(subprocess.TimeoutExpired):
            self.tick(0, 1, 2)
        self.assertTrue(json.loads(self.state.read_text())["awaiting_health"])
        self.tick(33, 34, 35)
        self.restart.assert_called_once()

    def test_transient_failure_and_recovery_at_final_probe(self):
        """Success at either the normal or confirmation probe cancels the entire streak."""
        self.probe.side_effect = [False, True, False, False, False, True, False, False]
        self.tick(0, 1, 2, 3, 4, 5, 6)
        self.restart.assert_not_called()

    def test_skipped_tick_and_changed_start_invalidate_streak(self):
        """Old failures cannot trigger a restart of another process or survive a long sampling gap."""
        self.tick(0, 1, 4, 5)
        self.inspect.return_value = SERVER._replace(started="2026-02-01T00:00:00Z")
        self.tick(6, 7)
        self.inspect.return_value = None
        self.tick(8)
        self.inspect.return_value = SERVER
        self.tick(9, 10)
        self.restart.assert_not_called()

    def test_confirmation_cannot_restart_a_changed_target(self):
        """Recheck identity, database health and maintenance status after a slow probe."""
        self.tick(0, 1)
        self.inspect.side_effect = [SERVER, SERVER, SERVER._replace(identifier="b" * 64)]
        self.tick(2)
        self.restart.assert_not_called()

    def test_deployment_and_pause_and_startup_protect_the_service(self):
        """A paused deployment or fresh process must never spend the restart allowance."""
        with (self.root / "deploy.lock").open("a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            self.tick(0, 1, 2)
        marker = self.root / "monitor-paused"
        marker.touch()
        self.tick(3, 4, 5)
        self.inspect.assert_not_called()
        marker.unlink()
        recent = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(START + 360))
        self.inspect.return_value = SERVER._replace(started=recent)
        self.tick(6, 7, 8, 9, 10)
        self.restart.assert_not_called()

    def test_probe_error_discards_streak(self):
        """A broken health client or failed Docker inspection cannot masquerade as a server freeze."""
        self.tick(0, 1)
        self.probe.side_effect = FileNotFoundError()
        with self.assertRaises(FileNotFoundError):
            self.tick(2)
        self.probe.side_effect = None
        self.tick(3, 4)
        self.restart.assert_not_called()

    def test_read_only_probe_never_arms_or_restarts(self):
        """Installation preflight must not consume a pending failure or mutate the target."""
        self.tick(0, 1)
        previous = self.state.read_bytes()
        with patch.object(watchdog.sys, "argv", ["watchdog", "probe"]):
            with self.assertRaises(RuntimeError):
                watchdog.main()
        self.assertEqual(self.state.read_bytes(), previous)
        self.restart.assert_not_called()


class HostBoundaryTests(unittest.TestCase):
    """Check the exact subprocess contracts without a Docker daemon."""

    def test_native_restart_is_limited_to_enabled_healthy_installation(self):
        """Validate active unit identity, startup grace and the local database gate."""
        properties = ("ActiveState=active\nUnitFileState=enabled\nInvocationID=" + "a" * 32
                      + "\nExecMainStartTimestampMonotonic=3000000\n")
        with patch.object(watchdog, "NATIVE", True), patch.object(subprocess, "run") as command:
            command.return_value.stdout = properties
            command.return_value.returncode = 0
            target = watchdog.inspect_target()
            self.assertEqual(target.address, "127.0.0.1")
            with patch.object(time, "monotonic", return_value=45):
                self.assertEqual(target.age(START), 42)
            watchdog.restart(target)
            self.assertEqual(command.call_args.args[0],
                             ["systemctl", "--user", "try-restart", "scoutalert-temporal.service"])
            command.return_value.returncode = 1
            self.assertIsNone(watchdog.inspect_target())
            command.return_value.returncode = 0
            for key, value in [("active", "inactive"), ("enabled", "disabled")]:
                command.return_value.stdout = properties.replace(key, value)
                self.assertIsNone(watchdog.inspect_target())

    def test_only_healthy_database_and_running_temporal_are_eligible(self):
        """Reject a stopped, paused or restarting container and a database still starting."""
        server = dict(project="scoutalert", service="temporal", status="running", id=SERVER.identifier,
                      started=SERVER.started, address=SERVER.address)
        database = dict(project="scoutalert", service="postgres", status="running", health="healthy")
        for status, health in [("running", "healthy"), ("running", "unhealthy"), ("running", "starting"),
                               ("exited", "healthy"), ("paused", "healthy"), ("restarting", "healthy")]:
            records = [dict(server, status=status), dict(database, health=health)]
            with patch.object(subprocess, "run") as command:
                command.return_value.stdout = "\n".join(map(json.dumps, records))
                expected = SERVER if status == "running" and health == "healthy" else None
                self.assertEqual(watchdog.inspect_target(), expected)

    def test_restart_addresses_exactly_one_pinned_container(self):
        """Use the Docker 25-compatible graceful timeout and the immutable container ID."""
        with patch.object(subprocess, "run") as command:
            watchdog.restart(SERVER)
            self.assertEqual(command.call_args.args[0], ["docker", "restart", "-t", "60", SERVER.identifier])

    def test_health_client_exit_codes(self):
        """Count only a transport failure, deadline or explicit NOT_SERVING response."""
        for code, message, expected in [(0, "", True), (2, "", False), (3, "timeout: health rpc", False),
                                        (4, "NOT_SERVING", False), (1, "", None), (3, "unknown service", None),
                                        (4, "UNKNOWN", None), (-9, "", None)]:
            with self.subTest(code=code, message=message), patch.object(subprocess, "run") as command:
                command.return_value = subprocess.CompletedProcess([], code, stderr=message)
                if expected is None:
                    with self.assertRaises(RuntimeError):
                        watchdog.serving("127.0.0.1:7233")
                    continue
                self.assertEqual(watchdog.serving("127.0.0.1:7233"), expected)


@unittest.skipUnless(os.getenv("TEMPORAL_TEST_CLI") and os.getenv("TEMPORAL_TEST_PROBE"),
                     "Set paths to the local Temporal CLI and pinned gRPC probe for the freeze drill")
class TemporalFreezeDrill(unittest.TestCase):
    """Run an isolated, in-memory Temporal service. Only the test-owned child can be stopped."""

    def start_server(self):
        """Bind a private loopback endpoint and wait for actual WorkflowService readiness."""
        self.child = subprocess.Popen(
            [os.environ["TEMPORAL_TEST_CLI"], "server", "start-dev", "--headless", "--ip", "127.0.0.1",
             "--port", str(self.port), "--log-level", "error"],
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        )
        self.addCleanup(self.stop_child, self.child)
        for _ in range(8):
            self.assertIsNone(self.child.poll())
            if watchdog.serving(self.endpoint):
                return
            time.sleep(0.2)
        self.fail("Local Temporal server did not become ready")

    def stop_child(self, child):
        """Reap only the subprocess this test started, even when frozen."""
        if child.poll() is None:
            child.kill()
        child.wait(timeout=10)

    def test_frozen_server_recovers_once(self):
        """Use real gRPC deadlines and the watchdog's persistent state with an accelerated clock."""
        with socket.socket() as sock:
            sock.bind(("127.0.0.1", 0))
            self.port = sock.getsockname()[1]
        self.endpoint = f"127.0.0.1:{self.port}"
        probe = watchdog.serving
        with tempfile.TemporaryDirectory() as directory, patch.multiple(
            watchdog, PROBE=Path(os.environ["TEMPORAL_TEST_PROBE"]), STATE=Path(directory) / "state.json",
        ):
            self.start_server()
            self.child.send_signal(signal.SIGSTOP)
            self.assertFalse(probe(self.endpoint))
            original = self.child.pid

            def recover(target):
                """Simulate the supervisor's restart action on the isolated child only."""
                self.assertEqual(target, SERVER)
                self.stop_child(self.child)
                self.start_server()

            with patch.object(watchdog, "eligible", return_value=SERVER), \
                    patch.object(watchdog, "serving", side_effect=lambda _: probe(self.endpoint)), \
                    patch.object(watchdog, "restart", side_effect=recover) as restart:
                for minute in range(5):
                    state = json.loads(watchdog.STATE.read_text()) if watchdog.STATE.exists() else {}
                    watchdog.check(state, START + minute * 60)
                restart.assert_called_once_with(SERVER)
            self.assertNotEqual(original, self.child.pid)
            self.assertTrue(probe(self.endpoint))
            self.assertFalse(json.loads(watchdog.STATE.read_text())["awaiting_health"])
