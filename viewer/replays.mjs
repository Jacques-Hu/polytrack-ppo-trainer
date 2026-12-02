import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { createHash } from "node:crypto";
import { ClassicLevel } from "classic-level";
import { ASSETS, DATA, TRACKS, digest } from "../controller/paths.mjs";
import { browserReplay } from "../bridge/browser-replay.mjs";
import { decodeRecording, replay } from "../bridge/recording.mjs";
import { launchBrowser } from "./browser.mjs";

const MAX_TICKS = 300_000;
const MAX_IMPORTED_ITEMS = 300;
const trackIdentities = () => JSON.parse(fs.readFileSync(path.join(ASSETS, "track-identities.json")));

export async function gameSaves(directory) {
  if (typeof directory !== "string" || !path.isAbsolute(directory))
    throw Error("Enter the absolute path to a copy of the game's Local Storage/leveldb folder.");
  const entries = await fs.promises.readdir(directory);
  const names = entries.filter((name) => /^(?:CURRENT|MANIFEST-\d+|\d+\.(?:log|ldb|sst))$/.test(name));
  if (!names.includes("CURRENT") || names.length > 300)
    throw Error("Select a complete LevelDB save folder.");
  const scratch = await fs.promises.mkdtemp(path.join(os.tmpdir(), "polytrack-replays-"));
  let database;
  try {
    let bytes = 0;
    for (const name of names) {
      const from = path.join(directory, name);
      const stat = await fs.promises.lstat(from);
      bytes += stat.size;
      if (!stat.isFile() || bytes > 150_000_000) throw Error("Unsupported save folder contents.");
      await fs.promises.copyFile(from, path.join(scratch, name));
    }
    const current = (await fs.promises.readFile(path.join(scratch, "CURRENT"), "utf8")).trim();
    if (!/^MANIFEST-\d+$/.test(current) || !names.includes(current)) throw Error("Incomplete save snapshot.");
    database = new ClassicLevel(scratch, {
      createIfMissing: false, keyEncoding: "buffer", valueEncoding: "buffer",
    });
    const ids = trackIdentities();
    const candidates = [];
    for await (const [key, value] of database.iterator()) {
      const match = /polytrack_v5_prod_record_\d+_default_([a-f0-9]{64})$/.exec(key.toString("utf8"));
      const track = match && TRACKS.find((name) => ids[name] === match[1]);
      if (!track || value.length > 4_000_001 || ![0, 1].includes(value[0])) continue;
      let parsed;
      try {
        parsed = JSON.parse(value.subarray(1).toString(value[0] === 1 ? "utf8" : "utf16le"));
      } catch {
        continue;
      }
      if (typeof parsed.recording !== "string" || !Number.isSafeInteger(parsed.frames)
          || parsed.frames < 1 || parsed.frames >= MAX_TICKS) continue;
      candidates.push({
        track, game_track_id: match[1], native_recording: parsed.recording,
        claimed_finish_ticks: parsed.frames, completed: true,
      });
      if (candidates.length >= MAX_IMPORTED_ITEMS) break;
    }
    return candidates;
  } finally {
    await database?.close();
    await fs.promises.rm(scratch, { recursive: true, force: true, maxRetries: 3 });
  }
}

