export const CONTROL_NAMES = ["up", "right", "down", "left", "reset"];
export function controlsFromMask(mask) {
  if (!Number.isInteger(mask) || mask < 0 || mask > 31)
    throw Error("Control mask must be an integer from 0 to 31");
  return Object.fromEntries(
    CONTROL_NAMES.map((name, i) => [name, !!(mask & (1 << i))]),
  );
}
export function decodeState(input) {
  const bytes = new Uint8Array(
    input.buffer ?? input,
    input.byteOffset ?? 0,
    input.byteLength,
  );
  if (bytes.length !== 227)
    throw Error(`Expected 227 bytes, received ${bytes.length}`);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 0;
  const u8 = () => view.getUint8(offset++);
  const u24 = () => u8() | (u8() << 8) | (u8() << 16);
  const f32 = () => {
    const value = view.getFloat32(offset, true);
    offset += 4;
    if (!Number.isFinite(value)) throw Error("Nonfinite car state");
    return value;
  };
  const vector = (n) => Array.from({ length: n }, f32);
  const carId = view.getUint32(offset, true);
  offset += 4;
  const frames = u24(),
    speedKmh = f32(),
    flags = u8();
  const finishFrames = flags & 2 ? u24() : null;
  const nextCheckpointIndex = view.getUint16(offset, true);
  offset += 2;
  const position = vector(3),
    quaternion = vector(4),
    count = u8();
  if (count > 4) throw Error("Invalid impulse count");
  const collisionImpulses = vector(count);
  const wheelContact = Array.from({ length: 4 }, (_, i) =>
    flags & (8 << i) ? { position: vector(3), normal: vector(3) } : null,
  );
  const wheelSuspensionLength = vector(4),
    wheelSuspensionVelocity = vector(4),
    wheelDeltaRotation = vector(4),
    wheelSkidInfo = vector(4),
    steering = f32(),
    controlByte = u8();
  return {
    carId,
    frames,
    speedKmh,
    hasStarted: !!(flags & 1),
    finishFrames,
    nextCheckpointIndex,
    hasCheckpointToRespawnAt: !!(flags & 4),
    position,
    quaternion,
    collisionImpulses,
    wheelContact,
    wheelSuspensionLength,
    wheelSuspensionVelocity,
    wheelDeltaRotation,
    wheelSkidInfo,
    steering,
    controls: controlsFromMask(controlByte & 31),
    brakeLightEnabled: !!(controlByte & 32),
    meaningfulBytes: offset,
  };
}
