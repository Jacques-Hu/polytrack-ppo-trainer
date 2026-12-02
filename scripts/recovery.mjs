import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";

const directory = fs.mkdtempSync(path.join(os.tmpdir(), "ppo-recovery-"));
let processHandle;
let origin;
let token;

async function dashboard() {
  processHandle = spawn(process.execPath, ["controller/server.mjs"], {
    env: { ...process.env, PPO_DATA_DIR: directory, PPO_PORT: "0" }, stdio: ["ignore", "pipe", "inherit"],
  });
  let output = "";
  for await (const chunk of processHandle.stdout.iterator({ destroyOnReturn: false })) {
    output += chunk;
    const match = /Open (http:\/\/127\.0\.0\.1:\d+)\//.exec(output);
    if (!match) continue;
    origin = match[1];
    const state = await api("/api/state");
    assert.equal(state.ready, true);
    token = state.token;
    return;
  }
  throw Error("Dashboard exited before printing the address.");
}

async function api(endpoint, body) {
  const response = await fetch(origin + endpoint, body === undefined ? {
    signal: AbortSignal.timeout(10_000),
  } : {
    method: "POST", headers: { "Content-Type": "application/json", "X-PPO-Token": token },
    body: JSON.stringify(body), signal: AbortSignal.timeout(10_000),
  });
  const result = await response.json();
  assert.ok(response.ok, JSON.stringify(result));
  return result;
}

async function waitForSession(id, check) {
  for (let attempt = 0; attempt < 180; attempt++) {
    const run = (await api("/api/state")).runs.find((item) => item.id === id);
    if (run?.state === "failed") throw Error(run.error);
    if (run && check(run)) return run;
    await delay(250);
  }
  throw Error("Timed out waiting for the learner state.");
}

async function close(signal) {
  if (!processHandle || processHandle.exitCode !== null || processHandle.signalCode !== null) return;
  const exit = once(processHandle, "exit");
  processHandle.kill(signal);
  await exit;
}

try {
  await dashboard();
  const { id } = await api("/api/runs", {
    algorithm: "ppo", track: "summer2", seed: 42, workers: 2, seconds: 120, request: randomUUID(),
  });
  await waitForSession(id, (run) => run.updates >= 3);
  await close("SIGKILL");
  await dashboard();
  const paused = await waitForSession(id, (run) => run.state === "paused");
  assert.ok(paused.checkpoint);

  // Damage the newest complete checkpoint and create an interrupted staging directory.
  // The older verified state should still be available to the same run.
  const session = path.join(directory, "sessions", id);
  const generations = fs.readdirSync(session).filter((name) => name.startsWith("checkpoint-")).toSorted();
  assert.ok(generations.length >= 2);
  fs.appendFileSync(path.join(session, generations.at(-1), "model.zip"), "incomplete");
  fs.mkdirSync(path.join(session, ".staging-interrupted"));
  fs.unlinkSync(path.join(session, "status.json"));
  const recoveredProgress = (await api("/api/state")).runs.find((item) => item.id === id);
  assert.ok(recoveredProgress.checkpoint);
  assert.ok(recoveredProgress.updates <= paused.updates);
  await api(`/api/runs/${id}/resume`, {});
  await waitForSession(id, (run) => run.state === "running" && run.updates > paused.updates);
  await api(`/api/runs/${id}/stop`, {});
  await waitForSession(id, (run) => run.state === "stopped");
  console.log("Recovered a two-worker run after controller loss and safely skipped a bad checkpoint.");
} finally {
  await close(process.platform === "win32" ? "SIGKILL" : "SIGTERM");
  fs.rmSync(directory, { recursive: true, force: true, maxRetries: 5 });
}
