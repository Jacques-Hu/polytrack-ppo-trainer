"""Install the launcher dependencies and prepare a user-supplied game locally."""

import argparse
from hashlib import sha256
import json
import os
from pathlib import Path
import shutil
import struct
import subprocess
import sys
import tempfile
import venv

ROOT = Path(__file__).resolve().parents[1]
LOCK = json.loads((ROOT / "config/game-files.json").read_text(encoding="utf-8"))
ASSETS = ROOT / "assets/local"


def find_archive(selected):
    selected = selected.expanduser().resolve()
    candidates = [selected] if selected.is_file() else [
        selected / "Contents/Resources/app.asar",
        selected / "resources/app.asar",
        selected / "app.asar",
    ]
    for candidate in candidates:
        if candidate.name.lower() == "app.asar" and candidate.is_file():
            return candidate
    raise ValueError("Select the extracted PolyTrack 0.6.3 folder or its app.asar file.")


def extract_verified(archive, destination):
    if not 16 <= archive.stat().st_size <= 300_000_000:
        raise ValueError("Unexpected PolyTrack archive size.")
    content = archive.read_bytes()
    prefix, header_size, _, json_size = struct.unpack_from("<4I", content)
    if prefix != 4 or not 16 + json_size <= 8 + header_size <= len(content):
        raise ValueError("Invalid PolyTrack archive header.")
    index = json.loads(content[16:16 + json_size])
    for name, expected in LOCK["files"].items():
        entry = index
        for part in name.split("/"):
            entry = entry.get("files", {}).get(part, {})
        if "offset" not in entry or entry.get("link") or entry.get("unpacked"):
            raise ValueError(f"Missing game file: {name}. Use Kodub's extracted 0.6.3 build.")
        offset = 8 + header_size + int(entry["offset"])
        size = entry["size"]
        if size != expected["bytes"] or not 8 + header_size <= offset <= len(content) - size:
            raise ValueError(f"Unsupported game file size: {name}.")
        data = content[offset:offset + size]
        if sha256(data).hexdigest() != expected["sha256"]:
            raise ValueError(f"Unsupported game file: {name}. Use a verified PolyTrack 0.6.3 build.")
        target = destination.joinpath(*name.split("/"))
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(data)


def run(*args, env=None):
    subprocess.run(args, cwd=ROOT, env=env, check=True)


def prepare(archive):
    with tempfile.TemporaryDirectory(prefix=".setup-", dir=ASSETS.parent) as temp:
        staging = Path(temp) / "local"
        staging.mkdir()
        extract_verified(archive, staging)
        run("node", "scripts/capture.mjs", str(staging))
        (staging / "ready.json").write_text(
            json.dumps({"version": LOCK["game_version"],
                        "content": sha256((ROOT / "config/game-files.json").read_bytes()).hexdigest()}),
            encoding="utf-8",
        )
        backup = Path(temp) / "previous"
        if ASSETS.exists():
            ASSETS.rename(backup)
        try:
            staging.rename(ASSETS)
        except OSError:
            if backup.exists():
                backup.rename(ASSETS)
            raise


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--game", required=True, type=Path)
    parser.add_argument("--local-browser", action="store_true", help="Use PPO_CHROMIUM_PATH instead of installing Chromium")
    args = parser.parse_args()
    if sys.version_info[:2] != (3, 12):
        parser.error("Use Python 3.12.")
    archive = find_archive(args.game)
    npm = shutil.which("npm.cmd" if os.name == "nt" else "npm")
    if npm is None or shutil.which("node") is None:
        parser.error("Install Node.js 26 and npm first.")
    if int(subprocess.check_output(["node", "-p", "process.versions.node.split('.')[0]"])) < 26:
        parser.error("Install Node.js 26 or newer.")
    if args.local_browser and not os.environ.get("PPO_CHROMIUM_PATH"):
        parser.error("Set PPO_CHROMIUM_PATH to your local Chrome/Chromium executable.")
    ASSETS.parent.mkdir(exist_ok=True)
    with tempfile.TemporaryDirectory(prefix=".setup-", dir=ASSETS.parent) as temp:
        extract_verified(archive, Path(temp))
    environment = ROOT / ".venv"
    python = environment / ("Scripts/python.exe" if os.name == "nt" else "bin/python")
    if not python.is_file():
        venv.EnvBuilder(with_pip=True).create(environment)
    if sys.platform.startswith(("linux", "win")):
        run(str(python), "-m", "pip", "install", "--no-deps", "--index-url",
            "https://download.pytorch.org/whl/cpu", "torch==2.14.1+cpu")
    run(str(python), "-m", "pip", "install", "-r", "requirements.lock")
    run(str(python), "-m", "pip", "check")
    npm_command = (npm,) if os.name != "nt" else ("cmd.exe", "/d", "/c", "npm.cmd")
    run(*npm_command, "ci", "--ignore-scripts", "--no-audit", "--no-fund")
    run("node", "--input-type=module", "-e", 'import "classic-level"')
    if not args.local_browser and not os.environ.get("PPO_CHROMIUM_PATH"):
        run("node", "node_modules/playwright/cli.js", "install", "chromium")
    prepare(archive)
    print("Setup complete. Run npm run dashboard.")


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, subprocess.CalledProcessError) as error:
        sys.exit(f"Setup failed: {error}")
