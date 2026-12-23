import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { chacha20poly1305 } from "@noble/ciphers/chacha.js";
import { x25519 } from "@noble/curves/ed25519.js";

export type RelayKind = "interactive" | "bulk" | "video";
export const MAX_RELAY_MESSAGE = 65_535;
const TAG = 16;
const KEY = 32;
const MAX_NONCE = 0xffff_ffff_ffff_ffffn;
const EMPTY = Buffer.alloc(0);
const ZERO_KEY = Buffer.alloc(KEY);
const PROTOCOL = Buffer.from("Noise_NK_25519_ChaChaPoly_SHA256");
const sha256 = (...parts: Uint8Array[]) => {
  const hash = createHash("sha256");
  for (const part of parts) hash.update(part);
  return hash.digest();
};
const hmac = (key: Uint8Array, ...parts: Uint8Array[]) => {
  const mac = createHmac("sha256", key);
  for (const part of parts) mac.update(part);
  return mac.digest();
};

export function buildNoisePrologue(serverId: string, kind: RelayKind): Buffer {
  if (!serverId || serverId.includes("\0")) throw new Error("Invalid relay server ID");
  return Buffer.from(`moshi-relay-e2ee/1\0${serverId}\0${kind}`, "utf8");
}

export function noiseNonce(counter: bigint): Buffer {
  if (counter < 0 || counter >= MAX_NONCE) throw new Error("Noise nonce exhausted");
  const nonce = Buffer.alloc(12);
  nonce.writeBigUInt64LE(counter, 4);
  return nonce;
}

function dh(secret: Uint8Array, remote: Uint8Array): Uint8Array {
  const shared = x25519.getSharedSecret(secret, remote);
  if (timingSafeEqual(shared, ZERO_KEY)) {
    shared.fill(0);
    throw new Error("Invalid X25519 shared secret");
  }
  return shared;
}

function hkdf(chainingKey: Uint8Array, input: Uint8Array): [Buffer, Buffer] {
  const temporary = hmac(chainingKey, input);
  const first = hmac(temporary, Buffer.of(1));
  const second = hmac(temporary, first, Buffer.of(2));
  temporary.fill(0);
  return [first, second];
}

class NoiseCipher {
  private counter = 0n;
  constructor(private key: Uint8Array | undefined) {}

  crypt(input: Uint8Array, ad: Uint8Array, encrypt: boolean): Buffer {
    if (!this.key) throw new Error("Noise cipher is closed");
    const cipher = chacha20poly1305(this.key, noiseNonce(this.counter), ad);
    const output = encrypt ? cipher.encrypt(input) : cipher.decrypt(input);
    this.counter += 1n;
    return Buffer.from(output);
  }

  close(): void {
    this.key?.fill(0);
    this.key = undefined;
  }
}

export class NoiseTransport {
  constructor(private readonly send: NoiseCipher, private readonly receive: NoiseCipher) {}

  encrypt(plaintext: Uint8Array): Buffer {
    if (plaintext.length > MAX_RELAY_MESSAGE - 1 - TAG) throw new Error("Oversized Noise plaintext");
    return this.send.crypt(plaintext, EMPTY, true);
  }

  decrypt(ciphertext: Uint8Array): Buffer {
    if (ciphertext.length < TAG || ciphertext.length > MAX_RELAY_MESSAGE - 1) {
      throw new Error("Invalid Noise ciphertext size");
    }
    return this.receive.crypt(ciphertext, EMPTY, false);
  }

  seal(plaintext: Uint8Array): Buffer {
    return Buffer.concat([Buffer.of(3), this.encrypt(plaintext)]);
  }

  open(message: Uint8Array): Buffer {
    if (message[0] !== 3) throw new Error("Expected Noise DATA");
    return this.decrypt(message.subarray(1));
  }

  close(): void {
    this.send.close();
    this.receive.close();
  }
}

class SymmetricState {
  private hash: Buffer;
  private chainingKey: Buffer;
  private cipher?: NoiseCipher;

  constructor(prologue: Uint8Array, remoteStatic: Uint8Array) {
    if (remoteStatic.length !== KEY) throw new Error("Invalid Noise static key size");
    this.hash = Buffer.alloc(KEY);
    this.hash.set(PROTOCOL);
    this.chainingKey = Buffer.from(this.hash);
    this.mixHash(prologue);
    this.mixHash(remoteStatic);
  }

  mixHash(data: Uint8Array): void {
    this.hash = sha256(this.hash, data);
  }

  mixDH(secret: Uint8Array, pub: Uint8Array): void {
    const shared = dh(secret, pub);
    try {
      const [chainingKey, key] = hkdf(this.chainingKey, shared);
      this.chainingKey.fill(0);
      this.chainingKey = chainingKey;
      this.cipher?.close();
      this.cipher = new NoiseCipher(key);
    } finally {
      shared.fill(0);
    }
  }

  payload(input: Uint8Array, encrypt: boolean): Buffer {
    if (!this.cipher) throw new Error("Noise handshake key unavailable");
    const output = this.cipher.crypt(input, this.hash, encrypt);
    this.mixHash(encrypt ? output : input);
    return output;
  }

