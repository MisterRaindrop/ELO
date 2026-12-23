import { readFileSync } from "node:fs";
import { createCipheriv } from "node:crypto";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { x25519 } from "@noble/curves/ed25519.js";
import {
  buildNoisePrologue, NoiseNKInitiator, noiseNonce, respondNoiseNK, respondRelayNoise, startRelayNoise,
} from "./noise-nk";
import { decodeMuxFrame, encodeMuxFrame } from "./stream-mux";

const fixture = JSON.parse(readFileSync(new URL("../../../../tests/fixtures/moshi-noise-nk-vectors.json", import.meta.url), "utf8"));
const bytes = (hex: string) => Buffer.from(hex, "hex");
const entropy = vi.hoisted(() => ({ next: undefined as Buffer<ArrayBuffer> | undefined }));
vi.mock(import("node:crypto"), async (importOriginal) => {
  const actual = await importOriginal();
  function randomBytes(size: number): Buffer<ArrayBuffer>;
  function randomBytes(size: number, callback: (error: Error | null, data: Buffer<ArrayBuffer>) => void): void;
  function randomBytes(size: number, callback?: (error: Error | null, data: Buffer<ArrayBuffer>) => void) {
    if (callback) return actual.randomBytes(size, callback);
    const next = entropy.next;
    if (!next) return actual.randomBytes(size);
    entropy.next = undefined;
    expect(next).toHaveLength(size);
    return next;
  }
  return { ...actual, randomBytes };
});

function withVectorEphemeral<T>(hex: string, run: () => T): T {
  entropy.next = bytes(hex);
  try {
    const result = run();
    expect(entropy.next).toBeUndefined();
    return result;
  } finally {
    entropy.next = undefined;
  }
}

