#!/usr/bin/env node
/**
 * WP-00 Transport Benchmark
 *
 * Compares three candidate local transports for high-frequency terminal output bursts
 * (4 KiB and 64 KiB frames):
 *   1. `message-port`         — node:worker_threads MessageChannel (MessageChannelMain model)
 *   2. `structured-clone-ipc` — v8 serialize/deserialize + structuredClone + async IPC hop simulation
 *   3. `loopback-ws`          — 127.0.0.1 TCP + RFC 6455 WebSocket binary frame stream
 *
 * Emits a structured JSON report for evaluating whether loopback WebSocket is needed
 * versus Electron `MessageChannelMain` direct port streaming.
 */
import { createHash, randomBytes } from "node:crypto";
import { writeFile } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import v8 from "node:v8";
import { MessageChannel } from "node:worker_threads";

const WS_MAGIC_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const HEADER_BYTES = 16;

export const DEFAULT_PAYLOAD_SIZES = Object.freeze([4_096, 65_536]);
export const DEFAULT_FRAMES_PER_BURST = 256;
export const DEFAULT_WARMUP_FRAMES = 16;

/**
 * Linear-interpolation percentile matching scripts/bench/README.md methodology.
 * @param {number[]} sortedAscending
 * @param {number} p Percentile in [0, 100]
 */
function percentile(sortedAscending, p) {
  if (sortedAscending.length === 0) return 0;
  if (sortedAscending.length === 1) return sortedAscending[0];
  const rank = (p / 100) * (sortedAscending.length - 1);
  const low = Math.floor(rank);
  const high = Math.ceil(rank);
  if (low === high) return sortedAscending[low];
  const weight = rank - low;
  return sortedAscending[low] + (sortedAscending[high] - sortedAscending[low]) * weight;
}

function round(value, digits = 3) {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

/**
 * Computes min / p50 / p95 / p99 / max / mean latency statistics in microseconds.
 * @param {number[]} samplesUs
 */
export function computeLatencyStats(samplesUs) {
  if (!Array.isArray(samplesUs) || samplesUs.length === 0) {
    return { min: 0, p50: 0, p95: 0, p99: 0, max: 0, mean: 0 };
  }
  const sorted = [...samplesUs].sort((a, b) => a - b);
  let sum = 0;
  for (const sample of sorted) sum += sample;
  return {
    min: round(sorted[0]),
    p50: round(percentile(sorted, 50)),
    p95: round(percentile(sorted, 95)),
    p99: round(percentile(sorted, 99)),
    max: round(sorted[sorted.length - 1]),
    mean: round(sum / sorted.length),
  };
}

/**
 * Builds a deterministic ANSI/UTF-8 terminal burst buffer of `payloadBytes` length.
 * First 16 bytes reserve header space for (seq: u32, sentAtNs: u64, payloadLen: u32).
 */
function createTerminalPayloadTemplate(payloadBytes) {
  const size = Math.max(HEADER_BYTES, payloadBytes);
  const template = Buffer.allocUnsafe(size);
  const sample = Buffer.from("\x1b[32m[elo-core]\x1b[0m terminal stream chunk 0123456789abcdef\r\n", "utf8");
  for (let offset = HEADER_BYTES; offset < size; offset += sample.length) {
    sample.copy(template, offset, 0, Math.min(sample.length, size - offset));
  }
  return template;
}

function stampFrame(template, seq, sentAtNs) {
  const buf = Buffer.from(template);
  buf.writeUInt32BE(seq, 0);
  buf.writeBigUInt64BE(sentAtNs, 4);
  buf.writeUInt32BE(buf.byteLength, 12);
  return buf;
}

function parseFrameHeader(buf) {
  const view = buf instanceof Uint8Array
    ? Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength)
    : Buffer.from(buf);
  return {
    seq: view.readUInt32BE(0),
    sentAtNs: view.readBigUInt64BE(4),
    declaredLength: view.readUInt32BE(12),
    actualLength: view.byteLength,
  };
}

/**
 * Encodes a binary RFC 6455 WebSocket frame.
 * @param {Buffer | Uint8Array} payload
 * @param {{ masked?: boolean, opcode?: number }} [options]
 * @returns {Buffer}
 */
