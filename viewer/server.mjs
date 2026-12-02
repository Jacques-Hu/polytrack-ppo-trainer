import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { patchMain } from "../bridge/patches.mjs";
import { ASSETS, DATA, GAME, ROOT, digest } from "../controller/paths.mjs";
import { isLocalRequest } from "../controller/http-boundary.mjs";

const mime = {
  ".css": "text/css", ".js": "application/javascript", ".json": "application/json",
  ".html": "text/html", ".wasm": "application/wasm", ".svg": "image/svg+xml",
  ".png": "image/png", ".jpg": "image/jpeg", ".webp": "image/webp", ".woff2": "font/woff2",
  ".glb": "model/gltf-binary", ".ogg": "audio/ogg", ".mp3": "audio/mpeg",
};

export function createServer(port = 0, assets = ASSETS, dataDirectory = DATA) {
  const server = http.createServer((req, res) => {
    res.setHeader("Content-Security-Policy",
      "default-src 'self' blob: data:; connect-src 'self'; script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval' blob:; style-src 'self' 'unsafe-inline'; worker-src 'self' blob:; object-src 'none'; frame-ancestors 'none'; frame-src 'none'");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Cache-Control", "no-store");
    if (!isLocalRequest(req, server.address().port)) {
      res.writeHead(403).end("Open the replay link from the local dashboard.");
      return;
    }
    if (req.method !== "GET") {
      res.writeHead(405).end("Read-only replay viewer");
      return;
    }
    try {
      const url = new URL(req.url, "http://127.0.0.1");
      const name = decodeURIComponent(url.pathname.slice(1)) || "index.html";
      const immutable = /^recordings\/immutable\/([a-f0-9]{64})\.json$/.exec(name);
      let payload;
      if (immutable) {
        payload = fs.readFileSync(path.join(dataDirectory, "replays", `${immutable[1]}.json`));
        if (digest(payload) !== immutable[1]) throw Error("Recording checksum mismatch");
      } else if (["viewer/overlay.js", "viewer/reference.html"].includes(name)) {
        payload = fs.readFileSync(path.join(ROOT, name));
      } else if (Object.hasOwn(GAME.files, name) || name === "physics-config.json") {
        const file = path.join(assets, name);
        if (name === "main.bundle.js") payload = patchMain(fs.readFileSync(file, "utf8"));
        else if (name === "index.html") {
          payload = fs.readFileSync(file, "utf8").replace("<head>",
            '<head><title>PolyTrack PPO Replay</title><script src="/viewer/overlay.js"></script>');
        } else payload = fs.readFileSync(file);
      } else throw Error("Unavailable");
      res.setHeader("Content-Type", mime[path.extname(name)] ?? "application/octet-stream");
      res.end(payload);
    } catch {
      res.writeHead(404).end("Replay or asset unavailable");
    }
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => resolve(server));
  });
}