const electronRequired = process.env.MOSHI_RELAY_REQUIRE_ELECTRON === "1";
describe(electronRequired ? "Noise NK rev 34 on Electron 44 BoringSSL" : "Noise NK rev 34", () => {
  if (electronRequired) {
    beforeAll(() => {
      expect(process.versions.electron).toMatch(/^44\./);
      expect(process.versions.openssl).toBe("0.0.0");
      expect(() => createCipheriv("chacha20-poly1305", Buffer.alloc(32), Buffer.alloc(12)))
        .toThrow(expect.objectContaining({ code: "ERR_CRYPTO_UNKNOWN_CIPHER" }));
    });
  }

  for (const [index, vector] of fixture.vectors.entries()) {
    it(`matches Paseo standard vector ${index + 1} in both directions`, () => {
      const prologue = bytes(vector.init_prologue);
      const init = new NoiseNKInitiator(bytes(vector.init_remote_static), prologue);
      const first = withVectorEphemeral(vector.init_ephemeral, () => init.start(bytes(vector.messages[0].payload)));
      expect(first).toEqual(bytes(vector.messages[0].ciphertext));
      const respond = withVectorEphemeral(vector.resp_ephemeral, () => respondNoiseNK(bytes(vector.resp_static), prologue, first, (payload) => {
        expect(payload).toEqual(bytes(vector.messages[0].payload));
        return bytes(vector.messages[1].payload);
      }));
      expect(respond.message).toEqual(bytes(vector.messages[1].ciphertext));
      const finished = init.finish(respond.message);
      expect(finished.payload).toEqual(bytes(vector.messages[1].payload));
      expect(finished.handshakeHash).toEqual(respond.handshakeHash);
      if (vector.handshake_hash) expect(finished.handshakeHash).toEqual(bytes(vector.handshake_hash));
      for (const [i, message] of vector.messages.slice(2).entries()) {
        const [send, receive] = i % 2 ? [respond.transport, finished.transport] : [finished.transport, respond.transport];
        const ciphertext = send.encrypt(bytes(message.payload));
        expect(ciphertext).toEqual(bytes(message.ciphertext));
        expect(receive.decrypt(ciphertext)).toEqual(bytes(message.payload));
      }
      finished.transport.close();
      respond.transport.close();
    });
  }

  it("matches the shared Moshi handshake and every mux frame", () => {
    const v = fixture.moshi;
    const keys = fixture.vectors[0];
    expect(buildNoisePrologue(v.serverId, v.kind)).toEqual(bytes(v.prologue));
    const client = withVectorEphemeral(keys.init_ephemeral,
      () => startRelayNoise(bytes(keys.init_remote_static), v.serverId, v.kind, v.offered));
    expect(client.message).toEqual(bytes(v.init));
    const server = withVectorEphemeral(keys.resp_ephemeral,
      () => respondRelayNoise(bytes(keys.resp_static), v.serverId, v.kind, client.message, v.selected));
    expect(server.message).toEqual(bytes(v.response));
    const result = client.finish(server.message);
    expect(result.handshakeHash).toEqual(bytes(v.handshakeHash));
    expect(result.selectedFlags).toBe(v.selected);
    for (const [i, frame] of v.frames.entries()) {
      const [send, receive] = i % 2 ? [server.transport, result.transport] : [result.transport, server.transport];
      const plain = encodeMuxFrame({ ...frame, payload: bytes(frame.payload ?? "") });
      expect(plain).toEqual(bytes(frame.frame));
      const wire = send.seal(plain);
      expect(wire).toEqual(bytes(frame.wire));
      expect(decodeMuxFrame(receive.open(wire))).toEqual(decodeMuxFrame(plain));
    }
  });

  it("rejects tamper, replay, and out-of-order messages without advancing the receive nonce", () => {
    const key = x25519.utils.randomSecretKey();
    const client = startRelayNoise(x25519.getPublicKey(key), "mac", "interactive");
    const reply = respondRelayNoise(key, "mac", "interactive", client.message);
    const send = client.finish(reply.message).transport;
    const first = send.seal(Buffer.of(1));
    const second = send.seal(Buffer.of(2));
    const tampered = Buffer.from(first);
    tampered[tampered.length - 1] ^= 1;
    expect(() => reply.transport.open(tampered)).toThrow();
    expect(() => reply.transport.open(second)).toThrow();
    expect(reply.transport.open(first)).toEqual(Buffer.of(1));
    expect(() => reply.transport.open(first)).toThrow();
    expect(reply.transport.open(second)).toEqual(Buffer.of(2));
    expect(send.seal(Buffer.alloc(65_518))).toHaveLength(65_535);
    expect(() => send.seal(Buffer.alloc(65_519))).toThrow();
    expect(() => reply.transport.open(Buffer.alloc(65_536, 3))).toThrow();
    send.close();
    expect(() => send.seal(Buffer.of(1))).toThrow();
    expect(noiseNonce(0x0102_0304_0506_0708n)).toEqual(bytes("000000000807060504030201"));
    expect(() => noiseNonce(0xffff_ffff_ffff_ffffn)).toThrow();
  });

  it("rejects low-order keys, cross-kind handshakes, malformed framing and unoffered flags", () => {
    const key = x25519.utils.randomSecretKey();
    expect(() => startRelayNoise(Buffer.alloc(32), "mac", "interactive")).toThrow();
    const client = startRelayNoise(x25519.getPublicKey(key), "mac", "interactive", 1);
    expect(() => respondRelayNoise(key, "mac", "video", client.message)).toThrow();
    const lowOrder = Buffer.from(client.message);
    lowOrder.fill(0, 2, 34);
    expect(() => respondRelayNoise(key, "mac", "interactive", lowOrder)).toThrow();
    expect(() => respondRelayNoise(key, "mac", "interactive", client.message.subarray(1))).toThrow();
    const invalid = respondNoiseNK(key, buildNoisePrologue("mac", "interactive"), client.message.subarray(2), () => Buffer.of(1, 2));
    expect(() => client.finish(Buffer.concat([Buffer.of(2, 1), invalid.message]))).toThrow("Unoffered");
  });
});
