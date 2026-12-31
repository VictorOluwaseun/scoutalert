"""Publish a digest-pinned application release and wait for its SSM result."""

import hashlib
import json
import os
from pathlib import Path
import re
import shlex
import subprocess
import sys
import tempfile
import time


def aws(*arguments):
    """Run AWS CLI with inherited short-lived credentials; raise on API errors."""
    return subprocess.run(
        ["aws", *arguments], check=True, capture_output=True, text=True
    ).stdout


def stack_outputs(path):
    """Read only the deployment resource identifiers from DescribeStacks output."""
    outputs = {
        item["OutputKey"]: item["OutputValue"]
        for item in json.loads(Path(path).read_text())["Stacks"][0]["Outputs"]
    }
    required = ("InstanceId", "ArtifactBucket", "ApiRepository", "WebRepository", "WorkerRepository")
    return {key: outputs[key] for key in required}


def release_environment(outputs, environment):
    """Reject mutable tags or images outside the stack's three repositories."""
    lines = []
    for service in ("API", "WEB", "WORKER"):
        reference = environment[f"{service}_IMAGE"]
        repository = outputs[f"{service.title()}Repository"]
        if not re.fullmatch(re.escape(repository) + r"@sha256:[0-9a-f]{64}", reference):
            raise ValueError(f"Invalid immutable {service} image")
        lines.append(f"SCOUTALERT_{service}_IMAGE={reference}")
    return "\n".join(lines) + "\n"


def wait_for_command(command_id, instance_id, timeout=1320):
    """Wait beyond SSM's execution deadline; propagate terminal failures without logging secrets."""
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        try:
            result = json.loads(aws(
                "ssm", "get-command-invocation", "--command-id", command_id,
                "--instance-id", instance_id, "--output", "json",
            ))
        except subprocess.CalledProcessError as error:
            if "InvocationDoesNotExist" not in error.stderr:
                raise
            time.sleep(10)
            continue
        status = result["Status"]
        if status == "Success" and result.get("ResponseCode") == 0:
            return
        if status not in ("Pending", "InProgress", "Delayed"):
            raise RuntimeError(f"Deployment {command_id} ended with {status}; inspect SSM output.")
        time.sleep(10)
    raise TimeoutError(f"SSM command {command_id} is unresolved; inspect it before another release.")


def release_identifier(environment):
    """Bind both sides of a rollout to one immutable Actions attempt."""
    release_id = "-".join(environment[key] for key in ("GITHUB_SHA", "GITHUB_RUN_ID", "GITHUB_RUN_ATTEMPT"))
    if not re.fullmatch(r"[0-9a-f]{40}-[1-9][0-9]{0,19}-[1-9][0-9]{0,5}", release_id):
        raise ValueError("Invalid GitHub release identifier")
    return release_id


def run_on_host(instance, comment, script):
    """Use the existing scoped SSM role and wait for a successful exit."""
    response = json.loads(aws(
        "ssm", "send-command", "--instance-ids", instance,
        "--document-name", "AWS-RunShellScript", "--timeout-seconds", "60",
        "--comment", comment,
        "--parameters", json.dumps({"commands": [script], "executionTimeout": ["1200"]}),
        "--output", "json",
    ))
    command_id = response["Command"]["CommandId"]
    print(f"Deployment command: {command_id}", flush=True)
    wait_for_command(command_id, instance)
    return command_id


