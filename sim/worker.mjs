import vm from "node:vm";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { patchWorker } from "../bridge/patches.mjs";
import { controlsFromMask, decodeState } from "../bridge/state.mjs";

export const ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);
const ASSETS = path.join(ROOT, "assets/local");
const source = patchWorker(
  fs.readFileSync(path.join(ASSETS, "simulation_worker.bundle.js"), "utf8"),
);
const config = JSON.parse(
  fs.readFileSync(path.join(ASSETS, "physics-config.json")),
);
const script = new vm.Script(source, {
  filename: "original-worker.instrumented.js",
});

export class Simulator {
  static async create() {
    const sim = new Simulator();
    let ready;
    const initialized = new Promise((resolve) => (ready = resolve));
    const context = vm.createContext({
      URL,
      TextDecoder,
      TextEncoder,
      Uint8Array,
      Uint16Array,
      Uint32Array,
      Int8Array,
      Int16Array,
      Int32Array,
      Float32Array,
      Float64Array,
      BigInt64Array,
      BigUint64Array,
      ArrayBuffer,
      DataView,
      atob,
      btoa,
      performance,
      console: {
        log: (...x) => console.error(...x),
        error: (...x) => console.error(...x),
      },
      location: { href: "http://local.invalid/simulation_worker.bundle.js" },
      onmessage: null,
      addEventListener: () => {},
      setTimeout,
      clearTimeout,
      setInterval: (fn) => {
        sim.pump = fn;
        return 1;
      },
      clearInterval: () => {},
      __bridgeReady: () => ready(),
      postMessage: (message) => sim.messages.push(message),
      fetch: async (url) => {
        const relative = new URL(url, "http://local.invalid/").pathname.slice(
          1,
        );
        if (relative !== "polytrack_physics.wasm")
          throw Error(`Blocked worker fetch: ${url}`);
        return new Response(fs.readFileSync(path.join(ASSETS, relative)), {
          headers: { "Content-Type": "application/wasm" },
        });
      },
    });
    context.self = context;
    context.importScripts = (file) => {
      if (file !== "lib/polytrack_physics.js") throw Error("Unexpected import");
      vm.runInContext(
        fs.readFileSync(path.join(ASSETS, file), "utf8"),
        context,
        { filename: file },
      );
    };
    sim.messages = [];
    sim.context = context;
    script.runInContext(context);
    const timeout = setTimeout(
      () => ready(Promise.reject(Error("Worker initialization timed out"))),
      10000,
    );
    try {
      await initialized;
    } finally {
      clearTimeout(timeout);
    }
    sim.bridge = context.__bridge;
    sim.dispatch({
      ...config,
      isRealtime: false,
      trackParts: config.trackParts.map((p) => ({
        ...p,
        vertices: new Float32Array(p.vertices),
      })),
    });
    return sim;
  }
  dispatch(data) {
    this.context.onmessage({ data });
  }
  reset(trackId) {
    if (!/^(summer[1-7]|winter[1-5]|desert[1-5])$/.test(trackId))
      throw Error("Unknown official track");
    if (this.trackId) this.dispatch({ messageType: 4, carId: 0 });
    this.prepared = JSON.parse(
      fs.readFileSync(path.join(ASSETS, "prepared", `${trackId}.json`)),
    );
    this.trackId = trackId;
    this.generation = (this.generation ?? 0) + 1;
    this.tick = 0;
    this.state = null;
    this.done = false;
    this.dispatch({
      messageType: 3,
      carId: 0,
      trackData: this.prepared.save,
      mountainVertices: this.prepared.mountainVertices,
      mountainOffset: this.prepared.mountainOffset,
      carRecording: null,
    });
    // No hidden settling tick: observation starts at the worker's actual spawn transform.
    const track = this.bridge.describeTrack(
      fs.readFileSync(
        path.join(ASSETS, `tracks/official/${trackId}.track`),
        "utf8",
      ),
    );
    this.state = {
      carId: 0,
      frames: 0,
      speedKmh: 0,
      hasStarted: false,
      finishFrames: null,
      nextCheckpointIndex: 0,
      hasCheckpointToRespawnAt: false,
      position: Object.values(track.start.position),
      quaternion: [
        track.start.quaternion._x,
        track.start.quaternion._y,
        track.start.quaternion._z,
        track.start.quaternion._w,
      ],
      collisionImpulses: [],
      wheelContact: [null, null, null, null],
      wheelSuspensionLength: [0, 0, 0, 0],
      wheelSuspensionVelocity: [0, 0, 0, 0],
      wheelDeltaRotation: [0, 0, 0, 0],
      wheelSkidInfo: [0, 0, 0, 0],
      steering: 0,
      controls: controlsFromMask(0),
      brakeLightEnabled: false,
    };
    return this.state;
  }
  snapshot() {
    if (!this.trackId) throw Error("Reset required before snapshot");
    return {
      owner: this,
      generation: this.generation,
      heap: this.bridge.wasm.HEAPU8.slice(),
      tick: this.tick,
      state: structuredClone(this.state),
      done: this.done,
    };
  }
  restore(snapshot) {
    if (snapshot.owner !== this || snapshot.generation !== this.generation)
      throw Error("Snapshot belongs to another car lifetime");
    if (snapshot.heap.length !== this.bridge.wasm.HEAPU8.length)
      throw Error("Snapshot restore refused after WASM memory growth");
    this.bridge.wasm.HEAPU8.set(snapshot.heap);
    this.tick = snapshot.tick;
    this.state = structuredClone(snapshot.state);
    this.done = snapshot.done;
  }
  step(mask, ticks = 20, { raw = false, trace = false } = {}) {
    if (!this.trackId || this.done)
      throw Error("Reset required before stepping");
    if (!Number.isInteger(ticks) || ticks < 1 || ticks > 100000)
      throw Error("Invalid tick count");
    const controls = controlsFromMask(mask),
      startTick = this.tick,
      buffers = [],
      states = [];
    let checkpointAdvance = 0,
      previous = this.state.nextCheckpointIndex;
    for (let j = 0; j < ticks; j++) {
      const buffer = this.bridge.tick(0, controls);
      const state = decodeState(buffer);
      this.state = state;
      this.tick++;
      checkpointAdvance += Math.max(0, state.nextCheckpointIndex - previous);
      previous = state.nextCheckpointIndex;
      if (raw) buffers.push(Buffer.from(buffer));
      if (trace) states.push(state);
      if (state.finishFrames !== null) {
        this.done = true;
        break;
      }
    }
    return {
      state: this.state,
      startTick,
      tick: this.tick,
      elapsedTicks: this.tick - startTick,
      checkpointAdvance,
      ...(raw ? { raw: Buffer.concat(buffers) } : {}),
      ...(trace ? { states } : {}),
    };
  }
  nativeRecording(events) {
    return this.bridge.recording(
      events.map((e) => ({ tick: e.tick, controls: controlsFromMask(e.mask) })),
    );
  }
  dispose() {
    if (this.trackId) this.dispatch({ messageType: 4, carId: 0 });
    this.trackId = null;
    this.context = null;
    this.bridge = null;
  }
}