  finish(initiator: boolean): { transport: NoiseTransport; handshakeHash: Buffer } {
    const [first, second] = hkdf(this.chainingKey, EMPTY).map((key) => new NoiseCipher(key));
    return {
      transport: new NoiseTransport(initiator ? first : second, initiator ? second : first),
      handshakeHash: Buffer.from(this.hash),
    };
  }

  close(): void {
    this.chainingKey.fill(0);
    this.cipher?.close();
  }
}

function checkHandshake(input: Uint8Array, encrypt: boolean): void {
  const body = input.length + (encrypt ? KEY + TAG : 0);
  if (body < KEY + TAG || body > MAX_RELAY_MESSAGE - 2) throw new Error("Invalid Noise handshake size");
}

export class NoiseNKInitiator {
  private pending?: { state: SymmetricState; secret: Buffer };

  constructor(private readonly responderPublicKey: Uint8Array, private readonly prologue: Uint8Array) {}

  start(payload: Uint8Array): Buffer {
    if (this.pending) throw new Error("Noise handshake already started");
    checkHandshake(payload, true);
    const state = new SymmetricState(this.prologue, this.responderPublicKey);
    const secret = randomBytes(KEY);
    this.pending = { state, secret };
    try {
      const publicKey = x25519.getPublicKey(secret);
      state.mixHash(publicKey);
      state.mixDH(secret, this.responderPublicKey);
      return Buffer.concat([publicKey, state.payload(payload, true)]);
    } catch (error) {
      this.close();
      throw error;
    }
  }

  finish(message: Uint8Array) {
    const pending = this.pending;
    if (!pending) throw new Error("Noise handshake has no pending initiation");
    try {
      checkHandshake(message, false);
      const publicKey = message.subarray(0, KEY);
      pending.state.mixHash(publicKey);
      pending.state.mixDH(pending.secret, publicKey);
      const payload = pending.state.payload(message.subarray(KEY), false);
      return { payload, ...pending.state.finish(true) };
    } finally {
      this.close();
    }
  }

  close(): void {
    this.pending?.secret.fill(0);
    this.pending?.state.close();
    this.pending = undefined;
  }
}

export function respondNoiseNK(
  staticSecret: Uint8Array,
  prologue: Uint8Array,
  initiation: Uint8Array,
  response: (payload: Buffer) => Uint8Array,
) {
  checkHandshake(initiation, false);
  const state = new SymmetricState(prologue, x25519.getPublicKey(staticSecret));
  const secret = randomBytes(KEY);
  try {
    const remote = initiation.subarray(0, KEY);
    state.mixHash(remote);
    state.mixDH(staticSecret, remote);
    const payload = state.payload(initiation.subarray(KEY), false);
    const reply = response(payload);
    checkHandshake(reply, true);
    const publicKey = x25519.getPublicKey(secret);
    state.mixHash(publicKey);
    state.mixDH(secret, remote);
    return {
      payload,
      message: Buffer.concat([publicKey, state.payload(reply, true)]),
      ...state.finish(false),
    };
  } finally {
    secret.fill(0);
    state.close();
  }
}

function handshakeBody(message: Uint8Array, type: number): Uint8Array {
  if (message.length !== 2 + KEY + TAG + 2 || message[0] !== type || message[1] !== 1) {
    throw new Error("Invalid relay Noise handshake frame");
  }
  return message.subarray(2);
}

function flags(value: number): number {
  if (!Number.isInteger(value) || value < 0 || value > 255) throw new Error("Invalid Noise flags");
  return value;
}

function payloadFlags(payload: Uint8Array): number {
  if (payload.length !== 2 || payload[0] !== 1) throw new Error("Invalid relay Noise payload version");
  return payload[1];
}

export function startRelayNoise(
  responderPublicKey: Uint8Array, serverId: string, kind: RelayKind, offeredFlags = 0,
) {
  const initiator = new NoiseNKInitiator(responderPublicKey, buildNoisePrologue(serverId, kind));
  const message = Buffer.concat([Buffer.of(1, 1), initiator.start(Buffer.of(1, flags(offeredFlags)))]);
  return {
    message,
    finish(response: Uint8Array) {
      try {
        const result = initiator.finish(handshakeBody(response, 2));
        try {
          const selectedFlags = payloadFlags(result.payload);
          if (selectedFlags & ~offeredFlags) throw new Error("Unoffered Noise flags selected");
          return { ...result, selectedFlags };
        } catch (error) {
          result.transport.close();
          throw error;
        }
      } finally {
        initiator.close();
      }
    },
    close: () => initiator.close(),
  };
}

export function respondRelayNoise(
  staticSecret: Uint8Array, serverId: string, kind: RelayKind, initiation: Uint8Array,
  supportedFlags = 0,
) {
  let selectedFlags = 0;
  const result = respondNoiseNK(staticSecret, buildNoisePrologue(serverId, kind), handshakeBody(initiation, 1),
    (payload) => {
      selectedFlags = payloadFlags(payload) & flags(supportedFlags);
      return Buffer.of(1, selectedFlags);
    });
  return { ...result, message: Buffer.concat([Buffer.of(2, 1), result.message]), selectedFlags };
}
