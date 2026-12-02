import assert from "node:assert/strict";
import { test } from "node:test";
import fs from "node:fs";
import { randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { deflateSync } from "node:zlib";
import { decodeRecording, encodeRecording } from "../bridge/recording.mjs";
import { isLocalRequest } from "../controller/http-boundary.mjs";

test("native encoding preserves all five controls and empty leading ticks", () => {
  const events = [{ tick: 0, mask: 0 }, { tick: 19, mask: 17 }, { tick: 90, mask: 12 }];
  assert.deepEqual(decodeRecording(encodeRecording(events)), events);
  assert.throws(() => decodeRecording(encodeRecording(events), 90));
  const bomb = deflateSync(Buffer.alloc(20_000)).toString("base64url");
  assert.throws(() => decodeRecording(bomb, 5));
});

test("dashboard rejects cross-origin mutations and unrecognized hosts", () => {
  const port = 8766;
  function request(headers, method = "POST") {
    return { method, url: "/api/runs", headers: { host: `127.0.0.1:${port}`, ...headers } };
  }
  assert.equal(isLocalRequest(request({ origin: "http://127.0.0.1:8766" }), port), true);
  assert.equal(isLocalRequest(request({ origin: "http://localhost:8766" }), port), false);
  assert.equal(isLocalRequest(request({ "sec-fetch-site": "cross-site" }), port), false);
  assert.equal(isLocalRequest(request({ host: "example.test:8766" }), port), false);
});

test("release accepts only the 13 track names and has a hash for each", () => {
  const read = (filename) => JSON.parse(fs.readFileSync(new URL(`../config/${filename}`, import.meta.url)));
  const tracks = read("tracks.json").tracks;
  const assets = read("game-files.json");
  assert.equal(new Set(tracks).size, 13);
  assert.deepEqual(tracks.toSorted(), assets.official_tracks.map((track) => track.id).toSorted());
  assert.equal(assets.game_version, "0.6.3");
  for (const track of assets.official_tracks) assert.equal(assets.files[track.path].sha256, track.sha256);
});

test("job admission refuses a second session or alternative training recipe", async () => {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "ppo-unit-"));
  process.env.PPO_DATA_DIR = temporary;
  const { Conflict, Jobs } = await import("../controller/jobs.mjs");
  const jobs = new Jobs();
  try {
    const base = { track: "summer2", seconds: 60, workers: 1, seed: 42, algorithm: "ppo", request: randomUUID() };
    assert.throws(() => jobs.start({ ...base, algorithm: "imitation" }), /PPO/);
    assert.throws(() => jobs.start({ ...base, imitation: true }), /PPO/);
    assert.throws(() => jobs.start({ ...base, track: "invalid" }), /supported track/);
    assert.throws(() => jobs.start({ ...base, workers: 999 }), /Invalid workers/);
    jobs.db.prepare("INSERT INTO runs (id, request, config, state, created) VALUES (?, ?, ?, ?, ?)")
      .run("existing", base.request, JSON.stringify(base), "running", "2026-01-01");
    assert.equal(jobs.start(base), "existing");
    assert.throws(() => jobs.start({ ...base, request: randomUUID() }), Conflict);
  } finally {
    await jobs.close();
    fs.rmSync(temporary, { recursive: true, force: true, maxRetries: 3 });
  }
});
