# ScoutAlert on vicmac

Run these checks as `avictor`. PM2 owns only the discovery process for
ScoutAlert. The user systemd manager owns PostgreSQL, Temporal, the two AWS
connections and their timers. The other PM2 applications share this machine.
Keep all maintenance commands scoped to ScoutAlert.

```sh
pm2 show scoutalert-discovery
systemctl --user is-active scoutalert-temporal-db scoutalert-temporal
systemctl --user is-active scoutalert-forward@15432 scoutalert-forward@16379
systemctl --user list-timers 'scoutalert*'
cd "$HOME/.local/share/scoutalert/temporal"
export LD_LIBRARY_PATH="$PWD/pgsql/usr/lib/x86_64-linux-gnu"
python3 -I -B temporal_watchdog.py home-probe
journalctl --user -u scoutalert-temporal-watchdog.service -n 15
```

The worker uses `TEMPORAL_ADDRESS=127.0.0.1:7233` and namespace `scoutalert`.
Keep the former `scoutalert-forward@17233` unit disabled. The application
database and budget ledger remain on AWS through port 15432. Redis uses
16379. A worker can show as online while waiting for dependencies. Verify
fresh `scout-maintenance-v1` actions with both `reconcile` and `deliverDigests`
completed by vicmac. Confirm email submission separately in the application
delivery ledger.

## Native services

The private installation root is `~/.local/share/scoutalert/temporal`. Use
mode 0700 for private directories and 0600 for environment files. The tested
Linux x86-64 installation uses these components.

- Temporal Server 1.32.2 in `temporal-server` and gRPC health probe 0.4.65 in
  `grpc_health_probe`. Verify the official release checksums before replacing
  binaries. Use [the production template](../temporal.yaml) as
  `config/scoutalert.yaml`, replacing both `postgres:5432` values with
  `127.0.0.1:55432` and every `bindOnIP` with `127.0.0.1`. Keep four history
  shards and cluster `active`. Set `TEMPORAL_BROADCAST_ADDRESS=127.0.0.1`
  and the local role's `SQL_PASSWORD` in `~/.config/scoutalert/temporal.env`.
  The server accepts unauthenticated local clients. Never publish or forward
  its ports. Verify all eight listeners with `ss -ltnp`.
- PostgreSQL 18.7 under `pgsql/` with Ubuntu's package layout, including
  the matching client, libpq, liburing and btree_gin. Private packages need
  separate patching when updating the machine. The cluster uses `data/`,
  UTF-8, `en_US.utf8` under `locale/`, UTC, data checksums, synchronous commits,
  full page writes and fsync. Use the absolute path to `socket/` with permissions
  0700 and listen only on `127.0.0.1:55432`. The local owner uses peer
  authentication. Permit only the non-superuser `temporal` role over loopback
  with SCRAM for `temporal` and `temporal_visibility`. Both databases belong
  to that role. The web application never uses this cluster.
- The database has 128 MiB shared buffers, 3 MiB work memory, 48 MiB
  maintenance work memory and 64 connections. The service limits are 1 GiB
  and one CPU for PostgreSQL, 2 GiB and 1.25 CPUs for Temporal. No host-wide
  CPU settings are required.

Copy the two server services and backup service/timer from this directory
to `~/.config/systemd/user/`. Pair the native watchdog service here with
[the shared timer](../scoutalert-temporal-watchdog.timer). Put
[temporal_watchdog.py](../temporal_watchdog.py) and an empty `deploy.lock`
beside the server binary. Run `systemctl --user daemon-reload`. Enable
the database and server after the restore. Enable both timers after their
checks pass. User lingering and the system PM2 startup unit provide boot
recovery. The host must be powered on and able to reach AWS.

The watchdog checks the local WorkflowService every minute. It requires
three consecutive failures on the same enabled service, a responsive local
database and a failed confirmation before `try-restart`. Startup grace is
three minutes. Recovery requires a passing check and a 30-minute cooldown
before another restart. The latch is in `watchdog-state.json`. Use
`monitor-paused` in the installation root to suppress watchdog action during
maintenance. The relay timer handles AWS connectivity separately.

## Backup and restore

Install [backup.sh](../backup.sh) under `~/.local/share/scoutalert/`. Set
`PGUSER=avictor`, `AWS_REGION=eu-north-1` and `SCOUTALERT_BACKUP_BUCKET`
in `~/.config/scoutalert/temporal-backup.env`. The unit uses the existing
`forwarding-credentials` file. The additional inline IAM policy
`ScoutAlertTemporalBackupUpload` allows only `s3:PutObject` on
`arn:aws:s3:::<bucket>/backups/home-temporal/*` with the condition
`s3:x-amz-server-side-encryption = AES256`. Preserve that separate policy if
reprovisioning the forwarding identity. Use a deployment identity for reads.

The persistent daily timer runs at 03:30 UTC with up to five minutes of jitter.
Check the last successful upload and archive digest in the service journal.
S3 applies the existing 30-day backup lifecycle. The script uses a single
encrypted PUT. Revisit the upload policy before archives approach 5 GB.

1. Retrieve the latest successful dated `databases.tar.gz` from
   `backups/home-temporal/` using the deployment account. Exclude
   `rehearsal-*`. Compare its SHA-256 with the journal entry. Unpack into an
   empty private directory and run `sha256sum -c SHA256SUMS`.
2. For a drill, restore into fresh, isolated databases owned by `temporal`
   with `pg_restore --exit-on-error --single-transaction` as the cluster
   owner. Verify both schema versions, namespaces, shards, executions and
   visibility rows. Keep a rehearsal copy disconnected from any scheduler.
3. For real recovery, create `~/.config/scoutalert/discovery-paused` and stop
   only `scoutalert-discovery` in PM2. Stop the home watchdog and backup
   timers and the Temporal service before replacing any data. Preserve the
   original cluster. Restore into fresh databases named exactly `temporal`
   and `temporal_visibility`. Temporal looks up schema versions by name.
4. Start the database and Temporal, check `home-probe`, verify all schedules
   and reconcile workflow state, email receipts and provider usage with
   the AWS application ledger. Remove the pause marker and restart only the
   discovery process. Re-enable both timers and check the next completed run.

During the move the AWS server was stopped and both old Temporal databases
were retained with connections disabled. Leave the AWS watchdog disabled
and keep `/opt/scoutalert/temporal-on-vicmac` present. Returning scheduling
to AWS requires a new handoff using the latest home data. Starting the old
snapshot could replay work. Daily backups can lose changes made since the
last upload and provide no automatic failover.
