import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { fileURLToPath } from "node:url";
import { isLocalRequest } from "./http-boundary.mjs";
import { ASSETS, PYTHON, ROOT, digest, label, sessionPath, TRACKS } from "./paths.mjs";
import { Conflict, Jobs } from "./jobs.mjs";
import { createServer as createViewer } from "../viewer/server.mjs";
import { gameSaves, savedReplays, saveReplay } from "../viewer/replays.mjs";

const pages = new Map([
  ["/", ["index.html", "text/html; charset=utf-8"]],
  ["/app.js", ["app.js", "text/javascript; charset=utf-8"]],
  ["/styles.css", ["styles.css", "text/css; charset=utf-8"]],
]);

function setupReady() {
  try {
    const ready = JSON.parse(fs.readFileSync(path.join(ASSETS, "ready.json")));
    return fs.existsSync(PYTHON) && ready.version === "0.6.3" &&
      ready.content === digest(fs.readFileSync(path.join(ROOT, "config/game-files.json")));
  } catch {
    return false;
  }
}

function json(res, code, data) {
  res.writeHead(code, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(data));
}

async function body(req) {
  if (req.headers["content-type"] !== "application/json") throw Error("Expected JSON data.");
  const maximum = 5_000_000;
  if (Number(req.headers["content-length"]) > maximum) throw Error("This file is too large.");
  const chunks = [];
  let size = 0;
  for await (const buffer of req.iterator({ destroyOnReturn: false })) {
    size += buffer.length;
    if (size > maximum) {
      req.resume();
      throw Error("This file is too large.");
    }
    chunks.push(buffer);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

export async function openDashboard(port = 8766) {
  const viewerPort = port === 0 ? 0 : Number(process.env.PPO_VIEWER_PORT ?? 8765);
  const viewer = await createViewer(viewerPort);
  const viewerOrigin = `http://127.0.0.1:${viewer.address().port}`;
  let jobs;
  let validation;
  let candidates = [];
  const attempted = new Set();
  const replayErrors = new Map();
  const token = randomBytes(32).toString("hex");

  function validate(record, options) {
    if (validation) throw new Conflict("A replay is already being validated. Try again shortly.");
    validation = saveReplay(record, { ...options, viewerOrigin }).finally(() => { validation = null; });
    return validation;
  }

  function queueReplay(runs, replays) {
    if (validation) return;
    const run = runs.find(({ id }) =>
      !attempted.has(id) && !replays.some((record) => record.job === id)
      && fs.existsSync(sessionPath(id, "replay-candidate.json")));
    if (!run) return;
    attempted.add(run.id);
    try {
      const record = JSON.parse(fs.readFileSync(sessionPath(run.id, "replay-candidate.json")));
      void validate(record, { source: "ppo", job: run.id }).catch((error) => {
        replayErrors.set(run.id, error.message);
      });
    } catch (error) {
      replayErrors.set(run.id, error.message);
    }
  }

  const server = http.createServer(async (req, res) => {
    res.setHeader("Content-Security-Policy", "default-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    if (!isLocalRequest(req, server.address().port)) {
      json(res, 403, { error: "Open this dashboard using its local address." });
      return;
    }
    const url = new URL(req.url, "http://localhost");
    try {
      if (req.method === "GET" && pages.has(url.pathname)) {
        const [file, type] = pages.get(url.pathname);
        res.writeHead(200, { "Content-Type": type });
        res.end(fs.readFileSync(path.join(ROOT, "dashboard", file)));
        return;
      }
      if (req.method === "GET" && url.pathname === "/api/state") {
        const ready = setupReady();
        const runs = jobs.list();
        const replays = savedReplays();
        if (ready) {
          void jobs.recover();
          queueReplay(runs, replays);
        }
        return json(res, 200, {
          ready, token, runs, replays, viewerOrigin,
          replayErrors: Object.fromEntries(replayErrors), recovering: jobs.recovering,
          tracks: TRACKS.map((id) => ({ id, label: label(id) })),
        });
      }
      if (req.method !== "POST") return json(res, 404, { error: "Page unavailable." });
      const supplied = req.headers["x-ppo-token"];
      if (typeof supplied !== "string" || supplied.length !== token.length
          || Buffer.byteLength(supplied) !== token.length
          || !timingSafeEqual(Buffer.from(supplied), Buffer.from(token)))
        return json(res, 403, { error: "Refresh the dashboard and try again." });
      if (!setupReady()) return json(res, 503, { error: "Finish the setup instructions before starting a run or importing a replay." });
      if (url.pathname === "/api/runs") {
        const id = jobs.start(await body(req));
        return json(res, 202, { id });
      }
      const action = /^\/api\/runs\/([a-f0-9-]+)\/(pause|resume|stop|replay)$/.exec(url.pathname);
      if (action) {
        if (action[2] === "replay") {
          if (validation) throw new Conflict("A replay is already being validated.");
          attempted.delete(action[1]);
          replayErrors.delete(action[1]);
          queueReplay(jobs.list(), savedReplays());
        } else jobs.control(action[1], action[2]);
        return json(res, 202, {});
      }
      if (url.pathname === "/api/replays/trainer") {
        const recording = await validate(await body(req), { source: "trainer-import" });
        return json(res, 201, recording);
      }
      if (url.pathname === "/api/replays/scan") {
        const { directory } = await body(req);
        const snapshot = await gameSaves(directory);
        candidates = snapshot.map((record) => ({ key: randomBytes(16).toString("hex"), record }));
        return json(res, 200, candidates.map(({ key, record }) => ({
          key, track: record.track, finish_ticks: record.claimed_finish_ticks,
        })));
      }
      if (url.pathname === "/api/replays/game") {
        const { key } = await body(req);
        const candidate = candidates.find((item) => key === item.key);
        if (!candidate) throw Error("Read the save folder again and select a recording.");
        const recording = await validate(candidate.record, { source: "game-import" });
        return json(res, 201, recording);
      }
      return json(res, 404, { error: "Action unavailable." });
    } catch (error) {
      return json(res, error instanceof Conflict ? 409 : 400, { error: error.message });
    }
  });
  const stop = (service) => new Promise((resolve) => {
    service.closeAllConnections();
    service.close(() => resolve());
  });
  try {
    jobs = new Jobs();
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, "127.0.0.1", resolve);
    });
  } catch (error) {
    await jobs?.close();
    await stop(viewer);
    throw error;
  }
  return {
    server,
    async close() {
      await stop(server);
      await jobs.close();
      await validation?.catch(() => {});
      await stop(viewer);
    },
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const app = await openDashboard(Number(process.env.PPO_PORT ?? 8766));
  console.log(`Open http://127.0.0.1:${app.server.address().port}/`);
  let closing = false;
  const close = async () => {
    if (closing) return;
    closing = true;
    await app.close();
  };
  process.once("SIGINT", close);
  process.once("SIGTERM", close);
}
