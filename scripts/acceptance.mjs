import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";

const allTracks = JSON.parse(fs.readFileSync(new URL("../config/tracks.json", import.meta.url))).tracks;
const arguments_ = process.argv.slice(2);
const selected = arguments_.filter((arg) => !arg.startsWith("--"));
const tracks = selected.length ? selected : allTracks;
const headed = arguments_.includes("--headed");
if (tracks.some((track) => !allTracks.includes(track))) throw Error("Unknown acceptance track.");
const fixture = process.env.PPO_TRAINER_REPLAY_FIXTURE;
const gameFolder = process.env.PPO_GAME_SAVE_FIXTURE;
const workers = Number(process.env.PPO_TEST_WORKERS ?? "1");
const resultDirectory = path.resolve("acceptance-results");
const report = { os: process.platform, osRelease: os.release(), architecture: process.arch,
  node: process.version, headed, workers, cases: [], replayImports: {} };

const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "ppo-acceptance-"));
process.env.PPO_DATA_DIR = temporary;
const { openDashboard } = await import("../controller/server.mjs");
const { launchBrowser } = await import("../viewer/browser.mjs");
const app = await openDashboard(0);
const origin = `http://127.0.0.1:${app.server.address().port}`;
let browser;
let token;

async function api(endpoint, body, expected) {
  const response = await fetch(origin + endpoint, body === undefined ? {
    signal: AbortSignal.timeout(120_000),
  } : {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-PPO-Token": token },
    body: JSON.stringify(body), signal: AbortSignal.timeout(120_000),
  });
  const data = await response.json();
  assert.equal(response.status, expected ?? (body === undefined ? 200 : 202), JSON.stringify(data));
  return data;
}

async function until(description, predicate, deadline = 40_000) {
  const timeout = Date.now() + deadline;
  while (Date.now() < timeout) {
    const result = await predicate();
    if (result) return result;
    await delay(250);
  }
  throw Error(`Timed out waiting for ${description}.`);
}

async function runWhen(job, predicate) {
  return until("session state", async () => {
    const state = await api("/api/state");
    const run = state.runs.find(({ id }) => id === job);
    if (run?.state === "failed") throw Error(run.error);
    return run && predicate(run) && run;
  });
}

try {
  const initial = await api("/api/state");
  assert.equal(initial.ready, true, "Run the local setup before acceptance.");
  assert.equal(initial.runs.length, 0);
  assert.equal(initial.replays.length, 0);
  assert.equal(initial.tracks.length, 13);
  token = initial.token;
  browser = await launchBrowser({ headless: !headed, render: true });
  const dashboard = await browser.newPage();
  await dashboard.goto(origin);
  await dashboard.getByRole("button", { name: "Start PPO" }).waitFor();
  assert.equal(await dashboard.locator("#track option").count(), 13);

  for (const track of tracks) {
    const basis = { track, workers, algorithm: "ppo", seconds: 90, request: randomUUID(), seed: 42 };
    await api("/api/runs", { ...basis, algorithm: "imitation" }, 400);
    const { id } = await api("/api/runs", basis);
    assert.equal((await api("/api/runs", basis)).id, id, "A duplicate launch must reuse its session.");
    await api("/api/runs", { ...basis, request: randomUUID() }, 409);
    const updated = await runWhen(id, (run) => run.state === "running" && run.updates >= 1 && run.checkpoint);
    await api(`/api/runs/${id}/pause`, {});
    const paused = await runWhen(id, (run) => run.state === "paused");
    assert.ok(paused.updates >= updated.updates);
    await api(`/api/runs/${id}/resume`, {});
    const resumed = await runWhen(id, (run) => run.state === "running" && run.updates > paused.updates);
    assert.ok(resumed.decisions > paused.decisions);
    await api(`/api/runs/${id}/stop`, {});
    await runWhen(id, (run) => run.state === "stopped");

    const replay = await until("browser-validated replay", async () => {
      const state = await api("/api/state");
      if (state.replayErrors[id]) throw Error(state.replayErrors[id]);
      return state.replays.find((item) => item.job === id);
    });
    const page = await browser.newPage();
    try {
      const viewer = `${initial.viewerOrigin}/?recording=${replay.id}`;
      await page.goto(viewer);
      await page.waitForFunction(() => window.__replayWorker && window.__replayCreate, null, { timeout: 60_000 });
      assert.equal(await page.evaluate(() => window.__loadedReplay.track), track);
      await page.getByRole("button", { name: "Play replay" }).click();
      await page.waitForFunction(() => window.__latestState?.frames > 0);
      await page.getByRole("button", { name: "Pause replay" }).click();
      await page.waitForFunction(() => window.__replayPaused);
      await page.getByRole("button", { name: "Restart replay" }).click();
      await page.waitForFunction(() => /(?:Recorded attempt ended|Replay finished)/.test(window.__replayStatus),
        null, { timeout: 15_000 });
      assert.equal((await api("/api/state")).replays.find((item) => item.job === id).id, replay.id);
    } finally {
      await page.close();
    }
    report.cases.push({ track, result: "passed", checkpointUpdates: paused.updates, resumedUpdates: resumed.updates, replay: "play-pause-restart" });
    console.log(`${track}: PPO update, pause/resume/stop, and browser replay passed`);
  }

  if (fixture) {
    const record = JSON.parse(fs.readFileSync(fixture));
    const imported = await api("/api/replays/trainer", record, 201);
    assert.equal(imported.source, "trainer-import");
    report.replayImports.trainer = "passed";
  } else report.replayImports.trainer = "fixture unavailable";

  if (gameFolder) {
    const candidates = await api("/api/replays/scan", { directory: path.resolve(gameFolder) }, 200);
    assert.ok(candidates.length, "The provided game folder has no compatible replay.");
    const imported = await api("/api/replays/game", { key: candidates[0].key }, 201);
    assert.equal(imported.source, "game-import");
    report.replayImports.game = "passed";
  } else report.replayImports.game = "fixture unavailable";
  await api("/api/replays/trainer", { track: tracks[0], total_ticks: 300_001, events: [] }, 400);
  try {
    const forbidden = await fetch(origin + "/api/runs", {
      method: "POST", headers: { "Content-Type": "application/json", Origin: "https://example.test" }, body: "{}",
    });
    assert.equal(forbidden.status, 403);
    report.rejectedCrossOrigin = true;
  } finally {
    await dashboard.close();
  }
} catch (error) {
  report.error = error.message;
  throw error;
} finally {
  await browser?.close();
  await app.close();
  fs.mkdirSync(resultDirectory, { recursive: true });
  const output = path.join(resultDirectory, `${process.platform}-${process.arch}-${Date.now()}.json`);
  fs.writeFileSync(output, JSON.stringify(report, null, 2) + "\n");
  console.log(`Report: ${path.relative(process.cwd(), output)}`);
  if (report.error) console.error(`Diagnostic session files: ${temporary}`);
  else fs.rmSync(temporary, { recursive: true, force: true, maxRetries: 3 });
}
