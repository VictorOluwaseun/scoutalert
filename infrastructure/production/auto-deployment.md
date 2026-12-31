# Deployment on push to main

`.github/workflows/deploy.yml` builds API, web and worker ARM64 images on a
GitHub-hosted runner, pushes them to the existing private ECR repositories,
then deploys their immutable digests to the existing EC2 host through SSM.
The same workflow builds portable discovery JavaScript for the native x86-64
worker on vicmac. Every push to `main` triggers it. Actions also supports a manual run on `main`.
There are no path filters. A superseded commit is skipped before deployment.

## One-time AWS setup

The workflow needs `AWS_DEPLOY_ROLE_ARN`, a repository Actions **variable**.
It uses OIDC, so no AWS access keys or application secrets belong in GitHub.
The role can push only the three application repositories, write release
artifacts, describe the production stack, and run commands on the one host.
SSM execution is root-level deployment access on that host; protect writes
to `main` accordingly.

Setup completed on 21 November 2026. Stack `scoutalert-github-deploy` is
`CREATE_COMPLETE` in `eu-north-1`, and repository variable `AWS_DEPLOY_ROLE_ARN`
is set to
`arn:aws:iam::109837541388:role/scoutalert-github-deploy-DeployRole-LTVSg4ZTX26Y`.
The live role's trust policy matches the main-only subject below. The earlier
IAM access restriction no longer blocks this setup.

