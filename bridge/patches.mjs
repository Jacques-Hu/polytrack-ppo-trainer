import { createHash } from "node:crypto";

export function checkedSource(source, expected) {
  const actual = createHash("sha256").update(source).digest("hex");
  if (actual !== expected)
    throw new Error(`Unsupported game bundle: ${actual}`);
  return source;
}

export function replaceOnce(source, needle, replacement) {
  if (source.split(needle).length !== 2)
    throw new Error(`Patch anchor is not unique: ${needle.slice(0, 80)}`);
  return source.replace(needle, replacement);
}

export function patchMain(source) {
  checkedSource(
    source,
    "118fbb8f2d4a6a86cbe0d1374c3e40312e39c1f6340fd85d8aa3741d3f3bbe3b",
  );
  return replaceOnce(source, "i.m=t", "globalThis.__gameRequire=i,i.m=t");
}

export function patchWorker(source) {
  checkedSource(
    source,
    "f9b0d88dd006e75d3dce7306487ed1db7f21ac252263d77fed50b10cbf5a90f2",
  );
  // Export the original worker functions; do not replace physics or allocation logic.
  return replaceOnce(
    source,
    "$o.length=0,onmessage=r;",
    `
    globalThis.__bridge={dispatch:r,tick:(id,controls)=>n({id},controls),
      parseTrack:value=>Ko.fromExportString(value),
      describeTrack:value=>{const track=Ko.fromExportString(value).trackData;const parts=[];
        track.forEachPart((x,y,z,id,rotation,rotationAxis,color,checkpointOrder,startOrder)=>parts.push({x,y,z,id,rotation,rotationAxis,color,checkpointOrder,startOrder}));
        return {id:track.getId(),save:track.toSaveString(),start:track.getStartTransform(),parts};},
      recording:events=>{const recording=new Qa();for(const event of events)recording.recordFrame(event.tick,event.controls);return recording.serialize();},
      wasm:t};
    $o.length=0,onmessage=r;globalThis.__bridgeReady?.();`,
  );
}
