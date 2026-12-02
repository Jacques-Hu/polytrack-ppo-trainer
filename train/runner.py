"""Run a fresh or checkpoint-backed session using Stable Baselines3 PPO."""

import argparse
from hashlib import sha256
import json
import os
import re
import sys
from threading import Event, Thread
import time
import traceback

import torch
from stable_baselines3 import PPO
from stable_baselines3.common.callbacks import BaseCallback
from stable_baselines3.common.vec_env import DummyVecEnv, SubprocVecEnv

from .environment import PolyTrackEnv, ROOT, TRACKS, action_mask
from .lease import DATA, learner_lease
from .storage import digest, own_process_tree, policy_digest, restore_rng
from .storage import save_checkpoint, valid_generations, write_json


class SessionPPO(PPO):
    """Use the standard PPO update, then publish a durable checkpoint."""

    after_update = None

    def _excluded_save_params(self):
        return super()._excluded_save_params() + ["after_update"]

    def train(self):
        super().train()
        self.after_update()


class SessionControl(BaseCallback):
    def __init__(self, should_stop):
        super().__init__()
        self.should_stop = should_stop

    def _on_step(self):
        return not self.should_stop()


def settings(file):
    config = json.loads(file.read_text(encoding="utf-8"))
    if config.keys() != {"algorithm", "track", "seconds", "seed", "workers"} or config["algorithm"] != "ppo":
        raise ValueError("This release accepts only the built-in PPO recipe")
    if config["track"] not in TRACKS:
        raise ValueError("Unknown track")
    for name, minimum, maximum in [
        ("seconds", 1, 86_400), ("seed", 0, 2**32 - 1), ("workers", 1, 4),
    ]:
        value = config[name]
        if type(value) is not int or not minimum <= value <= maximum:
            raise ValueError(f"Invalid {name}")
    return config


def run_identity(config):
    code = sha256()
    for file in [
        "requirements.lock", "package-lock.json", "config/game-files.json", "train/runner.py",
        "train/environment.py", "train/storage.py", "bridge/patches.mjs", "bridge/state.mjs",
        "sim/worker.mjs", "sim/server.mjs", "assets/local/physics-config.json",
        f"assets/local/prepared/{config['track']}.json",
    ]:
        code.update(bytes.fromhex(digest(ROOT / file)))
    return {"schema": 1, "config": config, "engine": "node", "fingerprint": code.hexdigest()}


def make_replay(directory, model, track, policy):
    path = directory / "replay-candidate.json"
    if path.exists():
        return
    environment = PolyTrackEnv(track)
    try:
        observation, info = environment.reset()
        events = []
        ended = False
        while info["tick"] < 3_000 and not ended:
            action, _ = model.predict(observation, deterministic=True)
            mask = action_mask(action)
            if not events or events[-1]["mask"] != mask:
                events.append({"tick": info["tick"], "mask": mask})
            observation, _, terminated, truncated, info = environment.step(action)
            ended = terminated or truncated
        write_json(path, {
            "track": track, "events": events, "full_start": True, "prefix_ticks": 0,
            "total_ticks": info["tick"], "finish_ticks": info["finish_ticks"],
            "completed": info["finish_ticks"] is not None, "policy_sha256": policy,
        })
    finally:
        environment.close()


def run_session(directory, config, resume):
    status = directory / "status.json"
    track = config["track"]
    workers = config["workers"]
    identity = run_identity(config)
    factories = [lambda: PolyTrackEnv(track) for _ in range(workers)]
    progress = {"decisions": 0, "updates": 0, "elapsed": 0.0, "checkpoint": False}
    command = []
    requested = Event()

    def read_control():
        pending = b""
        lines = []
        while len(lines) < 2:
            chunk = os.read(sys.stdin.fileno(), 64)
            if not chunk:
                break
            pending += chunk
            while b"\n" in pending:
                line, _, pending = pending.partition(b"\n")
                lines.append(line.strip())
            if lines and lines[0] != b"run":
                break
        command.append("stopped" if lines[:2] == [b"run", b"stop"] else "paused")
        requested.set()

    Thread(target=read_control, daemon=True).start()
    env = None
    try:
        torch.set_num_threads(1)
        env = DummyVecEnv(factories) if workers == 1 else SubprocVecEnv(factories, start_method="spawn")
        if resume:
            recovered = next(valid_generations(directory, identity), None)
            if recovered is None:
                raise ValueError("No compatible, complete PPO checkpoint is available")
            checkpoint, manifest = recovered
            model = SessionPPO.load(checkpoint / "model.zip", env=env, device="cpu")
            restore_rng(checkpoint)
            progress = manifest["progress"]
        else:
            if any(directory.glob("checkpoint-*")):
                raise ValueError("A new run requires a new session directory")
            model = SessionPPO(
                "MlpPolicy", env, n_steps=128, batch_size=64, n_epochs=4,
                gamma=0.999, gae_lambda=0.95, learning_rate=0.0003,
                seed=config["seed"], device="cpu", verbose=0,
            )
        base_elapsed = progress["elapsed"]
        started = time.monotonic()

        def elapsed():
            return base_elapsed + time.monotonic() - started

        def persist(state, error=None):
            progress.update(decisions=model.num_timesteps, elapsed=elapsed(), checkpoint=True)
            save_checkpoint(directory, identity, model, progress)
            write_json(status, {**progress, "state": state, "error": error})

        previous_weights = policy_digest(model)

        def after_update():
            nonlocal previous_weights
            weights = policy_digest(model)
            if weights != previous_weights:
                progress["updates"] += 1
                previous_weights = weights
            persist("running")
            if progress["updates"]:
                try:
                    make_replay(directory, model, track, weights)
                except (OSError, RuntimeError, ValueError):
                    traceback.print_exc()

        model.after_update = after_update
        if progress["updates"]:
            try:
                make_replay(directory, model, track, previous_weights)
            except (OSError, RuntimeError, ValueError):
                traceback.print_exc()
        persist("running")
        if elapsed() < config["seconds"] and not requested.is_set():
            model.learn(
                total_timesteps=2**31 - 1, reset_num_timesteps=False,
                callback=SessionControl(lambda: requested.is_set() or elapsed() >= config["seconds"]),
            )
        persist(command[0] if command else "completed")
    except Exception as error:
        write_json(status, {**progress, "state": "failed", "error": str(error)})
        raise
    finally:
        if env is not None:
            env.close()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("id")
    parser.add_argument("--resume", action="store_true")
    args = parser.parse_args()
    if not re.fullmatch(r"[a-f0-9-]{36}", args.id):
        parser.error("Invalid session ID")
    directory = DATA / "sessions" / args.id
    with learner_lease():
        win_job = own_process_tree()
        run_session(directory, settings(directory / "input.json"), args.resume)
        # The non-inheritable Windows Job Object handle closes on process exit.
        _ = win_job


if __name__ == "__main__":
    main()
