"""A single-track Gymnasium environment backed by the installed game worker."""

from collections import deque
import json
import os
from pathlib import Path
import subprocess

import gymnasium as gym
import numpy as np

ROOT = Path(__file__).resolve().parents[1]
TRACKS = json.loads((ROOT / "config/tracks.json").read_text(encoding="utf-8"))["tracks"]
ACTION_TICKS = 20
MAX_TICKS = 120_000


def rotation_matrix(quaternion):
    q = np.asarray(quaternion, dtype=np.float64)
    x, y, z, w = q / np.linalg.norm(q)
    return np.array([
        [1 - 2 * (y*y + z*z), 2 * (x*y - z*w), 2 * (x*z + y*w)],
        [2 * (x*y + z*w), 1 - 2 * (x*x + z*z), 2 * (y*z - x*w)],
        [2 * (x*z - y*w), 2 * (y*z + x*w), 1 - 2 * (x*x + y*y)],
    ])


def action_mask(action):
    return sum(int(bit) << i for i, bit in enumerate(action))


class PolyTrackEnv(gym.Env):
    metadata = {"render_modes": []}

    def __init__(self, track):
        if track not in TRACKS:
            raise ValueError("Unknown track")
        self.track = track
        prepared = json.loads((ROOT / f"assets/local/prepared/{track}.json").read_text(encoding="utf-8"))
        self.checkpoints = {
            p["checkpointOrder"]: np.array([p["x"], p["y"], p["z"]]) * 5
            for p in prepared["parts"] if p["checkpointOrder"] is not None
        }
        self.finishes = np.array([
            [p["x"] * 5, p["y"] * 5, p["z"] * 5]
            for p in prepared["parts"] if p["id"] in [6, 74, 76, 78]
        ])
        if not len(self.finishes):
            raise ValueError("The prepared track has no finish")
        self.action_space = gym.spaces.MultiBinary(4)
        self.observation_space = gym.spaces.Box(-10, 10, (3 * 50,), dtype=np.float32)
        self.history = deque(maxlen=3)
        self.simulator = subprocess.Popen(
            [os.environ.get("PPO_NODE", "node"), str(ROOT / "sim/server.mjs")],
            cwd=ROOT, stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True, encoding="utf-8",
        )

    def request(self, **request):
        self.simulator.stdin.write(json.dumps(request) + "\n")
        self.simulator.stdin.flush()
        line = self.simulator.stdout.readline()
        if not line:
            raise RuntimeError("The local game worker closed unexpectedly")
        result = json.loads(line)
        if not result["ok"]:
            raise RuntimeError(result["error"])
        return result

    def observe(self, previous=None, elapsed=0):
        state = self.state
        position = np.array(state["position"])
        inverse = rotation_matrix(state["quaternion"]).T
        velocity = inverse @ (position - previous) / (elapsed / 1000) if elapsed else np.zeros(3)
        checkpoint = state["nextCheckpointIndex"]
        target = self.checkpoints.get(checkpoint)
        if target is None:
            target = self.finishes[np.argmin(np.linalg.norm(self.finishes - position, axis=1))]
        contacts = state["wheelContact"]
        frame = np.concatenate([
            [state["speedKmh"] / 500], velocity / 150, inverse @ [0, 1, 0],
            [checkpoint / max(1, len(self.checkpoints))], inverse @ (target - position) / 1000,
            [c is not None for c in contacts],
            state["wheelSuspensionLength"], np.asarray(state["wheelSuspensionVelocity"]) / 20,
            state["wheelDeltaRotation"], state["wheelSkidInfo"],
            np.concatenate([inverse @ c["normal"] if c else np.zeros(3) for c in contacts]),
            [max(state["collisionImpulses"], default=0) / 10_000, state["steering"]],
            [state["controls"][key] for key in ("up", "right", "down", "left")],
            [bool(elapsed)],
        ]).astype(np.float32)
        if not np.isfinite(frame).all():
            raise ValueError("Nonfinite simulator observation")
        frame = np.clip(frame, -10, 10)
        if not self.history:
            self.history.extend([frame] * self.history.maxlen)
        else:
            self.history.append(frame)
        return np.concatenate(self.history)

    def reset(self, *, seed=None, options=None):
        super().reset(seed=seed)
        self.history.clear()
        self.state = self.request(op="reset", track=self.track)["state"]
        self.tick = 0
        self.highest_checkpoint = self.state["nextCheckpointIndex"]
        return self.observe(), self.info()

    def step(self, action):
        previous = self.state["position"]
        result = self.request(op="step", mask=action_mask(action), ticks=ACTION_TICKS)
        self.state = result["state"]
        self.tick = result["tick"]
        elapsed = result["elapsedTicks"]
        checkpoint = self.state["nextCheckpointIndex"]
        advance = max(0, checkpoint - self.highest_checkpoint)
        self.highest_checkpoint = max(checkpoint, self.highest_checkpoint)
        finished = self.state["finishFrames"] is not None
        reward = advance * 5 + finished * 100 - elapsed * 0.0001
        observation = self.observe(previous, elapsed)
        return observation, reward, finished, self.tick >= MAX_TICKS and not finished, self.info()

    def info(self):
        return {"tick": self.tick, "finish_ticks": self.state["finishFrames"]}

    def close(self):
        if self.simulator.poll() is None:
            try:
                self.request_close()
                self.simulator.wait(timeout=3)
            except (BrokenPipeError, subprocess.TimeoutExpired):
                self.simulator.kill()
                self.simulator.wait()
        self.simulator.stdin.close()
        self.simulator.stdout.close()

    def request_close(self):
        self.simulator.stdin.write('{"op":"close"}\n')
        self.simulator.stdin.flush()