def deploy(outputs, environment):
    """Upload a unique release, verify its files on EC2, then run the host deployment."""
    release_id = release_identifier(environment)
    manifest = release_environment(outputs, environment)
    script = Path(__file__).with_name("deploy.sh")
    prefix = f"s3://{outputs['ArtifactBucket']}/releases/github/{release_id}"
    remote_dir = f"/opt/scoutalert/releases/{release_id}"
    commands = ["set -eu", "umask 077", f"mkdir -p {shlex.quote(remote_dir)}", f"cd {shlex.quote(remote_dir)}"]
    with tempfile.TemporaryDirectory() as directory:
        manifest_path = Path(directory) / "images.env"
        manifest_path.write_text(manifest)
        monitor_files = tuple(script.with_name(name) for name in (
            "health-monitor.py", "install-monitor.sh", "scoutalert-health.service", "scoutalert-health.timer",
        ))
        for path in (script, manifest_path, *monitor_files):
            uri = f"{prefix}/{path.name}"
            aws("s3", "cp", str(path), uri, "--sse", "AES256", "--only-show-errors")
            commands.append(f"aws s3 cp {shlex.quote(uri)} {path.name} --region {shlex.quote(environment['AWS_REGION'])} --only-show-errors")
            checksum = hashlib.sha256(path.read_bytes()).hexdigest()
            commands.append(f"echo '{checksum}  {path.name}' | sha256sum --check --status")
    commands.append(f"bash ./deploy.sh {shlex.quote(remote_dir + '/images.env')}")
    command_id = run_on_host(outputs["InstanceId"], f"ScoutAlert {release_id}", "\n".join(commands))
    print(f"Production healthy at release {release_id}")
    summary = environment.get("GITHUB_STEP_SUMMARY")
    if summary:
        with open(summary, "a") as output:
            output.write(f"Deployed `{environment['GITHUB_SHA']}` to https://scoutalert.app.\n\nSSM command: `{command_id}`\n")


def native_gate(outputs, region, manifest, mode):
    """Let EC2 check local health and read receipts without giving GitHub bucket read access."""
    script = (Path(__file__).parent / "vicmac/check_release.py").read_text()
    args = shlex.join([mode, outputs["ArtifactBucket"], region, json.dumps(manifest)])
    command = f"python3 -I -B - {args} <<'SCOUT_CHECK'\n{script}\nSCOUT_CHECK"
    run_on_host(outputs["InstanceId"], f"ScoutAlert check {mode} {manifest['release']}", command)


def promote_worker(outputs, environment, directory):
    """Publish the pointer last and require the worker's receipt for this same build."""
    from vicmac.worker_release import validate

    pointer = directory / "desired.json"
    bundle = directory / "worker.tar.gz"
    manifest = validate(json.loads(pointer.read_text()))
    if (manifest["release"] != release_identifier(environment)
            or hashlib.sha256(bundle.read_bytes()).hexdigest() != manifest["sha256"]):
        raise ValueError("Worker deployment identity or checksum mismatch")
    region = environment["AWS_REGION"]
    native_gate(outputs, region, manifest, "aws")
    for path, key in ((bundle, f"bundles/{manifest['sha256']}.tar.gz"), (pointer, "desired.json")):
        aws("s3api", "put-object", "--bucket", outputs["ArtifactBucket"],
            "--key", "releases/github/vicmac/" + key, "--body", str(path),
            "--server-side-encryption", "AES256", "--region", region)
    print("vicmac promotion published. Waiting for a verified maintenance run.", flush=True)
    native_gate(outputs, region, manifest, "vicmac")
    message = f"vicmac verified queue polling and scheduled delivery for {manifest['release']}"
    print(message)
    if environment.get("GITHUB_STEP_SUMMARY"):
        with open(environment["GITHUB_STEP_SUMMARY"], "a") as output:
            output.write(f"\n{message}\n")


def main():
    """Expose resource discovery and release publishing as separate workflow steps."""
    outputs = stack_outputs(sys.argv[2])
    if sys.argv[1] == "outputs":
        for key, value in outputs.items():
            print(f"{key}={value}")
        return
    if sys.argv[1] == "native":
        promote_worker(outputs, os.environ, Path(sys.argv[3]))
        return
    if sys.argv[1] != "deploy":
        raise ValueError("Expected outputs, deploy or native")
    deploy(outputs, os.environ)


if __name__ == "__main__":
    main()
