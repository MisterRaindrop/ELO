import { describe, expect, it } from "vitest";
import {
  computeLatencyStats,
  decodeWsFrames,
  encodeWsFrame,
  parseArgs,
  runTransportBenchmark,
} from "./transport-bench.mjs";

describe("transport-bench helpers", () => {
  it("computes linear-interpolated latency percentiles accurately", () => {
    const stats = computeLatencyStats([50, 10, 40, 20, 30]);
    expect(stats.min).toBe(10);
    expect(stats.p50).toBe(30);
    expect(stats.p95).toBe(48);
    expect(stats.p99).toBe(49.6);
    expect(stats.max).toBe(50);
    expect(stats.mean).toBe(30);
    expect(computeLatencyStats([])).toEqual({ min: 0, p50: 0, p95: 0, p99: 0, max: 0, mean: 0 });
  });

  it("encodes and decodes RFC 6455 WebSocket binary frames across small, 4KB, and 64KB payloads including TCP fragmentation", () => {
    for (const masked of [false, true]) {
      const payloads = [
        Buffer.from("hello-terminal"),
        Buffer.alloc(4_096, 0x41),
        Buffer.alloc(65_536, 0x5a),
      ];
      const wire = Buffer.concat(payloads.map((p) => encodeWsFrame(p, { masked })));

      // Feed in arbitrary fragmented chunks to verify incremental framing.
      const decoded = [];
      let remainder = Buffer.alloc(0);
      const step = 1_500;
      for (let offset = 0; offset < wire.byteLength; offset += step) {
        const piece = wire.subarray(offset, Math.min(wire.byteLength, offset + step));
        const parsed = decodeWsFrames(Buffer.concat([remainder, piece]));
        decoded.push(...parsed.frames);
        remainder = parsed.remainder;
      }

      expect(remainder.byteLength).toBe(0);
      expect(decoded).toHaveLength(payloads.length);
      for (let i = 0; i < payloads.length; i += 1) {
        expect(decoded[i].opcode).toBe(0x02);
        expect(decoded[i].payload.equals(payloads[i])).toBe(true);
      }
    }
  });

  it("parses CLI arguments with sensible defaults and overrides", () => {
    expect(parseArgs([])).toEqual({
      framesPerBurst: 256,
      warmupFrames: 16,
      payloadSizes: [4_096, 65_536],
      outPath: null,
    });
    expect(parseArgs(["--frames", "64", "--warmup", "8", "--sizes", "4096,65536", "--out", "/tmp/report.json"])).toEqual({
      framesPerBurst: 64,
      warmupFrames: 8,
      payloadSizes: [4_096, 65_536],
      outPath: "/tmp/report.json",
    });
  });
});

describe("WP-00 transport benchmark end-to-end", () => {
  it("benchmarks MessagePort, structured-clone IPC, and loopback WebSocket on 4KB and 64KB terminal bursts", async () => {
    const report = await runTransportBenchmark({
      payloadSizes: [4_096, 65_536],
      framesPerBurst: 32,
      warmupFrames: 4,
    });

    expect(report.schemaVersion).toBe(1);
    expect(report.benchmark).toBe("wp-00-transport");
    expect(report.config).toEqual({
      payloadSizes: [4_096, 65_536],
      framesPerBurst: 32,
      warmupFrames: 4,
    });
    expect(report.results).toHaveLength(6);

    for (const entry of report.results) {
      expect(["message-port", "structured-clone-ipc", "loopback-ws"]).toContain(entry.transport);
      expect(entry.integrityOk).toBe(true);
      expect(entry.frames).toBe(32);
      expect(entry.totalBytes).toBe(entry.payloadBytes * 32);
      expect(entry.durationMs).toBeGreaterThan(0);
      expect(entry.throughputMiBPerSec).toBeGreaterThan(0);
      expect(entry.framesPerSec).toBeGreaterThan(0);
      expect(entry.latencyUs.min).toBeGreaterThanOrEqual(0);
      expect(entry.latencyUs.min).toBeLessThanOrEqual(entry.latencyUs.p50);
      expect(entry.latencyUs.p50).toBeLessThanOrEqual(entry.latencyUs.p95);
      expect(entry.latencyUs.p95).toBeLessThanOrEqual(entry.latencyUs.p99);
      expect(entry.latencyUs.p99).toBeLessThanOrEqual(entry.latencyUs.max);
    }

    expect(report.comparison.byPayloadSize).toHaveLength(2);
    expect(["message-channel-main", "loopback-ws"]).toContain(report.comparison.recommendation);
    expect(typeof report.comparison.rationale).toBe("string");
    expect(report.comparison.rationale.length).toBeGreaterThan(10);
  });
});
