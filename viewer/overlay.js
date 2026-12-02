/* Independent localhost origin; no access to the installed Electron app's saves. */
window.polytrackModConfiguration = {
  modName: "PPO Trainer",
  author: "PPO Trainer contributors",
};
window.__workerMessages = [];
window.__latestState = null;
window.__loadedReplay = null;
window.__replayPlaying = false;
window.__replayPaused = false;
window.__replayStatus =
  "Load a validated recording, select its track, then restart to play it.";

const NativeWorker = window.Worker;
window.Worker = class extends NativeWorker {
  constructor(url, options) {
    super(url, options);
    if (String(url).includes("simulation_worker")) {
      this.replayCars = new Set();
      this.addEventListener("message", (event) => {
        if (event.data.messageType === 10 && window.__gameRequire) {
          for (const buffer of event.data.carStateBuffers) {
            const bytes = new Uint8Array(buffer);
            const carId = new DataView(
              bytes.buffer,
              bytes.byteOffset,
              4,
            ).getUint32(0, true);
            if (carId !== this.primaryCar) continue;
            window.__latestState = window
              .__gameRequire(3899)
              .VO(bytes.subarray(4)).carState;
          }
        }
      });
      const post = this.postMessage.bind(this);
      this.replayPost = post;
      this.postMessage = (message, ...rest) => {
        if (message.messageType === 0) this.isRealtime = message.isRealtime;
        if (
          message.messageType === 3 &&
          this.isRealtime &&
          message.carRecording == null
        ) {
          this.primaryCar = message.carId;
          window.__primaryCarId = message.carId;
          window.__latestState = null;
        }
        if (message.messageType === 6 && this.replayCars.has(message.carId))
          return;
        if (message.messageType === 7 && this.replayCars.has(message.carId))
          message = { ...message, isPaused: window.__replayPaused };
        if (message.messageType === 4) this.replayCars.delete(message.carId);
        if (
          message.messageType === 3 &&
          this.isRealtime &&
          message.carRecording == null &&
          window.__loadedReplay &&
          window.__gameRequire
        ) {
          const id = window
            .__gameRequire(9117)
            .A.fromSaveString(message.trackData)
            .getId();
          if (id === window.__loadedReplay.game_track_id) {
            window.__replayWorker = this;
            window.__replayCreate = structuredClone(message);
            window.__latestState = null;
            message = {
              ...message,
              carRecording: window.__loadedReplay.native_recording,
            };
            this.replayCars.add(message.carId);
            window.__replayStatus = `Replay · ${window.__loadedReplay.track} · ${window.__loadedReplay.completed === false ? 'unfinished attempt' : 'validated '+(window.__loadedReplay.finish_ticks / 1000).toFixed(3)+'s'} · Ready to play`;
            if (window.__replayPlaying)
              queueMicrotask(() =>
                post({
                  messageType: 5,
                  carId: message.carId,
                  targetSimulationTimeFrames: null,
                }),
              );
          } else
            window.__replayStatus = `Select ${window.__loadedReplay.track}, then restart to play the recording.`;
        }
        if ([0, 3, 5, 7].includes(message.messageType)) {
          window.__workerMessages.push(structuredClone(message));
          if (window.__workerMessages.length > 32)
            window.__workerMessages.splice(1, 1);
        }
        return post(message, ...rest);
      };
    }
  }
};
addEventListener("DOMContentLoaded", () => {
  const panel = document.createElement("aside");
  panel.id = "rl-overlay";
  panel.style.cssText =
    "position:fixed;z-index:1000;right:8px;top:8px;padding:6px 8px;background:#101826ed;color:white;font:12px/1.4 monospace;max-width:410px;pointer-events:none";
  const style = document.createElement("style");
  style.textContent =
    "#rl-overlay *{font-family:monospace!important;font-size:12px!important;font-style:normal!important;text-shadow:none!important;letter-spacing:normal!important} #rl-overlay pre{margin:4px 0 0;white-space:pre-wrap}";
  document.head.append(style);
  panel.innerHTML =
    '<div style="pointer-events:auto"><button id="replay-play">Play replay</button><button id="replay-restart">Restart replay</button></div><pre></pre>';
  document.body.append(panel);
  const play = () => {
    const worker = window.__replayWorker,
      create = window.__replayCreate;
    if (!window.__loadedReplay || !worker || !create)
      throw Error("Replay is still loading. Wait until Ready to play.");
    if (window.__replayPlaying) {
      window.__replayPaused = !window.__replayPaused;
      worker.postMessage({
        messageType: 7,
        carId: create.carId,
        isPaused: window.__replayPaused,
      });
    } else {
      window.__replayPlaying = true;
      window.__replayPaused = false;
      worker.replayPost({
        messageType: 5,
        carId: create.carId,
        targetSimulationTimeFrames: null,
      });
    }
    panel.querySelector("#replay-play").textContent = window.__replayPaused
      ? "Play replay"
      : "Pause replay";
    window.__replayStatus = `Replay · ${window.__loadedReplay.track} · ${window.__replayPaused ? "Paused" : "Playing"}`;
  };
  panel.querySelector("#replay-play").onclick = () => {
    try {
      play();
    } catch (error) {
      window.__replayStatus = error.message;
    }
  };
  panel.querySelector("#replay-restart").onclick = () => {
    const worker = window.__replayWorker,
      create = window.__replayCreate;
    if (!worker || !create) return;
    window.__replayPlaying = true;
    window.__replayPaused = false;
    worker.postMessage({
      messageType: 7,
      carId: create.carId,
      isPaused: false,
    });
    // Use the game's start-reset handler so its renderer and recording state
    // reset together with the native worker. No controls choose replay actions.
    document.activeElement?.blur();
    document.dispatchEvent(
      new KeyboardEvent("keydown", { key: "t", code: "KeyT", bubbles: true }),
    );
    setTimeout(
      () =>
        document.dispatchEvent(
          new KeyboardEvent("keyup", { key: "t", code: "KeyT", bubbles: true }),
        ),
      100,
    );
    panel.querySelector("#replay-play").textContent = "Pause replay";
  };
  const gameButton = (text) =>
    [...document.querySelectorAll("button")].find(
      (b) =>
        !panel.contains(b) &&
        text.test(b.textContent.trim()) &&
        b.getClientRects().length,
    );
  let navigation = 0;
  const openTrack = async (label) => {
    const current = ++navigation;
    // Official Summer/Winter/Desert lists have only single-digit track numbers.
    // A saved time can immediately follow the label without a text separator.
    const trackPattern = new RegExp(`^${label}`);
    const deadline = Date.now() + 60000;
    let chosen = false;
    while (Date.now() < deadline && current === navigation) {
      if (window.__replayWorker && window.__replayCreate) return;
      let button;
      if (window.__gameRequire) {
        if (!chosen && (button = gameButton(trackPattern))) chosen = true;
        else if (chosen) button = gameButton(/^Play$/);
        else
          button =
            gameButton(/^Exit$/) ||
            gameButton(/^Back$/) ||
            gameButton(/^Play$/);
      }
      if (button) button.click();
      await new Promise((resolve) => setTimeout(resolve, button ? 400 : 100));
    }
    if (current === navigation)
      throw Error("Replay setup timed out. Reload this replay link.");
  };
  const loadRecord = async (record) => {
    const partial = record.validation === "original-browser-worker-partial" && record.completed === false && record.finish_ticks === null;
    const endTick = partial ? record.total_ticks : record.finish_ticks;
    if (
      (record.validation !== "original-browser-worker-finish" && !partial) ||
      !record.native_recording ||
      !record.game_track_id ||
      endTick == null
    )
      throw Error("Choose a browser-validated policy recording");
    if (
      !/^(summer[1-7]|winter[1-5]|desert[1-5])$/.test(record.track) ||
      !Number.isSafeInteger(endTick) ||
      endTick <= 0
    )
      throw Error("Invalid replay track or native finish tick");
    const label = record.track.replace(
      /^([a-z]+)(\d+)$/,
      (_, name, number) => `${name[0].toUpperCase()}${name.slice(1)} ${number}`,
    );
    window.__loadedReplay = record;
    window.__replayPlaying = false;
    window.__replayPaused = false;
    window.__replayWorker = null;
    window.__replayCreate = null;
    panel.querySelector("#replay-play").textContent = "Play replay";
    window.__replayStatus = `Loading ${label} · browser validated${record.validated_at ? " " + record.validated_at : ""}`;
    await openTrack(label);
  };
  setInterval(() => {
    const s = window.__latestState;
    if (!s) return;
    if (window.__loadedReplay?.completed === false && s.frames >= window.__loadedReplay.total_ticks && window.__replayPlaying && !window.__replayPaused) {
      window.__replayPaused = true;
      window.__replayWorker?.postMessage({messageType: 7, carId: window.__replayCreate.carId, isPaused: true});
      panel.querySelector("#replay-play").textContent = "Play replay";
      window.__replayStatus = "Recorded attempt ended · unfinished · restart to watch again";
    }
    if (s.finishFrames != null && window.__loadedReplay) {
      window.__replayStatus =
        s.finishFrames === window.__loadedReplay.finish_ticks
          ? `Replay finished · ${(s.finishFrames / 1000).toFixed(3)} s · matches validated native finish tick`
          : "Replay error: finish tick differs from validated recording";
    }
    panel.querySelector("pre").textContent =
      `Tick ${s.frames} | ${s.speedKmh.toFixed(1)} km/h | checkpoint ${s.nextCheckpointIndex}\nPosition ${Object.values(
        s.position,
      )
        .map((v) => v.toFixed(3))
        .join(" ")}\nQuaternion ${Object.values(s.quaternion)
        .map((v) => v.toFixed(4))
        .join(
          " ",
        )}\nContacts ${s.wheelContact.map((x) => (x ? "●" : "○")).join(" ")} | finish ${s.finishFrames ?? "—"}`;
  }, 100);
  const id = new URLSearchParams(location.search).get("recording");
  if (id) {
    (async () => {
      try {
        if (!/^[a-f0-9]{64}$/.test(id)) throw Error("Invalid replay ID");
        const response = await fetch(`/recordings/immutable/${id}.json`);
        if (!response.ok) throw Error("This replay is unavailable");
        await loadRecord(await response.json());
      } catch (error) {
        window.__replayStatus = error.message;
      }
    })();
  }
  const status = document.createElement("p");
  status.setAttribute("role", "status");
  panel.querySelector("div").after(status);
  setInterval(() => {
    if (status.textContent !== window.__replayStatus)
      status.textContent = window.__replayStatus;
    panel.querySelector("#replay-play").disabled = !window.__replayWorker;
    panel.querySelector("#replay-restart").disabled = !window.__replayWorker;
  }, 250);
});