export function encodeWsFrame(payload, options = {}) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  const masked = Boolean(options.masked);
  const opcode = options.opcode ?? 0x02;
  const len = data.byteLength;

  let headerLen = 2;
  if (len >= 126 && len < 65_536) headerLen += 2;
  else if (len >= 65_536) headerLen += 8;

  const maskLen = masked ? 4 : 0;
  const frame = Buffer.allocUnsafe(headerLen + maskLen + len);
  frame[0] = 0x80 | (opcode & 0x0f);

  let offset = 2;
  if (len < 126) {
    frame[1] = (masked ? 0x80 : 0x00) | len;
  } else if (len < 65_536) {
    frame[1] = (masked ? 0x80 : 0x00) | 126;
    frame.writeUInt16BE(len, 2);
    offset = 4;
  } else {
    frame[1] = (masked ? 0x80 : 0x00) | 127;
    frame.writeBigUInt64BE(BigInt(len), 2);
    offset = 10;
  }

  if (masked) {
    const mask = randomBytes(4);
    mask.copy(frame, offset);
    offset += 4;
    for (let i = 0; i < len; i += 1) {
      frame[offset + i] = data[i] ^ mask[i & 3];
    }
  } else {
    data.copy(frame, offset);
  }
  return frame;
}

/**
 * Incrementally decodes complete RFC 6455 frames from a TCP byte buffer.
 * @param {Buffer} buffer
 * @returns {{ frames: Array<{ opcode: number, payload: Buffer }>, remainder: Buffer }}
 */
export function decodeWsFrames(buffer) {
  const frames = [];
  let offset = 0;

  while (offset + 2 <= buffer.byteLength) {
    const first = buffer[offset];
    const second = buffer[offset + 1];
    const opcode = first & 0x0f;
    const masked = (second & 0x80) !== 0;
    let payloadLen = second & 0x7f;
    let headerLen = 2;

    if (payloadLen === 126) {
      if (offset + 4 > buffer.byteLength) break;
      payloadLen = buffer.readUInt16BE(offset + 2);
      headerLen = 4;
    } else if (payloadLen === 127) {
      if (offset + 10 > buffer.byteLength) break;
      payloadLen = Number(buffer.readBigUInt64BE(offset + 2));
      headerLen = 10;
    }

    const maskLen = masked ? 4 : 0;
    const totalLen = headerLen + maskLen + payloadLen;
    if (offset + totalLen > buffer.byteLength) break;

    const payloadStart = offset + headerLen + maskLen;
    let payload;
    if (masked) {
      const maskStart = offset + headerLen;
      payload = Buffer.allocUnsafe(payloadLen);
      for (let i = 0; i < payloadLen; i += 1) {
        payload[i] = buffer[payloadStart + i] ^ buffer[maskStart + (i & 3)];
      }
    } else {
      payload = Buffer.from(buffer.subarray(payloadStart, payloadStart + payloadLen));
    }

    frames.push({ opcode, payload });
    offset += totalLen;
  }

  const remainder = offset === 0
    ? buffer
    : offset >= buffer.byteLength
      ? Buffer.alloc(0)
      : Buffer.from(buffer.subarray(offset));
  return { frames, remainder };
}

function buildResult(transport, payloadBytes, frames, durationMs, latenciesUs, integrityOk) {
  const safeDurationMs = Math.max(durationMs, 0.001);
  const totalBytes = payloadBytes * frames;
  const throughputMiBPerSec = (totalBytes / (1024 * 1024)) / (safeDurationMs / 1000);
  const framesPerSec = frames / (safeDurationMs / 1000);
  return {
    transport,
    payloadBytes,
    frames,
    totalBytes,
    durationMs: round(safeDurationMs),
    throughputMiBPerSec: round(throughputMiBPerSec, 2),
    framesPerSec: round(framesPerSec, 1),
    latencyUs: computeLatencyStats(latenciesUs),
    integrityOk,
  };
}

