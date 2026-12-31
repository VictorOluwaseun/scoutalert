"""Build portable ScoutAlert JavaScript against the native worker's pinned Linux runtime."""

import gzip
import hashlib
import json
from pathlib import Path
import re
import sys
import tarfile

ROOT = Path(__file__).resolve().parents[3]
MODULES = {"worker": "apps/worker", **{name: "packages/" + name for name in ("core", "adapters", "workflows")}}


def runtime_digest(root):
    """Refuse automatic dependency upgrades until a matching native runtime has been provisioned."""
    digest = hashlib.sha256()
    for path in ["pnpm-lock.yaml", "pnpm-workspace.yaml", *(folder + "/package.json" for folder in MODULES.values())]:
        digest.update(hashlib.sha256((root / path).read_bytes()).digest())
    return digest.hexdigest()


def build(root, output):
    """Use the clean source inventory to exclude stale compiler output, secrets and native binaries."""
    with output.open("wb") as raw, gzip.GzipFile(filename="", fileobj=raw, mode="wb", mtime=0) as gz, \
            tarfile.open(fileobj=gz, mode="w|") as archive:
        for name, folder in MODULES.items():
            package = root / folder
            for ts in sorted((package / "src").rglob("*.ts")):
                if ts.name.endswith((".d.ts", ".spec.ts")):
                    continue
                relative = ts.relative_to(package / "src").with_suffix(".js")
                compiled = package / "dist" / relative
                if not compiled.resolve().is_relative_to((package / "dist").resolve()) or compiled.is_symlink():
                    raise ValueError("Unexpected compiler output path")
                info = tarfile.TarInfo(f"{name}/{relative.as_posix()}")
                info.size = compiled.stat().st_size
                with compiled.open("rb") as stream:
                    archive.addfile(info, stream)


def package(root, destination, release):
    """Produce a deterministic bundle and a separate deployment identity for acknowledgement."""
    if not re.fullmatch(r"[a-f0-9]{40}-[1-9][0-9]*-[1-9][0-9]*", release):
        raise ValueError("Invalid AWS release identifier")
    destination.mkdir(mode=0o700, parents=True, exist_ok=True)
    bundle = destination / "worker.tar.gz"
    build(root, bundle)
    manifest = dict(release=release, runtime=runtime_digest(root), sha256=hashlib.sha256(bundle.read_bytes()).hexdigest())
    (destination / "desired.json").write_text(json.dumps(manifest) + "\n")
    return manifest


if __name__ == "__main__":
    print(package(ROOT, Path(sys.argv[1]), sys.argv[2]))
