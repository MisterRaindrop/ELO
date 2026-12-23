import { TextDecoder } from "node:util";

export const StreamKind = {
  DATA: 0x01,
  CONTROL_JSON: 0x02,
  ATTACH_BARRIER: 0x03,
  VIEWPORT_SNAPSHOT: 0x04,
  SCROLLBACK_PAGE: 0x05,
  CREDIT_ACK: 0x06,
} as const;

export type StreamKind = typeof StreamKind[keyof typeof StreamKind];

const BODY_HEADER = 11;
const MAX_SID = 128;
const payloadLimits: Readonly<Partial<Record<number, number>>> = {
  [StreamKind.DATA]: 1024 * 1024,
  [StreamKind.CONTROL_JSON]: 256 * 1024,
  [StreamKind.ATTACH_BARRIER]: 64 * 1024,
  [StreamKind.VIEWPORT_SNAPSHOT]: 4 * 1024 * 1024,
  [StreamKind.SCROLLBACK_PAGE]: 4 * 1024 * 1024,
  [StreamKind.CREDIT_ACK]: 64 * 1024,
};

const utf8 = new TextDecoder("utf8", { fatal: true, ignoreBOM: true });

export type StreamFrame = { kind: StreamKind; sessionId: string; seq: bigint; payload: Buffer };

function payloadLimit(kind: number): number {
  const limit = payloadLimits[kind];
  if (limit === undefined) throw new Error("Unknown binary stream frame kind");
  return limit;
}

export function encodeStreamFrame({ kind, sessionId, seq, payload }: StreamFrame): Buffer {
  const sid = Buffer.from(sessionId);
  if (sid.length > MAX_SID || utf8.decode(sid) !== sessionId || payload.length > payloadLimit(kind)) {
    throw new Error("Binary stream frame exceeds its limit or has an invalid session ID");
  }
  const len = BODY_HEADER + sid.length + payload.length;
  const frame = Buffer.allocUnsafe(4 + len);
  frame.writeUInt32BE(len);
  frame[4] = kind;
  frame.writeUInt16BE(sid.length, 5);
  frame.writeBigUInt64BE(seq, 7);
  sid.copy(frame, 15);
  payload.copy(frame, 15 + sid.length);
  return frame;
}

/** Decode fixed fields and the UTF-8 ID before allocating a payload buffer. */
export class StreamFrameDecoder {
  private readonly header = Buffer.allocUnsafe(4 + BODY_HEADER + MAX_SID);
  private used = 0;
  private need = 4;
  private payload: Buffer | undefined;
  private frame: Omit<StreamFrame, "payload"> | undefined;

  constructor(private readonly emit: (frame: StreamFrame) => void) {}

  feed(chunk: Buffer): void {
    let at = 0;
    while (at < chunk.length) {
      const count = Math.min(this.need - this.used, chunk.length - at);
      chunk.copy(this.payload ?? this.header, this.used, at, at + count);
      this.used += count;
      at += count;
      if (this.used !== this.need) continue;
      if (this.payload) {
        this.finish(this.payload);
        continue;
      }
      const len = this.header.readUInt32BE(0);
      if (this.need === 4) {
        if (len < BODY_HEADER) throw new Error("Binary stream frame header is truncated");
        this.need = 5;
        continue;
      }
      const kind = this.header[4] as StreamKind;
      const limit = payloadLimit(kind);
      if (this.need === 5) {
        if (len > BODY_HEADER + MAX_SID + limit) throw new Error("Binary stream frame exceeds its limit");
        this.need = 7;
        continue;
      }
      const sidLen = this.header.readUInt16BE(5);
      const payloadBytes = len - BODY_HEADER - sidLen;
      if (this.need === 7) {
        if (sidLen > MAX_SID || payloadBytes < 0) throw new Error("Invalid binary stream session ID length");
        if (payloadBytes > limit) throw new Error("Binary stream payload exceeds its limit");
        this.need = 15 + sidLen;
        continue;
      }
      const sessionId = utf8.decode(this.header.subarray(15, 15 + sidLen));
      this.frame = { kind, sessionId, seq: this.header.readBigUInt64BE(7) };
      this.used = 0;
      if (payloadBytes === 0) this.finish(Buffer.alloc(0));
      else {
        this.payload = Buffer.allocUnsafe(payloadBytes);
        this.need = payloadBytes;
      }
    }
  }

  private finish(payload: Buffer): void {
    const frame = this.frame!;
    this.payload = undefined;
    this.frame = undefined;
    this.used = 0;
    this.need = 4;
    this.emit({ ...frame, payload });
  }
}
