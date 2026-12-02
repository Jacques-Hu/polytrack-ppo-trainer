export async function browserReplay(
  page,
  init,
  track,
  recording,
  totalTicks,
  { fetchConfig = false, timeout = 60000, openingTicks = null } = {},
) {
  return page.evaluate(
    async ({ init, track, recording, totalTicks, timeout, openingTicks }) => {
      // Fetch the exact local bytes inside the browser to avoid serializing the
      // 13 MB physics configuration through the automation protocol each run.
      if (!init) {
        const response = await fetch("/physics-config.json");
        if (!response.ok) throw Error("Physics configuration unavailable");
        init = await response.json();
      }
      const worker = new Worker("/simulation_worker.bundle.js");
      try {
        const chunks = [];
        let ticks = 0;
        const finished = new Promise((resolve, reject) => {
          const timer = setTimeout(
            () => reject(Error("Reference worker timed out")),
            timeout,
          );
          worker.onerror = (e) => {
            clearTimeout(timer);
            reject(Error(e.message));
          };
          worker.onmessage = (event) => {
            if (event.data.messageType !== 10) return;
            for (const buffer of event.data.carStateBuffers) {
              chunks.push(new Uint8Array(buffer));
              ticks++;
            }
            if (ticks >= totalTicks) {
              clearTimeout(timer);
              resolve();
            }
          };
        });
        worker.postMessage({
          ...init,
          isRealtime: false,
          trackParts: init.trackParts.map((x) => ({
            ...x,
            vertices: new Float32Array(x.vertices),
          })),
        });
        worker.postMessage({
          messageType: 3,
          carId: 0,
          trackData: track.save,
          mountainVertices: track.mountainVertices,
          mountainOffset: track.mountainOffset,
          carRecording: recording,
        });
        worker.postMessage({
          messageType: 5,
          carId: 0,
          targetSimulationTimeFrames: totalTicks,
        });
        await finished;
        const bytes = new Uint8Array(totalTicks * 227);
        chunks.forEach((chunk, i) => bytes.set(chunk, i * 227));
        const hash = async (data) => Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", data)),
          (x) => x.toString(16).padStart(2, "0")).join("");
        return {
          ticks,
          sha256: await hash(bytes),
          ...(openingTicks === null ? {} : { opening_sha256: await hash(bytes.subarray(0, openingTicks * 227)) }),
          last: Array.from(chunks.at(-1)),
        };
      } finally {
        worker.terminate();
      }
    },
    { init: fetchConfig ? null : init, track, recording, totalTicks, timeout, openingTicks },
  );
}
