import { fileURLToPath } from "node:url";
import path from "node:path";
import fs from "node:fs";
import { createHash } from "node:crypto";

export const ROOT = fileURLToPath(new URL("../", import.meta.url));
export const ASSETS = path.join(ROOT, "assets", "local");
export const DATA = path.resolve(process.env.PPO_DATA_DIR ?? path.join(ROOT, ".local"));
export const TRACKS = JSON.parse(fs.readFileSync(path.join(ROOT, "config/tracks.json"))).tracks;
export const GAME = JSON.parse(fs.readFileSync(path.join(ROOT, "config/game-files.json")));
export const PYTHON = process.env.PPO_PYTHON ??
  path.join(ROOT, ".venv", process.platform === "win32" ? "Scripts/python.exe" : "bin/python");
export const digest = (data) => createHash("sha256").update(data).digest("hex");
export const sessionPath = (id, ...rest) => path.join(DATA, "sessions", id, ...rest);
export const label = (track) => track.replace(/^(\w+?)(\d+)$/, (_, name, number) =>
  `${name[0].toUpperCase()}${name.slice(1)} ${number}`);
