import readline from "node:readline";
import { Simulator } from "./worker.mjs";
const sim = await Simulator.create();
for await (const line of readline.createInterface({ input: process.stdin })) {
  try {
    const request = JSON.parse(line);
    let result;
    if (request.op === "reset")
      result = { state: sim.reset(request.track), tick: 0 };
    else if (request.op === "step")
      result = sim.step(request.mask, request.ticks);
    else if (request.op === "close") {
      sim.dispose();
      break;
    } else throw Error("Unknown operation");
    process.stdout.write(JSON.stringify({ ok: true, ...result }) + "\n");
  } catch (error) {
    process.stdout.write(
      JSON.stringify({ ok: false, error: error.message }) + "\n",
    );
  }
}
sim.dispose();
process.exit(0);