async function benchMessagePort(payloadBytes, framesPerBurst, warmupFrames) {
  const { port1, port2 } = new MessageChannel();
  const template = createTerminalPayloadTemplate(payloadBytes);
  const totalFrames = warmupFrames + framesPerBurst;
  const latenciesUs = [];
  let expectedSeq = 0;
  let integrityOk = true;
  let measuredStartMs = 0;

  try {
    const done = new Promise((resolve) => {
      port2.on("message", (frame) => {
        const nowNs = process.hrtime.bigint();
        const { seq, sentAtNs, declaredLength, actualLength } = parseFrameHeader(frame.chunk);
        if (seq !== expectedSeq || declaredLength !== payloadBytes || actualLength !== payloadBytes) {
          integrityOk = false;
        }
        expectedSeq += 1;
        if (seq >= warmupFrames) {
          const latencyUs = Math.max(0, Number(nowNs - sentAtNs) / 1_000);
          latenciesUs.push(latencyUs);
        }
        if (expectedSeq === totalFrames) {
          resolve(performance.now() - measuredStartMs);
        }
      });
    });

    for (let seq = 0; seq < totalFrames; seq += 1) {
      if (seq === warmupFrames) measuredStartMs = performance.now();
      const chunk = stampFrame(template, seq, process.hrtime.bigint());
      port1.postMessage({ channel: "terminal:data", chunk });
    }

    const durationMs = await done;
    return buildResult("message-port", payloadBytes, framesPerBurst, durationMs, latenciesUs, integrityOk);
  } finally {
    port1.close();
    port2.close();
  }
}

async function benchStructuredCloneIpc(payloadBytes, framesPerBurst, warmupFrames) {
  const template = createTerminalPayloadTemplate(payloadBytes);
  const totalFrames = warmupFrames + framesPerBurst;
  const latenciesUs = [];
  let expectedSeq = 0;
  let integrityOk = true;
  let measuredStartMs = 0;

  const done = new Promise((resolve) => {
    const deliver = (envelope) => {
      // Simulate Electron ipcMain -> Mojo structured serialization -> ipcRenderer deserialization hop.
      const wire = v8.serialize(structuredClone(envelope));
      setImmediate(() => {
        const decoded = v8.deserialize(wire);
        const nowNs = process.hrtime.bigint();
        const { seq, sentAtNs, declaredLength, actualLength } = parseFrameHeader(decoded.chunk);
        if (seq !== expectedSeq || declaredLength !== payloadBytes || actualLength !== payloadBytes) {
          integrityOk = false;
        }
        expectedSeq += 1;
        if (seq >= warmupFrames) {
          const latencyUs = Math.max(0, Number(nowNs - sentAtNs) / 1_000);
          latenciesUs.push(latencyUs);
        }
        if (expectedSeq === totalFrames) {
          resolve(performance.now() - measuredStartMs);
        }
      });
    };

    for (let seq = 0; seq < totalFrames; seq += 1) {
      if (seq === warmupFrames) measuredStartMs = performance.now();
      const chunk = stampFrame(template, seq, process.hrtime.bigint());
      deliver({ channel: "terminal:data", chunk });
    }
  });

  const durationMs = await done;
  return buildResult("structured-clone-ipc", payloadBytes, framesPerBurst, durationMs, latenciesUs, integrityOk);
}

async function writeWithBackpressure(socket, chunk) {
  if (!socket.write(chunk)) {
    await new Promise((resolve) => socket.once("drain", resolve));
  }
}

