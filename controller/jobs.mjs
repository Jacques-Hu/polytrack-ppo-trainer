import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";
import { DatabaseSync } from "node:sqlite";
import { DATA, PYTHON, ROOT, TRACKS, digest, sessionPath } from "./paths.mjs";

const exec = promisify(execFile);
const POSIX = process.platform !== "win32";
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const active = new Set(["starting", "running", "pausing", "stopping"]);
const resumable = new Set(["paused", "stopped", "failed"]);
const launchEnvironment = () => ({
  ...process.env, PPO_NODE: process.execPath, PPO_DATA_DIR: DATA, PYTHONUNBUFFERED: "1",
});

function progress(id, fallback = false) {
  const directory = sessionPath(id);
  try {
    return JSON.parse(fs.readFileSync(path.join(directory, "status.json")));
  } catch {
    if (!fallback || !fs.existsSync(directory)) return {};
  }
  // A power loss can occur after committing a generation and before updating status.json.
  for (const name of fs.readdirSync(directory).filter((entry) => /^checkpoint-\d+$/.test(entry)).toSorted().reverse()) {
    try {
      const generation = path.join(directory, name);
      const saved = JSON.parse(fs.readFileSync(path.join(generation, "manifest.json")));
      const files = ["model.zip", "rng.pt"];
      if (files.every((file) => digest(fs.readFileSync(path.join(generation, file))) === saved.files[file]))
        return { ...saved.progress, state: "interrupted" };
    } catch {
      // Try an older committed generation.
    }
  }
  return {};
}

export class Conflict extends Error {}

