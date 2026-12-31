"""Test the home rollout using temporary native packages, an in-memory PM2 and a local release channel."""

import hashlib
import importlib.util
import io
import json
from pathlib import Path
import shutil
import subprocess
import tarfile
import tempfile
import time
import unittest
from unittest.mock import patch

from vicmac import check_release as gate, worker_bundle as bundle, worker_release as agent

SPEC = importlib.util.spec_from_file_location("publisher", Path(__file__).with_name("publish-release.py"))
publisher = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(publisher)
ENV = dict(GITHUB_SHA="a" * 40, GITHUB_RUN_ID="101", GITHUB_RUN_ATTEMPT="1", AWS_REGION="eu-north-1")
RELEASE = publisher.release_identifier(ENV)
OUTPUTS = {"ArtifactBucket": "test-bucket", "InstanceId": "test-instance"}
ENTRY = {"worker": "main", "core": "notifications/public", "adapters": "database/public",
         "workflows": "scouting/public"}


class HomeRolloutTests(unittest.TestCase):
    """Exercise a real symlink switch with no network access or running daemons."""

    def setUp(self):
        """Create a staged source tree and a previous worker with known entrypoints."""
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        self.previous = self.root / "releases/previous"
        self.dest = self.root / "output"
        (self.previous / "bin").mkdir(parents=True)
        (self.root / "current").symlink_to(self.previous)
        patcher = patch.multiple(agent, ROOT=self.root, CONFIG=self.root, RELEASES=self.previous.parent,
                                 CURRENT=self.root / "current", PENDING=self.root / "pending.json",
                                 RECEIPT=self.root / "receipt.json")
        patcher.start()
        self.addCleanup(patcher.stop)
        for filename in ("pnpm-lock.yaml", "pnpm-workspace.yaml"):
            (self.root / filename).write_text("pinned")
        for name, folder in bundle.MODULES.items():
            package = self.root / folder
            for tree, suffix in (("src", ".ts"), ("dist", ".js")):
                file = package / tree / (ENTRY[name] + suffix)
                file.parent.mkdir(parents=True)
                file.write_text("new")
            (package / "package.json").write_text("{}")
            old = self.previous / "app"
            if name != "worker":
                old = old / "node_modules/@repo" / name
            (old / "dist").mkdir(parents=True)
            (old / "dist/main.js").write_text("old")
        (self.root / "apps/worker/dist/stale.js").write_text("exclude")
        self.manifest = bundle.package(self.root, self.dest, RELEASE)
        self.archive = self.dest / "worker.tar.gz"
        (self.root / "native-runtime.sha256").write_text(self.manifest["runtime"])
        self.receipts = []
        self.restarts = []
        self.job = {"name": agent.APP, "pid": 22, "pm_id": 9, "pm2_env": {
            "status": "online", "pm_exec_path": str(self.root / "home-discovery.sh")}}
        self.jobs = [self.job, {"name": "jetprep-gateway", "pm2_env": {"status": "online"}}]
        self.stub("pm2", self.command)
        self.stub("object_request", self.storage)
        self.stub("process_directory", lambda pid: agent.CURRENT.resolve() / "app")
        self.probe = self.stub("probe", lambda *args: True)

    def stub(self, name, function):
        """Replace a single external boundary for this test only."""
        patcher = patch.object(agent, name, side_effect=function)
        self.addCleanup(patcher.stop)
        return patcher.start()

    def command(self, *args):
        """Reject unscoped process commands, including PM2 save or restart all."""
        if args == ("jlist",):
            return json.dumps(self.jobs)
        self.assertEqual(args, ("restart", "scoutalert-discovery", "--silent"))
        self.restarts.append(agent.CURRENT.resolve())
        self.job["pid"] += 1

    def storage(self, operation, key, path):
        """Restrict every download and upload to the manifest, bundle or receipt."""
        if operation == "put-object":
            self.assertEqual(key, "receipt.json")
            self.receipts.append(json.loads(path.read_text()))
            return
        if key == "desired.json":
            path.write_text(json.dumps(self.manifest))
            return
        self.assertEqual(key, "bundles/" + self.manifest["sha256"] + ".tar.gz")
        shutil.copyfile(self.archive, path)

    def test_promotion_and_duplicate_poll(self):
        """Switch once, keep the previous tree intact and skip duplicate restarts."""
        agent.reconcile(self.root)
        agent.reconcile(self.root)
        self.assertEqual(self.restarts, [agent.CURRENT.resolve()])
        self.assertEqual(self.receipts, [dict(self.manifest, status="healthy")])
        self.assertEqual((self.previous / "app/dist/main.js").read_text(), "old")
        self.assertEqual((agent.CURRENT / "app/dist/main.js").read_text(), "new")
        self.assertFalse((agent.CURRENT / "app/dist/stale.js").exists())
        self.assertFalse(agent.PENDING.exists())
        self.assertEqual([c.args[1] for c in self.probe.call_args_list], ["idle", "preflight", "idle", "ready"])

    def test_same_code_new_aws_release_requires_fresh_health_only(self):
        """A docs-only deployment issues a new receipt without disturbing PM2."""
        agent.reconcile(self.root)
        self.manifest["release"] = "b" * 40 + "-102-1"
        agent.reconcile(self.root)
        self.assertEqual(len(self.restarts), 1)
        self.assertEqual(self.receipts[-1], dict(self.manifest, status="healthy"))
        self.assertEqual(self.probe.call_args.args[1], "ready")

    def test_rollback_then_hold(self):
        """A failed queue check restores precisely the old release and blocks a restart loop."""
        self.probe.side_effect = [True, True, True, RuntimeError("queue"), True]
        with self.assertRaisesRegex(RuntimeError, "queue"):
            agent.reconcile(self.root)
        agent.reconcile(self.root)
        self.assertEqual(len(self.restarts), 2)
        self.assertEqual(self.restarts[-1], self.previous)
        self.assertEqual(agent.CURRENT.resolve(), self.previous)
        self.assertEqual(self.receipts, [dict(self.manifest, status="rolled_back")])

    def test_interrupted_handoff_and_interrupted_recovery(self):
        """A power loss in recovery preserves a durable hold for operator inspection."""
        agent.write_state(agent.PENDING, dict(previous="previous", manifest=self.manifest, pm_id=9))
        self.probe.side_effect = RuntimeError("offline")
        with self.assertRaisesRegex(RuntimeError, "offline"):
            agent.reconcile(self.root)
        with self.assertRaisesRegex(RuntimeError, "already attempted"):
            agent.reconcile(self.root)
        self.assertEqual(self.restarts, [self.previous])

    def test_failed_receipt_upload_only_retries_ack(self):
        """Network loss after a successful handoff cannot trigger another restart."""
        with patch.object(agent, "acknowledge", side_effect=TimeoutError), self.assertRaises(TimeoutError):
            agent.reconcile(self.root)
        agent.reconcile(self.root)
        self.assertEqual(len(self.restarts), 1)
        self.assertEqual(self.receipts[0]["status"], "healthy")

    def test_paused_busy_stopped_and_superseded(self):
        """No handoff during maintenance, a search, manual shutdown or a newer deployment."""
        for flag in ("deployment-paused", "discovery-paused"):
            (self.root / flag).touch()
            agent.reconcile(self.root)
            (self.root / flag).unlink()
        self.job["pm2_env"]["status"] = "stopped"
        agent.reconcile(self.root)
        self.job["pm2_env"]["status"] = "online"
        self.probe.side_effect = [False, True, True]
        agent.reconcile(self.root)
        with patch.object(agent, "desired", side_effect=[self.manifest, dict(self.manifest, release="newer")]):
            agent.reconcile(self.root)
        self.assertEqual(self.restarts, [])
        self.assertEqual(self.receipts, [])

    def test_ambiguous_pm2_target(self):
        """Reject name collisions, namespace collisions and changed launchers."""
        self.jobs.append(self.job)
        with self.assertRaises(RuntimeError):
            agent.worker()
        self.jobs.pop()
        self.jobs[1]["pm2_env"]["namespace"] = agent.APP
        with self.assertRaises(RuntimeError):
            agent.worker()
        self.jobs.pop()
        self.job["pm2_env"]["pm_exec_path"] = "different"
        with self.assertRaises(RuntimeError):
            agent.worker()
        self.assertEqual(self.restarts, [])

    def test_dependency_guard_and_checksum(self):
        """A changed runtime or a modified blob cannot start."""
        self.archive.write_bytes(b"wrong")
        with self.assertRaisesRegex(ValueError, "checksum"):
            agent.reconcile(self.root)
        self.manifest["runtime"] = "f" * 64
        with self.assertRaisesRegex(ValueError, "native dependencies"):
            agent.reconcile(self.root)
        self.assertEqual(self.receipts[0]["status"], "runtime_mismatch")
        self.assertEqual(self.restarts, [])

    def test_cached_release_must_match(self):
        """Detect cached JavaScript modified between staging and deployment."""
        target = agent.stage(self.manifest, self.archive, self.previous)
        (target / "app/dist/main.js").write_text("bad")
        with self.assertRaisesRegex(ValueError, "contents changed"):
            agent.reconcile(self.root)
        self.assertEqual(self.restarts, [])

    def test_untrusted_archive_or_manifest(self):
        """Reject link entries, traversal and caller-provided PM2 targets."""
        with self.assertRaises(ValueError):
            agent.validate(dict(self.manifest, app="other"))
        for name, kind in (("worker/../../outside.js", tarfile.REGTYPE), ("worker/file.js", tarfile.SYMTYPE),
                           ("worker/file.js", tarfile.LNKTYPE), ("worker/.env", tarfile.REGTYPE)):
            with tarfile.open(self.archive, "w:gz") as archive:
                entry = tarfile.TarInfo(name)
                entry.type, entry.size = kind, 1
                archive.addfile(entry, io.BytesIO(b"x"))
            self.manifest["sha256"] = hashlib.sha256(self.archive.read_bytes()).hexdigest()
            with self.assertRaises(ValueError):
                agent.stage(self.manifest, self.archive, self.previous)
        self.assertFalse((self.root / "outside.js").exists())
        self.assertEqual((self.previous / "app/dist/main.js").read_text(), "old")

    def test_publisher_order_and_failed_gate(self):
        """No pointer before AWS health. A missing acknowledgement must fail the run."""
        operations = []
        with patch.object(publisher, "aws", side_effect=lambda *args: operations.append(args)), \
                patch.object(publisher, "native_gate", side_effect=[RuntimeError, None, TimeoutError]):
            with self.assertRaises(RuntimeError):
                publisher.promote_worker(OUTPUTS, ENV, self.dest)
            self.assertFalse(operations)
            with self.assertRaises(TimeoutError):
                publisher.promote_worker(OUTPUTS, ENV, self.dest)
            with self.assertRaises(ValueError):
                publisher.promote_worker(OUTPUTS, dict(ENV, GITHUB_RUN_ATTEMPT="2"), self.dest)
        keys = [args[args.index("--key") + 1] for args in operations]
        self.assertEqual(keys, ["releases/github/vicmac/bundles/" + self.manifest["sha256"] + ".tar.gz",
                               "releases/github/vicmac/desired.json"])
        self.assertTrue(all("AES256" in op for op in operations))

    def test_ec2_gate_requires_fresh_matching_release(self):
        """AWS rollback or stale monitoring prevents promotion."""
        expected = str(self.root / "releases" / RELEASE)
        (self.root / "current-release").write_text(expected)
        (self.root / "temporal-on-vicmac").touch()
        state = dict(release=expected, worker_expected=False, rollback_attempted=False, status="healthy",
                     failures=0, last_check=time.time(), activated_at=time.time() - 600)
        path = self.root / "health-monitor-state.json"
        path.write_text(json.dumps(state))
        self.assertTrue(gate.healthy(self.root, RELEASE))
        path.write_text(json.dumps(dict(state, last_check=time.time() - 200)))
        self.assertFalse(gate.healthy(self.root, RELEASE))
        for changes in (dict(rollback_attempted=True), dict(worker_expected=True), dict(release="other")):
            path.write_text(json.dumps(dict(state, **changes)))
            with self.assertRaises(RuntimeError):
                gate.healthy(self.root, RELEASE)

    def test_receipt_must_match_attempt_and_status(self):
        """A healthy receipt for yesterday's deployment cannot satisfy today's gate."""
        receipt = dict(self.manifest, status="healthy")
        with patch.object(subprocess, "run") as aws:
            aws.return_value.returncode = 0
            aws.return_value.stdout = json.dumps(dict(receipt, release="earlier"))
            self.assertFalse(gate.acknowledged("test", "test", self.manifest))
            aws.return_value.stdout = json.dumps(receipt)
            self.assertTrue(gate.acknowledged("test", "test", self.manifest))
            aws.return_value.stdout = json.dumps(dict(receipt, status="rolled_back"))
            with self.assertRaises(RuntimeError):
                gate.acknowledged("test", "test", self.manifest)