async function benchLoopbackWs(payloadBytes, framesPerBurst, warmupFrames) {
  const template = createTerminalPayloadTemplate(payloadBytes);
  const totalFrames = warmupFrames + framesPerBurst;
  const latenciesUs = [];
  let expectedSeq = 0;
  let integrityOk = true;
  let measuredStartMs = 0;

  let serverSocket = null;
  let serverReadyResolve;
  const serverReady = new Promise((resolve) => { serverReadyResolve = resolve; });

  const server = net.createServer((socket) => {
    socket.setNoDelay(true);
    let handshakeBuf = "";
    const onHandshake = (chunk) => {
      handshakeBuf += chunk.toString("latin1");
      const endIndex = handshakeBuf.indexOf("\r\n\r\n");
      if (endIndex === -1) return;
      socket.removeListener("data", onHandshake);
      const match = /Sec-WebSocket-Key:\s*([^\r\n]+)/i.exec(handshakeBuf);
      const key = match ? match[1].trim() : "";
      const accept = createHash("sha1").update(key + WS_MAGIC_GUID).digest("base64");
      socket.write(
        "HTTP/1.1 101 Switching Protocols\r\n" +
        "Upgrade: websocket\r\n" +
        "Connection: Upgrade\r\n" +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
      );
      serverSocket = socket;
      serverReadyResolve();
    };
    socket.on("data", onHandshake);
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });

  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  const client = net.createConnection({ host: "127.0.0.1", port });
  client.setNoDelay(true);

  try {
    let clientUpgraded = false;
    let clientBuf = Buffer.alloc(0);

    const done = new Promise((resolve, reject) => {
      client.once("error", reject);
      client.on("data", (chunk) => {
        clientBuf = clientBuf.byteLength === 0 ? Buffer.from(chunk) : Buffer.concat([clientBuf, chunk]);
        if (!clientUpgraded) {
          const idx = clientBuf.indexOf("\r\n\r\n");
          if (idx === -1) return;
          clientUpgraded = true;
          clientBuf = Buffer.from(clientBuf.subarray(idx + 4));
          if (clientBuf.byteLength === 0) return;
        }
        const { frames, remainder } = decodeWsFrames(clientBuf);
        clientBuf = remainder;
        for (const frame of frames) {
          const nowNs = process.hrtime.bigint();
          const { seq, sentAtNs, declaredLength, actualLength } = parseFrameHeader(frame.payload);
          if (seq !== expectedSeq || declaredLength !== payloadBytes || actualLength !== payloadBytes) {
            integrityOk = false;
          }
          expectedSeq += 1;
          if (seq >= warmupFrames) {
            const latencyUs = Math.max(0, Number(nowNs - sentAtNs) / 1_000);
            latenciesUs.push(latencyUs);
          }
          if (expectedSeq === totalFrames) {
            resolve(performance.now() - measuredStartMs);
          }
        }
      });
    });

    await new Promise((resolve, reject) => {
      client.once("error", reject);
      client.once("connect", resolve);
    });

    const wsKey = randomBytes(16).toString("base64");
    client.write(
      "GET /terminal HTTP/1.1\r\n" +
      `Host: 127.0.0.1:${port}\r\n` +
      "Upgrade: websocket\r\n" +
      "Connection: Upgrade\r\n" +
      `Sec-WebSocket-Key: ${wsKey}\r\n` +
      "Sec-WebSocket-Version: 13\r\n\r\n",
    );

    await serverReady;

    for (let seq = 0; seq < totalFrames; seq += 1) {
      if (seq === warmupFrames) measuredStartMs = performance.now();
      const payload = stampFrame(template, seq, process.hrtime.bigint());
      const frame = encodeWsFrame(payload, { masked: false, opcode: 0x02 });
      await writeWithBackpressure(serverSocket, frame);
    }

    const durationMs = await done;
    return buildResult("loopback-ws", payloadBytes, framesPerBurst, durationMs, latenciesUs, integrityOk);
  } finally {
    client.destroy();
    serverSocket?.destroy();
    await new Promise((resolve) => server.close(() => resolve()));
  }
}

function buildComparison(results, payloadSizes) {
  const bySize = [];
  let messagePortWinsCount = 0;

  for (const payloadBytes of payloadSizes) {
    const mp = results.find((r) => r.payloadBytes === payloadBytes && r.transport === "message-port");
    const ipc = results.find((r) => r.payloadBytes === payloadBytes && r.transport === "structured-clone-ipc");
    const ws = results.find((r) => r.payloadBytes === payloadBytes && r.transport === "loopback-ws");
    if (!mp || !ipc || !ws) continue;

    const mpVsIpcThroughputRatio = round(mp.throughputMiBPerSec / Math.max(ipc.throughputMiBPerSec, 0.001), 2);
    const mpVsWsThroughputRatio = round(mp.throughputMiBPerSec / Math.max(ws.throughputMiBPerSec, 0.001), 2);
    const mpVsWsP99LatencyRatio = round(mp.latencyUs.p99 / Math.max(ws.latencyUs.p99, 0.001), 2);

    // MessageChannelMain avoids TCP loopback port management, auth handshakes, and socket framing;
    // prefer it whenever throughput is competitive (>= 0.8x loopback WS) or p99 latency is lower.
    const messageChannelPreferred = mpVsWsThroughputRatio >= 0.8 || mpVsWsP99LatencyRatio <= 1.2;
    if (messageChannelPreferred) messagePortWinsCount += 1;

    bySize.push({
      payloadBytes,
      messagePortVsIpcThroughputRatio: mpVsIpcThroughputRatio,
      messagePortVsWsThroughputRatio: mpVsWsThroughputRatio,
      messagePortVsWsP99LatencyRatio: mpVsWsP99LatencyRatio,
      messageChannelPreferred,
    });
  }

  const preferMessageChannel = messagePortWinsCount === bySize.length;
  return {
    byPayloadSize: bySize,
    recommendation: preferMessageChannel ? "message-channel-main" : "loopback-ws",
    rationale: preferMessageChannel
      ? "MessagePort (MessageChannelMain) delivers competitive or superior burst throughput/latency without exposing a local loopback TCP port or WebSocket framing overhead."
      : "Loopback WebSocket materially outperformed MessagePort on one or more burst sizes; evaluate direct loopback WS streaming for heavy PTY bursts.",
  };
}

