"""The same cross-platform lease guards each learner and service recovery."""

import os
from pathlib import Path

from filelock import FileLock, Timeout

ROOT = Path(__file__).resolve().parents[1]
DATA = Path(os.environ.get("PPO_DATA_DIR", ROOT / ".local")).resolve()


def learner_lease():
    DATA.mkdir(mode=0o700, parents=True, exist_ok=True)
    return FileLock(DATA / "learner.lock", timeout=0)


if __name__ == "__main__":
    try:
        with learner_lease():
            print("available")
    except Timeout:
        print("busy")