The original preflight covered seven AWS services. Discovery and the Temporal
server with its scheduler databases now run on vicmac. The first automatic deployment
succeeded on 21 November 2026 at commit `6daadee`, in
[Actions run 44851196728](https://github.com/VictorOluwaseun/scoutalert/actions/runs/44851196728).
Its initial architecture-check dependency error was fixed by running that check
inside the Docker build after dependencies are installed.

The following is the setup reference for recreating this access in a fresh
account or stack. Do not rerun the CREATE change set against the existing stack.

1. Check whether IAM already has the provider
   `arn:aws:iam::109837541388:oidc-provider/token.actions.githubusercontent.com`.
   If present, pass that ARN as `ExistingOidcProviderArn` below. Otherwise omit
   that parameter so this stack creates the provider.
2. Create a CloudFormation change set in `eu-north-1` using
   `github-deploy.yaml`, inspect the proposed IAM resources, then execute it:

   ```sh
   aws cloudformation create-change-set \
     --region eu-north-1 \
     --stack-name scoutalert-github-deploy \
     --change-set-name enable-main-deployment \
     --change-set-type CREATE \
     --template-body file://infrastructure/production/github-deploy.yaml \
     --capabilities CAPABILITY_IAM
   aws cloudformation wait change-set-create-complete \
     --region eu-north-1 --stack-name scoutalert-github-deploy \
     --change-set-name enable-main-deployment
   aws cloudformation describe-change-set \
     --region eu-north-1 --stack-name scoutalert-github-deploy \
     --change-set-name enable-main-deployment
   aws cloudformation execute-change-set \
     --region eu-north-1 --stack-name scoutalert-github-deploy \
     --change-set-name enable-main-deployment
   aws cloudformation wait stack-create-complete \
     --region eu-north-1 --stack-name scoutalert-github-deploy
   ```

   To reuse an existing provider, add
   `--parameters ParameterKey=ExistingOidcProviderArn,ParameterValue=arn:aws:iam::109837541388:oidc-provider/token.actions.githubusercontent.com`
   to `create-change-set`. This is a separate stack; it does not update the
   production EC2 instance, its runtime secrets, or its databases.

3. Save the resulting role ARN in GitHub:

   ```sh
   deploy_role_arn=$(aws cloudformation describe-stacks \
     --region eu-north-1 --stack-name scoutalert-github-deploy \
     --query 'Stacks[0].Outputs[?OutputKey==`DeployRoleArn`].OutputValue | [0]' \
     --output text)
   gh variable set AWS_DEPLOY_ROLE_ARN --repo VictorOluwaseun/scoutalert \
     --body "$deploy_role_arn"
   ```

The repository currently uses GitHub's immutable OIDC subject format, verified
through `GET /repos/VictorOluwaseun/scoutalert/actions/oidc/customization/sub`:
`repo:VictorOluwaseun@43085886/scoutalert@1393838694:ref:refs/heads/main`.
The role trusts that exact subject and audience `sts.amazonaws.com`. Do not add
a GitHub environment to the job without updating the trust policy, because it
changes the subject. See [GitHub's OIDC reference](https://docs.github.com/en/actions/reference/security/oidc).

## Release behavior

The workflow serializes releases and does not cancel an in-progress release.
The host also takes a lock. Images use commit/run/attempt tags so reruns work
with immutable ECR tags; the host receives digest references. Uploaded files
have SHA-256 checks checked before execution.

The initialized, full-beta host must already have `/opt/scoutalert/compose.yaml`,
`.env`, `host.env`, `backup.sh`, and runtime secret files. The API, web, Caddy,
PostgreSQL and Redis must be running. With `/opt/scoutalert/temporal-on-vicmac`,
the AWS worker and Temporal must both be stopped. Without the marker, AWS
Temporal must be running. This workflow does not launch
the beta from website-only mode or provision a fresh server.

Before downtime, the host validates the release, pulls images, and requires a
successful database backup. It records whether the worker was running, stops
it if necessary, stops API/web, runs application migrations, and starts the new
API/web images. A previously running worker is restarted; a paused worker stays
paused. The worker must emit its all-queues startup marker with zero restarts.
API/web health checks and an HTTPS request through Caddy must pass before SSM
reports AWS success. This single-host sequence causes brief
downtime while migrations and startup run.

The host's runtime secrets, provider budgets, Compose configuration and data
services are not changed. Infrastructure changes (including Compose, Caddy,
Temporal schema and secret changes) still require an explicit host rollout.
The health-monitor script and its systemd service/timer are installed by each
deployment from the same checksum-verified release payload.
Application database migrations ship in the API image and run automatically.

## Vicmac deployment

The native step requires the home marker and a stopped AWS worker. It runs
only after the AWS deploy step accepted this commit. EC2 checks its monitored
release path and waits up to six minutes for a fresh healthy sample after the
startup grace period. A paused monitor, conflicting ownership or rollback
blocks promotion. The AWS worker image remains available for disaster recovery.

Actions uploads a SHA-256-addressed JS bundle, then the desired release manifest
under `releases/github/vicmac/` in the existing private artifact bucket. The
home updater checks every 90 seconds after its previous run finishes. It can
defer busy searches and catch up to the latest published release after downtime.
It does not require a GitHub runner, remote shell access or an inbound port.
See the [home installation and recovery steps](vicmac/README.md#worker-updates).

EC2 waits up to 16 minutes for a healthy receipt matching the exact commit,
run, attempt, runtime and archive. An offline home host, failed verification or
rollback fails the Actions job. The pointer remains available after timeout.
Check the home receipt before retrying. A home failure leaves the AWS release
running, and later AWS image rollbacks do not undo a home deployment. Keep
schema migrations compatible with both workers during the transition.

Only the four compiled packages ship automatically. Lockfile, workspace or
worker package manifest changes require a separately verified native runtime.
Provision it before rollout. Infrastructure scripts, update units, OS packages,
Node, Chromium and private settings remain operator-managed.

## Health monitoring after deployment

`scoutalert-health.timer` runs a bounded check about once a minute (60 seconds
after the previous check finishes). It starts three minutes after host boot;
each successful deployment also receives a three-minute grace period. Three
consecutive unhealthy samples trigger one automatic rollback to the application
images verified healthy immediately before deployment. A healthy sample, a probe
error, a dependency outage, or a gap of three minutes resets the failure count.

Checks cover API/web Docker health, Caddy and worker container liveness, application
restart-count increases, and HTTPS `/onboarding` through the local Caddy edge
with redirects followed. PostgreSQL and Redis must be healthy. The monitor
probes Temporal only when AWS hosts it. With the vicmac marker, a running
AWS scheduler or worker blocks recovery. A separate user timer watches the
home scheduler, which is outside the scope of application image rollback.
An infrastructure outage is recorded and suppresses application rollback.
These are availability checks, not detection of every functional bug, failed
email delivery, or a worker that is alive but stuck processing work.

The monitor and deploy script share `/opt/scoutalert/deploy.lock`, so checks
cannot race migrations or image replacement. A manually changed `.env` image
reference or container image suppresses recovery until a new deployment
registers the release. A worker paused before deployment remains paused.
Pause the monitor before intentionally stopping a currently monitored worker.

Rollback checks that the previous images remain on disk, stops the worker if
needed, replaces only the three image settings, and starts API/web/Caddy and
the expected worker. It verifies recovery and updates `current-release` to a
recovery directory. Runtime secrets, host settings, data-service containers and
database schemas are preserved. A durable attempt marker is written **before**
container changes: there is at most one recovery attempt for each deployment,
even after a crash or reboot. A failed/interrupted rollback requires manual
intervention. After successful rollback, health checks continue but cannot
cascade through progressively older releases; a new deployment rearms recovery.

Monitor state and receipts are stored in owner-only
`/opt/scoutalert/health-monitor-state.json`. Logs stay in the systemd journal;
this change does not configure email/Slack notifications. Inspect it with:

```sh
systemctl status scoutalert-health.timer
journalctl -u scoutalert-health.service --since '1 hour ago'
python3 -m json.tool /opt/scoutalert/health-monitor-state.json
```

For maintenance, `touch /opt/scoutalert/monitor-paused`; remove that file to
resume. Do not manually clear the recovery-attempt marker to force repeated
rollbacks. Keep the current and predecessor images on disk. A host-level
monitor cannot repair a stopped/unreachable EC2 host or detect external DNS
and internet-routing failures; these require separate external monitoring.

Deployment registration captures only a healthy predecessor. If the current
release is unhealthy, its already-recorded working fallback is retained.
Without a verified predecessor, checks report the problem but do not guess
which image to restore. Backward-compatible migrations remain mandatory: an
image rollback does not restore the database backup or reverse schema changes.

## Failures and recovery

Pull or backup failures leave running services alone. After downtime starts,
deployment errors attempt to restore the preceding application image settings
and restart the previous services. The GitHub run stays failed, even if recovery
works. Database migrations are never automatically reversed: use backward
compatible expand/contract migrations so the old application remains usable.

Check the Actions log for the SSM command ID, then its invocation output for
the failing step. Cancellation or SSM timeout can interrupt recovery; verify
the command and host status before retrying. Each release retains `previous.env`
and `candidate.env` in `/opt/scoutalert/releases/<commit>-<run>-<attempt>/`.
`/opt/scoutalert/current-release` records the last successful release. These
files contain image references and existing host settings, not copied runtime
secret files.

Retain enough disk space for current and new images. Image cleanup and ECR
retention remain an operational task; this workflow does not remove recovery
images or database volumes. Rerun the current `main` workflow to retry a failure;
revert a bad application change on `main` and push to produce a new release.

## Local validation

```sh
bash -n infrastructure/production/deploy.sh
python3 -m unittest discover -s infrastructure/production -p 'test_*.py'
```

Tests use disposable host directories and command doubles: they cover image
validation, backup/downtime ordering, paused workers, migration and health-check
failures, image restoration, SSM terminal states, consecutive failure detection,
grace periods, shared OS locking, manual overrides, and durable one-shot recovery.
They make no cloud or provider requests. The monitor also supports a read-only
`python3 /opt/scoutalert/health-monitor.py probe` for host compatibility checks.