function normalize(record, source, ids) {
  if (!record || typeof record !== "object" || record.full_start === false || record.prefix_ticks > 0)
    throw Error("Choose a full-start recording.");
  const track = record.track ?? TRACKS.find((name) => ids[name] === record.game_track_id);
  if (!TRACKS.includes(track) || (record.game_track_id && record.game_track_id !== ids[track]))
    throw Error("Replay track does not match one of the 13 supported tracks.");
  if (source === "ppo" && !/^[a-f0-9]{64}$/.test(record.policy_sha256))
    throw Error("Missing PPO policy identity.");
  const claimed = record.finish_ticks ?? record.claimed_finish_ticks ?? null;
  const complete = record.completed ?? (claimed !== null);
  if (typeof complete !== "boolean" || (complete && (!Number.isSafeInteger(claimed) || claimed < 1))
      || (!complete && claimed !== null)) throw Error("Invalid replay finish time.");
  const limit = record.total_ticks ?? (complete ? Math.min(MAX_TICKS, claimed + 1_000) : null);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_TICKS
      || (complete && claimed > limit)) throw Error("Replay duration is out of range.");
  const events = record.native_recording
    ? decodeRecording(record.native_recording, MAX_TICKS)
    : record.events;
  let previous = -1;
  if (!Array.isArray(events) || events.length > limit || events[0]?.tick !== 0)
    throw Error("Missing replay controls from tick zero.");
  for (const event of events) {
    if (!event || !Number.isSafeInteger(event.tick) || event.tick <= previous || event.tick >= limit
        || !Number.isSafeInteger(event.mask) || event.mask < 0 || event.mask > 31)
      throw Error("Invalid replay controls.");
    previous = event.tick;
  }
  return { track, claimed, complete, limit, events };
}

export async function saveReplay(record, { source, job, viewerOrigin }) {
  const ids = trackIdentities();
  const normalized = normalize(record, source, ids);
  const { Simulator } = await import("../sim/worker.mjs");
  const sim = await Simulator.create();
  let browser;
  try {
    const { track, claimed, complete, limit, events } = normalized;
    sim.reset(track);
    const trajectory = createHash("sha256");
    for (const output of replay(sim, events, limit, { raw: true })) trajectory.update(output.raw);
    const hash = trajectory.digest("hex");
    if (sim.done !== complete || sim.state.finishFrames !== claimed
        || (record.total_ticks != null && sim.tick !== record.total_ticks))
      throw Error("Recorded result did not reproduce with the local game worker.");
    const native = sim.nativeRecording(events);
    browser = await launchBrowser();
    for (let repeat = 0; repeat < 2; repeat++) {
      const page = await browser.newPage();
      try {
        await page.goto(`${viewerOrigin}/viewer/reference.html`);
        const result = await browserReplay(page, null, sim.prepared, native, sim.tick, {
          fetchConfig: true, timeout: 60_000,
        });
        if (result.ticks !== sim.tick || result.sha256 !== hash)
          throw Error("The browser did not reproduce the recorded drive.");
      } finally {
        await page.close();
      }
    }
    const saved = {
      track, source, game_track_id: ids[track], native_recording: native, completed: complete,
      finish_ticks: claimed, total_ticks: sim.tick, trajectory_sha256: hash,
      validation: complete ? "original-browser-worker-finish" : "original-browser-worker-partial",
      ...(job ? { job, policy_sha256: record.policy_sha256 } : {}),
    };
    const bytes = Buffer.from(JSON.stringify(saved));
    const id = digest(bytes);
    const directory = path.join(DATA, "replays");
    const file = path.join(directory, `${id}.json`);
    fs.mkdirSync(directory, { recursive: true });
    if (!fs.existsSync(file)) {
      const temp = `${file}.${process.pid}.tmp`;
      const handle = fs.openSync(temp, "w", 0o600);
      try {
        fs.writeFileSync(handle, bytes);
        fs.fsyncSync(handle);
      } finally {
        fs.closeSync(handle);
      }
      fs.renameSync(temp, file);
    }
    return { id, ...summary(saved) };
  } finally {
    sim.dispose();
    await browser?.close();
  }
}

function summary(record) {
  return {
    track: record.track, source: record.source, job: record.job,
    completed: record.completed, finish_ticks: record.finish_ticks,
  };
}

export function savedReplays() {
  const directory = path.join(DATA, "replays");
  if (!fs.existsSync(directory)) return [];
  const result = [];
  for (const name of fs.readdirSync(directory)) {
    if (!/^[a-f0-9]{64}\.json$/.test(name)) continue;
    try {
      const bytes = fs.readFileSync(path.join(directory, name));
      const id = name.slice(0, -5);
      if (digest(bytes) === id) result.push({ id, ...summary(JSON.parse(bytes)) });
    } catch {
      // A corrupt file cannot become a viewer entry.
    }
  }
  return result;
}