export class Jobs {
  constructor() {
    fs.mkdirSync(DATA, { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(path.join(DATA, "runs.sqlite"));
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      PRAGMA busy_timeout = 2500;
      CREATE TABLE IF NOT EXISTS runs (
        id TEXT PRIMARY KEY, request TEXT NOT NULL UNIQUE, config TEXT NOT NULL,
        state TEXT NOT NULL, created TEXT NOT NULL, error TEXT
      );
      CREATE UNIQUE INDEX IF NOT EXISTS one_active_run ON runs ((1))
        WHERE state IN ('starting', 'running', 'pausing', 'stopping');
    `);
    this.child = null;
    this.recovering = false;
    this.disposed = false;
  }

  current() {
    return this.db.prepare(`SELECT * FROM runs WHERE state IN ('starting','running','pausing','stopping')`).get();
  }

  get(id) {
    return this.db.prepare("SELECT * FROM runs WHERE id = ?").get(id);
  }

  change(id, state, error = null) {
    this.db.prepare("UPDATE runs SET state = ?, error = ? WHERE id = ?").run(state, error, id);
  }

  list() {
    return this.db.prepare("SELECT * FROM runs ORDER BY created DESC, id").all().map((row) => {
      const stats = progress(row.id, resumable.has(row.state));
      return {
        id: row.id, ...JSON.parse(row.config), created: row.created,
        state: row.state === "starting" && !this.recovering && stats.state === "running" ? "running" : row.state,
        error: row.error ?? stats.error,
        updates: stats.updates ?? 0, decisions: stats.decisions ?? 0,
        elapsed: stats.elapsed ?? 0, checkpoint: stats.checkpoint === true,
      };
    });
  }

  async recover() {
    if (this.disposed || this.child || this.recovering || !this.current()) return;
    this.recovering = true;
    try {
      const { stdout } = await exec(PYTHON, ["-m", "train.lease"], {
        cwd: ROOT, timeout: 4000, env: launchEnvironment(),
      });
      if (this.disposed || this.child || stdout.trim() !== "available") return;
      const row = this.current();
      if (!row) return;
      const stats = progress(row.id, true);
      if (["paused", "stopped", "completed", "failed"].includes(stats.state)) {
        this.change(row.id, stats.state, stats.error);
      } else {
        this.change(row.id, stats.checkpoint ? "paused" : "failed",
          stats.checkpoint
            ? "The previous learner exited. Resume from the last saved checkpoint."
            : "The previous learner exited before saving a checkpoint.");
      }
    } catch {
      // Keep the persisted reservation while the learner's ownership is unknown.
    } finally {
      this.recovering = false;
    }
  }

  start(body) {
    if (this.disposed) throw new Conflict("The dashboard is shutting down.");
    if (!body || typeof body !== "object" ||
        Object.keys(body).sort().join(",") !== "algorithm,request,seconds,seed,track,workers" ||
        body.algorithm !== "ppo" || !TRACKS.includes(body.track) ||
        typeof body.request !== "string" || !uuid.test(body.request)) {
      throw Error("Select a supported track and the built-in PPO recipe.");
    }
    for (const [field, lo, hi] of [["seconds", 1, 86_400], ["workers", 1, 4], ["seed", 0, 2 ** 32 - 1]]) {
      if (!Number.isInteger(body[field]) || body[field] < lo || body[field] > hi)
        throw Error(`Invalid ${field}.`);
    }
    const { request, ...config } = body;
    const input = JSON.stringify(config);
    const repeat = this.db.prepare("SELECT * FROM runs WHERE request = ?").get(request);
    if (repeat) {
      const previous = JSON.parse(repeat.config);
      if (Object.entries(config).some(([key, value]) => previous[key] !== value))
        throw new Conflict("A launch request can only be retried with the same settings.");
      return repeat.id;
    }
    if (this.child || this.current() || this.recovering)
      throw new Conflict("A training session is already active or being recovered.");
    const id = randomUUID();
    fs.mkdirSync(sessionPath(id), { recursive: true, mode: 0o700 });
    fs.writeFileSync(sessionPath(id, "input.json"), input, { flag: "wx", mode: 0o600, flush: true });
    this.db.prepare("INSERT INTO runs (id, request, config, state, created) VALUES (?, ?, ?, 'starting', ?)")
      .run(id, request, input, new Date().toISOString());
    this.launch(id, false);
    return id;
  }

  control(id, action) {
    if (this.disposed) throw new Conflict("The dashboard is shutting down.");
    if (!uuid.test(id)) throw Error("Unknown training session.");
    const row = this.get(id);
    if (!row) throw Error("Unknown training session.");
    if (action === "resume") {
      if (this.child || this.current() || this.recovering)
        throw new Conflict("Wait for the current training session to exit.");
      const stats = progress(id, true);
      if (!resumable.has(row.state) || !stats.checkpoint || stats.elapsed >= JSON.parse(row.config).seconds)
        throw new Conflict("This session has no remaining time or resumable checkpoint.");
      this.change(id, "starting");
      this.launch(id, true);
      return;
    }
    if (!active.has(row.state) || this.child?.id !== id)
      throw new Conflict("This session is no longer running.");
    if (["pausing", "stopping"].includes(row.state)) return;
    this.change(id, action === "pause" ? "pausing" : "stopping");
    this.send(action);
  }

  send(action) {
    this.child?.process.stdin.end(`${action}\n`);
    if (!this.child || this.child.timer) return;
    this.child.timer = setTimeout(() => this.kill(this.child?.process), 25_000);
    this.child.timer.unref();
  }

  kill(child) {
    if (!child?.pid) return;
    try {
      if (POSIX) process.kill(-child.pid, "SIGKILL");
      else child.kill();
    } catch (error) {
      if (error.code !== "ESRCH") console.error(error.message);
    }
  }

  launch(id, resume) {
    const child = spawn(PYTHON, ["-m", "train.runner", id, ...(resume ? ["--resume"] : [])], {
      cwd: ROOT, env: launchEnvironment(), stdio: ["pipe", "pipe", "pipe"],
      detached: POSIX, windowsHide: true,
    });
    let log = "";
    for (const stream of [child.stdout, child.stderr])
      stream.on("data", (data) => { log = (log + data.toString()).slice(-10_000); });
    child.stdin.on("error", () => {});
    this.child = { id, process: child, timer: null };
    let finished;
    this.child.done = new Promise((resolve) => { finished = resolve; });
    let spawnError;
    child.once("error", (error) => { spawnError = error; });
    if (POSIX) child.once("exit", () => this.kill(child));
    child.once("close", (code) => {
      clearTimeout(this.child?.timer);
      this.child = null;
      const stats = progress(id, true);
      if (log) {
        try {
          fs.writeFileSync(sessionPath(id, "output.log"), log, { mode: 0o600 });
        } catch (error) {
          console.error(error.message);
        }
      }
      if (code === 0 && ["completed", "paused", "stopped"].includes(stats.state)) {
        this.change(id, stats.state);
      } else if (stats.checkpoint && this.get(id)?.state === "pausing" && !spawnError) {
        this.change(id, "paused", "Recovered from the last complete checkpoint.");
      } else {
        this.change(id, "failed", stats.error ?? spawnError?.message ?? "Trainer exited. See output.log.");
      }
      finished();
    });
    child.stdin.write("run\n");
  }

  async close() {
    this.disposed = true;
    if (this.child) {
      const { done } = this.child;
      if (!this.child.process.stdin.writableEnded) this.send("pause");
      await done;
    }
    this.db.close();
  }
}
