"""Atomic checkpoint generations and process cleanup for the local learner."""

import ctypes
from hashlib import sha256
import json
import os
from pathlib import Path
import random
import shutil
import tempfile
import time

import numpy as np
import torch


def digest(filename):
    with open(filename, "rb") as file:
        from hashlib import file_digest
        return file_digest(file, "sha256").hexdigest()


def policy_digest(model):
    result = sha256()
    for weights in model.policy.state_dict().values():
        result.update(weights.detach().cpu().numpy().tobytes())
    return result.hexdigest()


def sync_directory(path):
    if os.name != "nt":
        fd = os.open(path, os.O_RDONLY)
        try:
            os.fsync(fd)
        finally:
            os.close(fd)


def replace(source, target):
    if os.name != "nt":
        os.replace(source, target)
        return
    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    move = kernel.MoveFileExW
    move.argtypes = [ctypes.c_wchar_p, ctypes.c_wchar_p, ctypes.c_uint32]
    for retry in range(8):
        if move(str(source), str(target), 0x1 | 0x8):
            return
        error = ctypes.get_last_error()
        if error not in (5, 32):
            raise ctypes.WinError(error)
        time.sleep(0.03 * (retry + 1))
    raise ctypes.WinError(error)


def write_json(filename, value):
    with tempfile.NamedTemporaryFile(mode="w", dir=filename.parent, encoding="utf-8", delete=False) as file:
        temporary = Path(file.name)
        try:
            json.dump(value, file, allow_nan=False)
            file.flush()
            os.fsync(file.fileno())
        except BaseException:
            file.close()
            temporary.unlink(missing_ok=True)
            raise
    try:
        replace(temporary, filename)
        sync_directory(filename.parent)
    finally:
        temporary.unlink(missing_ok=True)


def valid_generations(directory, identity):
    for generation in sorted(directory.glob("checkpoint-*"), reverse=True):
        try:
            if not generation.is_dir() or generation.is_symlink():
                continue
            metadata = json.loads((generation / "manifest.json").read_text(encoding="utf-8"))
            if metadata["identity"] != identity:
                continue
            files = metadata["files"]
            if files.keys() != {"model.zip", "rng.pt"}:
                continue
            if any((generation / name).is_symlink() or digest(generation / name) != expected
                   for name, expected in files.items()):
                continue
        except (OSError, ValueError, KeyError, TypeError):
            continue
        yield generation, metadata


def save_checkpoint(directory, identity, model, progress):
    generation = directory / f"checkpoint-{time.time_ns():020}"
    with tempfile.TemporaryDirectory(prefix=".staging-", dir=directory) as stage:
        staged = Path(stage) / "payload"
        staged.mkdir()
        model.save(staged / "model.zip")
        torch.save(
            (torch.get_rng_state(), random.getstate(), np.random.get_state()),
            staged / "rng.pt",
        )
        checksums = {}
        for name in ("model.zip", "rng.pt"):
            with (staged / name).open("rb+") as file:
                os.fsync(file.fileno())
            checksums[name] = digest(staged / name)
        write_json(staged / "manifest.json", {
            "identity": identity, "progress": progress, "files": checksums,
        })
        replace(staged, generation)
        sync_directory(directory)

    prior = sorted(directory.glob("checkpoint-*"), reverse=True)
    # Keep the new generation plus two fallbacks. Cleanup is optional.
    for obsolete in prior[3:]:
        shutil.rmtree(obsolete, ignore_errors=True)
    return checksums["model.zip"]


def restore_rng(generation):
    state, python, numpy = torch.load(generation / "rng.pt", weights_only=False)
    torch.set_rng_state(state)
    random.setstate(python)
    np.random.set_state(numpy)


def own_process_tree():
    """Tie Windows simulator descendants to the learner's lifetime."""
    if os.name != "nt":
        return None
    from ctypes import wintypes

    class BasicLimits(ctypes.Structure):
        _fields_ = [
            ("process_time", ctypes.c_int64), ("job_time", ctypes.c_int64),
            ("flags", wintypes.DWORD), ("min_working", ctypes.c_size_t),
            ("max_working", ctypes.c_size_t), ("active", wintypes.DWORD),
            ("affinity", ctypes.c_size_t), ("priority", wintypes.DWORD),
            ("scheduling", wintypes.DWORD),
        ]

    class Limits(ctypes.Structure):
        _fields_ = [
            ("basic", BasicLimits), ("io", ctypes.c_uint64 * 6),
            ("memory", ctypes.c_size_t * 4),
        ]

    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel.CreateJobObjectW.restype = wintypes.HANDLE
    kernel.GetCurrentProcess.restype = wintypes.HANDLE
    kernel.SetInformationJobObject.argtypes = [
        wintypes.HANDLE, ctypes.c_int, ctypes.c_void_p, wintypes.DWORD,
    ]
    kernel.AssignProcessToJobObject.argtypes = [wintypes.HANDLE, wintypes.HANDLE]
    kernel.CloseHandle.argtypes = [wintypes.HANDLE]
    handle = kernel.CreateJobObjectW(None, None)
    if not handle:
        raise ctypes.WinError(ctypes.get_last_error())
    limits = Limits()
    limits.basic.flags = 0x2000  # JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
    if not kernel.SetInformationJobObject(handle, 9, ctypes.byref(limits), ctypes.sizeof(limits)) or not (
        kernel.AssignProcessToJobObject(handle, kernel.GetCurrentProcess())
    ):
        error = ctypes.get_last_error()
        kernel.CloseHandle(handle)
        raise ctypes.WinError(error)
    return handle
