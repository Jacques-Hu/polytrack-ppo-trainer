import fs from "node:fs";
import path from "node:path";
import { GAME } from "../controller/paths.mjs";
import { createServer } from "../viewer/server.mjs";
import { launchBrowser } from "../viewer/browser.mjs";

const assets = path.resolve(process.argv[2]);
const server = await createServer(0, assets);
let browser;
try {
  browser = await launchBrowser({ render: true });
  const page = await browser.newPage();
  await page.goto(`http://127.0.0.1:${server.address().port}/`);
  await page.waitForFunction(
    () => window.__gameRequire && window.__workerMessages?.some((m) => m.messageType === 0),
    null, { timeout: 60_000 },
  );
  const init = await page.evaluate(() => JSON.parse(JSON.stringify(
    window.__workerMessages.find((m) => m.messageType === 0),
    (_key, value) => ArrayBuffer.isView(value) ? Array.from(value) : value,
  )));
  fs.writeFileSync(path.join(assets, "physics-config.json"), JSON.stringify(init));
  fs.mkdirSync(path.join(assets, "prepared"), { recursive: true });
  const nativeIds = {};
  for (const track of GAME.official_tracks) {
    const source = fs.readFileSync(path.join(assets, track.path), "utf8");
    const prepared = await page.evaluate((value) => {
      const parsed = window.__gameRequire(9117).A.fromExportString(value);
      const data = parsed.trackData;
      const mountain = window.__gameRequire(6421).A.createMountainVertices(data.getBounds());
      const parts = [];
      data.forEachPart((x, y, z, id, rotation, rotationAxis, color, checkpointOrder) =>
        parts.push({ x, y, z, id, checkpointOrder }));
      return {
        id: data.getId(), save: data.toSaveString(), parts,
        mountainVertices: mountain.vertices, mountainOffset: mountain.offset,
      };
    }, source);
    nativeIds[track.id] = prepared.id;
    fs.writeFileSync(path.join(assets, "prepared", `${track.id}.json`), JSON.stringify(prepared));
  }
  fs.writeFileSync(path.join(assets, "track-identities.json"), JSON.stringify(nativeIds));
} finally {
  await browser?.close();
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
}
