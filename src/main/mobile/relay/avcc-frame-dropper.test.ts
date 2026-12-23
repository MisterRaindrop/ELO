import { describe, expect, it } from "vitest";
import { AvccFrameDropper, MAX_RECORD_BYTES } from "./avcc-frame-dropper";

function packet(flags: number, payload: Buffer, width = 320, height = 640): Buffer {
  const header = Buffer.alloc(16);
  header.writeUInt32BE(payload.length);
  header.writeUInt32BE(flags, 4);
  header.writeUInt32BE(width, 8);
  header.writeUInt32BE(height, 12);
  return Buffer.concat([header, payload]);
}

describe("AvccFrameDropper", () => {
  const config = packet(1, Buffer.of(1, 0x64, 0, 0x1f));
  const key = packet(2, Buffer.of(0, 0, 0, 1, 0x65));
  const delta = packet(0, Buffer.of(0, 0, 0, 1, 0x41));

  it("emits complete original records across every byte split, including empty payloads", () => {
    const expected = [config, key, delta, packet(0, Buffer.alloc(0))];
    const bytes = Buffer.concat(expected);
    for (let split = 0; split <= bytes.length; split++) {
      const output: Buffer[] = [];
      const dropper = new AvccFrameDropper(() => 0, (record) => output.push(record));
      dropper.push(bytes.subarray(0, split));
      dropper.push(bytes.subarray(split));
      dropper.finish();
      expect(output).toEqual(expected);
    }
    const output: Buffer[] = [];
    const dropper = new AvccFrameDropper(() => 0, (record) => output.push(record));
    for (const byte of bytes) dropper.push(Buffer.of(byte));
    expect(output).toEqual(expected);
  });

  it("accepts the record limit and rejects oversize immediately at the last header byte", () => {
    const output: Buffer[] = [];
    const dropper = new AvccFrameDropper(() => 0, (record) => output.push(record));
    const maximum = packet(2, Buffer.alloc(MAX_RECORD_BYTES, 1));
    dropper.push(maximum);
    const invalid = Buffer.alloc(16);
    invalid.writeUInt32BE(MAX_RECORD_BYTES + 1);
    dropper.push(invalid.subarray(0, 15));
    expect(() => dropper.push(invalid.subarray(15))).toThrow(RangeError);
    dropper.push(delta);
    expect(output).toHaveLength(1);
    expect(output[0].equals(maximum)).toBe(true);
  });

  it("discards complete access units before emission and replays config at the low watermark", () => {
    const output: Buffer[] = [];
    let backlog = 0;
    const dropper = new AvccFrameDropper(() => backlog, (record) => output.push(record), { highWaterBytes: 32, lowWaterBytes: 8 });
    dropper.push(Buffer.concat([config, key]));
    backlog = 32;
    dropper.push(delta.subarray(0, -1));
    expect(dropper.metrics.droppedFrames).toBe(0);
    dropper.push(delta.subarray(-1));
    backlog = 9;
    dropper.push(key);
    backlog = 8;
    dropper.push(delta);
    expect(output).toEqual([config, key]);
    dropper.push(Buffer.concat([key, delta]));
    expect(output).toEqual([config, key, config, key, delta]);
    expect(dropper.metrics).toEqual({ droppedFrames: 3, emittedFrames: 3, configResends: 1 });
  });

  it("tracks resolution and avcC changes, preserving only the latest exact configuration during a drop", () => {
    let backlog = 0;
    const output: Buffer[] = [];
    const dropper = new AvccFrameDropper(() => backlog, (record) => output.push(record));
    dropper.push(config);
    dropper.push(config);
    expect(dropper.configEpoch).toBe(1);
    backlog = 128 * 1024;
    const rotated = packet(1, config.subarray(16), 640, 320);
    dropper.push(rotated);
    expect(dropper.configEpoch).toBe(2);
    const updated = packet(3, Buffer.of(1, 0x42, 0, 0x1f), 640, 320);
    dropper.push(updated);
    expect(dropper.configEpoch).toBe(3);
    expect(output).toEqual([config, config]);
    backlog = 32 * 1024 + 1;
    const newKey = packet(2, key.subarray(16), 640, 320);
    dropper.push(newKey);
    expect(output).toEqual([config, config]);
    backlog = 32 * 1024;
    dropper.push(newKey);
    expect(output).toEqual([config, config, updated, newKey]);
    dropper.dispose();
    dropper.push(delta);
    expect(output).toHaveLength(4);
  });

  it("waits for a new config and a matching IDR after a dimension mismatch", () => {
    const output: Buffer[] = [];
    const dropper = new AvccFrameDropper(() => 0, (record) => output.push(record));
    const rotatedConfig = packet(1, config.subarray(16), 640, 320);
    const rotatedKey = packet(2, key.subarray(16), 640, 320);
    const rotatedDelta = packet(0, delta.subarray(16), 640, 320);
    dropper.push(Buffer.concat([config, key, rotatedDelta, key, rotatedKey, rotatedConfig, rotatedDelta]));
    expect(output).toEqual([config, key]);
    expect(dropper.configEpoch).toBe(2);
    dropper.push(Buffer.concat([rotatedKey, rotatedDelta]));
    expect(output).toEqual([config, key, rotatedConfig, rotatedKey, rotatedDelta]);
    expect(dropper.metrics).toEqual({ droppedFrames: 4, emittedFrames: 3, configResends: 1 });
  });

  it.each([
    { highWaterBytes: 0, lowWaterBytes: 0 },
    { highWaterBytes: 16, lowWaterBytes: 16 },
    { highWaterBytes: 16, lowWaterBytes: 17 },
    { highWaterBytes: 16, lowWaterBytes: -1 },
    { highWaterBytes: 16, lowWaterBytes: 0.5 },
    { highWaterBytes: Infinity, lowWaterBytes: 0 },
  ])("rejects invalid watermarks %j", (watermarks) => {
    expect(() => new AvccFrameDropper(() => 0, () => {}, watermarks)).toThrow(RangeError);
  });

  it("rejects EOF within either the header or the body", () => {
    for (const length of [1, 15, 16, 17]) {
      const dropper = new AvccFrameDropper(() => 0, () => { throw new Error("Unexpected partial record"); });
      dropper.push(delta.subarray(0, length));
      expect(() => dropper.finish()).toThrow("Incomplete AVCC record");
    }
  });
});
