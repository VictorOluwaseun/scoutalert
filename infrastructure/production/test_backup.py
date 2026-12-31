"""Verify the backup script with local command doubles and actual archive checksums."""

import hashlib
import os
from pathlib import Path
import subprocess
import tarfile
import tempfile
import unittest


class BackupTests(unittest.TestCase):
    """Exercise both database locations without using AWS, Docker or a database."""

    def setUp(self):
        """Capture uploads locally and reject incomplete dumps in the restore double."""
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        (self.root / "host.env").touch()
        self.command("docker", """
            test "$1 $2 $3 $4" = "compose exec -T postgres"
            test "$MODE" = production
            shift 4
            exec "$@"
        """)
        self.command("pg_dump", """
            test "$1 $2 $3 $4" = "--no-password -U $PGUSER -d"
            test "$6" = -Fc
            printf '%s' "$5"
            test "$5" = "$BAD_DUMP" || printf ' complete'
        """)
        self.command("pg_restore", """
            test "$*" = "--exit-on-error --file=/dev/null"
            grep -q ' complete$'
        """)
        self.command("aws", """
            if [ "$MODE" = home-temporal ]; then
                test "$1 $2 $3 $4 $5" = "s3api put-object --bucket test-bucket --key"
                test "$7 $8 $9 ${10} ${11} ${12}" = "--body databases.tar.gz --region eu-north-1 --server-side-encryption AES256"
                printf 's3://%s/%s' "$4" "$6" > "$SCOUTALERT_DEPLOY_DIR/destination"
                test "$UPLOAD_FAIL" = no
                cp "$8" "$SCOUTALERT_DEPLOY_DIR/upload.tar.gz"
                exit 0
            fi
            test "$1 $2" = "s3 cp"
            test "$5 $6 $7 $8" = "--region eu-north-1 --sse AES256"
            printf '%s' "$4" > "$SCOUTALERT_DEPLOY_DIR/destination"
            test "$UPLOAD_FAIL" = no
            cp "$3" "$SCOUTALERT_DEPLOY_DIR/upload.tar.gz"
        """)

    def command(self, name, script):
        """Provide a bounded executable in the fixture PATH."""
        path = self.root / name
        path.write_text("#!/bin/bash\nset -eu\n" + script)
        path.chmod(0o700)

    def backup(self, mode, **overrides):
        """Run the host script and ensure sensitive temporary dumps are removed on every exit."""
        environment = {
            "PATH": f"{self.root}:{os.environ['PATH']}",
            "COPYFILE_DISABLE": "1",
            "SCOUTALERT_DEPLOY_DIR": str(self.root),
            "SCOUTALERT_BACKUP_BUCKET": "test-bucket",
            "AWS_REGION": "eu-north-1",
            "MODE": mode,
            "PGHOST": "/var/run/postgresql",
            "PGUSER": "postgres" if mode == "production" else "local_backup",
            "BAD_DUMP": "",
            "UPLOAD_FAIL": "no",
            **overrides,
        }
        result = subprocess.run(
            ["bash", str(Path(__file__).with_name("backup.sh")), mode],
            capture_output=True, text=True, env=environment, timeout=20,
        )
        self.assertEqual(list(self.root.glob("backup.*")), [])
        return result

    def test_archive_scope_and_integrity(self):
        """Only AWS includes ScoutAlert data. Both archives must have verifiable digests."""
        temporal = ["temporal", "temporal_visibility"]
        for mode, prefix, names in [
            ("production", "backups", ["scoutalert", *temporal]),
            ("home-temporal", "backups/home-temporal", temporal),
        ]:
            with self.subTest(mode=mode):
                result = self.backup(mode)
                self.assertEqual(result.returncode, 0, result.stderr)
                destination = (self.root / "destination").read_text()
                self.assertRegex(destination, rf"^s3://test-bucket/{prefix}/[^/]+/databases\.tar\.gz$")
                uploaded = self.root / "upload.tar.gz"
                self.assertIn(hashlib.sha256(uploaded.read_bytes()).hexdigest(), result.stdout)
                with tarfile.open(uploaded) as archive:
                    files = [name + ".dump" for name in names]
                    self.assertCountEqual(archive.getnames(), ["SHA256SUMS", *files])
                    checksums = archive.extractfile("SHA256SUMS").read().decode().splitlines()
                    for filename in files:
                        digest = hashlib.sha256(archive.extractfile(filename).read()).hexdigest()
                        self.assertIn(f"{digest}  ./{filename}", checksums)

    def test_migrated_cloud_only_backs_up_the_application(self):
        """Never present the frozen AWS copies as current scheduling data."""
        (self.root / "temporal-on-vicmac").touch()
        result = self.backup("production")
        self.assertEqual(result.returncode, 0, result.stderr)
        with tarfile.open(self.root / "upload.tar.gz") as archive:
            self.assertCountEqual(archive.getnames(), ["SHA256SUMS", "scoutalert.dump"])

    def test_incomplete_dump_prevents_upload(self):
        """A nonempty dump that cannot be read in full must fail the entire backup."""
        self.assertNotEqual(self.backup("production", BAD_DUMP="temporal").returncode, 0)
        self.assertFalse((self.root / "destination").exists())

    def test_upload_failure_propagates(self):
        """A failed S3 write must cause systemd to retry the backup."""
        result = self.backup("home-temporal", UPLOAD_FAIL="yes")
        self.assertTrue((self.root / "destination").exists())
        self.assertNotEqual(result.returncode, 0)
        self.assertNotIn("Backup uploaded", result.stdout)

    def test_remote_host_rejected(self):
        """The home unit must only read a local database."""
        self.assertNotEqual(self.backup("home-temporal", PGHOST="remote.invalid").returncode, 0)
        self.assertFalse((self.root / "destination").exists())