/**
 * Runs the WP-00 transport benchmark across all configured burst sizes.
 * @param {{ payloadSizes?: number[], framesPerBurst?: number, warmupFrames?: number }} [options]
 */
export async function runTransportBenchmark(options = {}) {
  const payloadSizes = options.payloadSizes?.length ? options.payloadSizes : [...DEFAULT_PAYLOAD_SIZES];
  const framesPerBurst = options.framesPerBurst ?? DEFAULT_FRAMES_PER_BURST;
  const warmupFrames = options.warmupFrames ?? DEFAULT_WARMUP_FRAMES;

  const results = [];
  for (const payloadBytes of payloadSizes) {
    results.push(await benchMessagePort(payloadBytes, framesPerBurst, warmupFrames));
    results.push(await benchStructuredCloneIpc(payloadBytes, framesPerBurst, warmupFrames));
    results.push(await benchLoopbackWs(payloadBytes, framesPerBurst, warmupFrames));
  }

  return {
    schemaVersion: 1,
    benchmark: "wp-00-transport",
    generatedAt: new Date().toISOString(),
    environment: {
      nodeVersion: process.version,
      platform: process.platform,
      arch: process.arch,
      cpuCount: os.cpus().length,
    },
    config: {
      payloadSizes,
      framesPerBurst,
      warmupFrames,
    },
    results,
    comparison: buildComparison(results, payloadSizes),
  };
}

/**
 * Parses CLI flags: --frames <n> --warmup <n> --sizes <csv> --out <path>
 * @param {string[]} argv
 */
export function parseArgs(argv) {
  const parsed = {
    framesPerBurst: DEFAULT_FRAMES_PER_BURST,
    warmupFrames: DEFAULT_WARMUP_FRAMES,
    payloadSizes: [...DEFAULT_PAYLOAD_SIZES],
    outPath: null,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = argv[i + 1];
    if (arg === "--frames" && next) {
      const value = Number.parseInt(next, 10);
      if (Number.isFinite(value) && value > 0) parsed.framesPerBurst = value;
      i += 1;
    } else if (arg === "--warmup" && next) {
      const value = Number.parseInt(next, 10);
      if (Number.isFinite(value) && value >= 0) parsed.warmupFrames = value;
      i += 1;
    } else if (arg === "--sizes" && next) {
      const sizes = next
        .split(",")
        .map((part) => Number.parseInt(part.trim(), 10))
        .filter((value) => Number.isFinite(value) && value >= HEADER_BYTES);
      if (sizes.length > 0) parsed.payloadSizes = sizes;
      i += 1;
    } else if (arg === "--out" && next) {
      parsed.outPath = next;
      i += 1;
    }
  }
  return parsed;
}

const isDirectExecution = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isDirectExecution) {
  const args = parseArgs(process.argv.slice(2));
  const report = await runTransportBenchmark({
    payloadSizes: args.payloadSizes,
    framesPerBurst: args.framesPerBurst,
    warmupFrames: args.warmupFrames,
  });
  const json = `${JSON.stringify(report, null, 2)}\n`;
  if (args.outPath) {
    await writeFile(args.outPath, json, "utf8");
  } else {
    process.stdout.write(json);
  }
}
