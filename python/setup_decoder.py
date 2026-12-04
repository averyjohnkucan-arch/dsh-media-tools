"""Install pinned media dependencies in a new or existing private Python environment."""
import argparse
import hashlib
import json
from pathlib import Path
import os
import platform
import subprocess
import sys
from urllib.request import urlopen
from zipfile import ZipFile

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("root", type=Path)
parser.add_argument("target", type=Path)
parser.add_argument("requirements", type=Path)
parser.add_argument("--existing-python", action="store_true", help="Install into the selected interpreter.")
args = parser.parse_args()
root, target, requirements = args.root, args.target, args.requirements
version = "0.13.3"
if platform.machine().lower() not in {"x86_64", "amd64"} or sys.platform not in {"linux", "win32"}:
    raise RuntimeError("Automatic media runtime setup requires Linux or Windows x64.")

windows = sys.platform == "win32"
tag = "win_amd64" if windows else "manylinux_2_17_x86_64"
executable = "uv.exe" if windows else "uv"
uv = root / "bootstrap" / f"uv-{version}.data" / "scripts" / executable
if not uv.is_file():
    with urlopen(f"https://pypi.org/pypi/uv/{version}/json", timeout=30) as response:
        wheels = json.load(response)["urls"]
    wheel = next(item for item in wheels if tag in item["filename"] and item["filename"].endswith(".whl"))
    with urlopen(wheel["url"], timeout=90) as response:
        payload = response.read(64 * 1024 * 1024 + 1)
    if len(payload) > 64 * 1024 * 1024 or hashlib.sha256(payload).hexdigest() != wheel["digests"]["sha256"]:
        raise RuntimeError("Python bootstrap checksum mismatch.")
    archive = root / "uv.whl"
    archive.write_bytes(payload)
    try:
        with ZipFile(archive) as bundle:
            member = f"uv-{version}.data/scripts/{executable}"
            uv.parent.mkdir(parents=True, exist_ok=True)
            uv.write_bytes(bundle.read(member))
            uv.chmod(0o700)
    finally:
        archive.unlink()

env = dict(os.environ, UV_PYTHON_INSTALL_DIR=str(root / "python"), UV_CACHE_DIR=str(root / "uv-cache"))
env.setdefault("UV_HTTP_TIMEOUT", "180")
python = target if args.existing_python else target / ("Scripts/python.exe" if windows else "bin/python")
commands = []
if not args.existing_python:
    commands.extend([
        [uv, "python", "install", "3.12", "--no-bin"],
        [uv, "venv", "--managed-python", "--python", "3.12", target],
    ])
commands.append([uv, "pip", "install", "--python", python, "-r", requirements])
if not args.existing_python:
    commands.append([python, "-c", "import numpy, scipy, matplotlib, soundfile, faster_whisper"])
for command in commands:
    subprocess.run(command, check=True, cwd=root, env=env, stdout=sys.stderr)
