import { inflateSync, deflateSync } from "node:zlib";
export function encodeRecording(events) {
  if(!events.length || events[0].tick!==0)throw Error('Recording must start at zero');
  const chunks=[];
  const integer=value=>{const buffer=Buffer.alloc(3);buffer.writeUIntLE(value,0,3);return buffer;};
  for(let bit=0;bit<5;bit++) {
    let previous=false,last=0;
    const toggles=[];
    for(let index=0;index<events.length;index++) {
      const event=events[index];
      if(!Number.isSafeInteger(event.tick) || event.tick<0 || event.tick>5999999 ||
          index && event.tick<=events[index-1].tick || !Number.isSafeInteger(event.mask) || event.mask<0 || event.mask>31)
        throw Error('Invalid native recording event');
      const value=!!(event.mask&(1<<bit));
      if(value!==previous){toggles.push(integer(event.tick-last));last=event.tick;previous=value;}
    }
    chunks.push(integer(toggles.length),...toggles);
  }
  return deflateSync(Buffer.concat(chunks)).toString('base64url');
}
export function decodeRecording(text, maxTicks = 300_000) {
  if (typeof text !== "string" || !/^[a-zA-Z0-9_-]+$/.test(text) || text.length > 4_000_000)
    throw Error("Invalid native recording");
  const data = inflateSync(Buffer.from(text, "base64url"), { maxOutputLength: 5 * (maxTicks + 1) * 3 });
  let offset = 0;
  const u24 = () => {
    if (offset + 3 > data.length) throw Error("Truncated recording");
    const n = data.readUIntLE(offset, 3);
    offset += 3;
    return n;
  };
  const changes = new Map();
  for (let bit = 0; bit < 5; bit++) {
    const count = u24();
    let tick = 0;
    if (count > maxTicks) throw Error("Recording too large");
    for (let j = 0; j < count; j++) {
      const delta = u24();
      if (j > 0 && delta === 0) throw Error("Duplicate toggle");
      tick += delta;
      if (tick >= maxTicks) throw Error("Recording exceeds game time limit");
      changes.set(tick, (changes.get(tick) || 0) ^ (1 << bit));
    }
  }
  if (offset !== data.length) throw Error("Trailing recording data");
  let mask = 0;
  const events = [];
  for (const [tick, bits] of [...changes].sort((a, b) => a[0] - b[0])) {
    mask ^= bits;
    events.push({ tick, mask });
  }
  if (events[0]?.tick !== 0) events.unshift({ tick: 0, mask: 0 });
  return events;
}
export function replay(
  sim,
  events,
  maxTicks,
  { raw = false, trace = false } = {},
) {
  if (!events.length || events[0].tick !== 0)
    throw Error("Recording must start at tick zero");
  const results = [];
  for (let i = 0; i < events.length; i++) {
    const end = Math.min(maxTicks, events[i + 1]?.tick ?? maxTicks);
    if (end <= sim.tick) continue;
    while (!sim.done && sim.tick < end)
      results.push(sim.step(events[i].mask, Math.min(end - sim.tick, 100_000), { raw, trace }));
    if (sim.done || sim.tick >= maxTicks) break;
  }
  return results;
}
