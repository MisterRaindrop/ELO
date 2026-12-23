import { EventEmitter } from "node:events";
import type { NoiseTransport } from "./noise-nk";

export const MUX_WINDOW = 128 * 1024;
// Four full DATA frames charge 144 KiB against the Go Relay's 256 KiB pair budget.
export const MAX_SESSION_INFLIGHT_DATA = 128 * 1024;
export const MUX_SESSION_BUFFER = 2 * 1024 * 1024;
export const MUX_MAX_STREAMS = 16;
export const MUX_MAX_PAYLOAD = 65_509;
const CHUNK = 32 * 1024;
const PAGE = 4 * 1024;
const MAX_CONTROL = 256;
const HEADER = 9;

export enum MuxType {
  Open = 1,
  Data,
  Window,
  Fin,
  Rst,
  Ping,
  Pong,
  OpenAck,
}

export interface MuxFrame {
  type: MuxType;
  streamId: number;
  value: number;
  payload?: Uint8Array;
}

function validateFrame({ type, streamId, value, payload }: MuxFrame): void {
  const size = payload?.length ?? 0;
  if (!Number.isInteger(type) || type < MuxType.Open || type > MuxType.OpenAck ||
      !Number.isInteger(streamId) || streamId < 0 || streamId > 0xffff_ffff ||
      !Number.isInteger(value) || value < 0 || value > 0xffff_ffff) {
    throw new Error("Invalid StreamMux header");
  }
  if (type === MuxType.Ping || type === MuxType.Pong) {
    if (streamId !== 0 || size !== 0) throw new Error("Invalid StreamMux heartbeat");
    return;
  }
  if (streamId === 0) throw new Error("Invalid StreamMux stream ID");
  if (type === MuxType.Data) {
    if (size === 0 || size > MUX_MAX_PAYLOAD || value !== 0) throw new Error("Invalid StreamMux DATA");
    return;
  }
  if (size !== 0 || (type === MuxType.Fin && value !== 0) ||
      ((type === MuxType.Open || type === MuxType.OpenAck || type === MuxType.Window) &&
        (value === 0 || value > MUX_WINDOW))) {
    throw new Error("Invalid StreamMux control frame");
  }
}

export function encodeMuxFrame(frame: MuxFrame): Buffer {
  validateFrame(frame);
  const bytes = Buffer.allocUnsafe(HEADER + (frame.payload?.length ?? 0));
  bytes[0] = frame.type;
  bytes.writeUInt32BE(frame.streamId, 1);
  bytes.writeUInt32BE(frame.value, 5);
  if (frame.payload) bytes.set(frame.payload, HEADER);
  return bytes;
}

export function decodeMuxFrame(bytes: Uint8Array): MuxFrame {
  if (bytes.length < HEADER || bytes.length > HEADER + MUX_MAX_PAYLOAD) throw new Error("Invalid StreamMux frame size");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const frame = { type: bytes[0], streamId: view.getUint32(1), value: view.getUint32(5), payload: bytes.subarray(HEADER) };
  validateFrame(frame);
  return frame;
}

export interface MuxTransport {
  send(message: Buffer): Promise<void>;
  close(error?: Error): void;
}

type PendingWrite = {
  data: Uint8Array;
  offset: number;
  resolve: () => void;
  reject: (error: Error) => void;
};

type PendingFin = Omit<PendingWrite, "data" | "offset">;
type Page = { bytes: Buffer; start: number; end: number };

export class RelayMuxStream extends EventEmitter {
  private readonly received: Page[] = [];
  private buffered = 0;
  private delivered = 0;
  private localFin = false;
  private remoteFin = false;
  private failure?: Error;
  private write?: PendingWrite;
  private ending?: PendingFin;
  private sendCredit = 0;
  private sendWindow = 0;
  private receiveCredit = 0;
  private acked = false;
  /** @internal DATA sent but not yet credited by the peer. */
  inflightSent = 0;

  constructor(readonly id: number, private readonly session: StreamMuxSession) {
    super();
  }

  get ended(): boolean { return this.remoteFin && this.buffered === 0; }
  get writableEnded(): boolean { return this.localFin; }
  get error(): Error | undefined { return this.failure; }
  // Duplex.writableLength already counts the whole active write, so subtract its sent prefix to
  // account for it once. Clamp when the reader has credited part of that prefix.
  get unacknowledgedWriteBytes(): number {
    return Math.max(0, this.inflightSent - (this.write?.offset ?? 0));
  }

  send(data: Uint8Array): Promise<void> {
    if (this.failure) return Promise.reject(this.failure);
    if (this.localFin || this.ending || this.write) return Promise.reject(new Error("StreamMux stream cannot accept a write"));
    if (data.length === 0) return Promise.resolve();
    return new Promise((resolve, reject) => {
      this.write = { data, offset: 0, resolve, reject };
      this.session.schedule(this);
    });
  }

  end(): Promise<void> {
    if (this.failure) return Promise.reject(this.failure);
    if (this.localFin) return Promise.resolve();
    if (this.ending) return Promise.reject(new Error("StreamMux FIN already queued"));
    return new Promise((resolve, reject) => {
      this.ending = { resolve, reject };
      this.session.schedule(this);
    });
  }

  reset(code = 1): void {
    this.session.reset(this, code);
  }

  // take() hands bytes to the adapter. Only acknowledge() returns credit,
  // after the adapter's consumer has actually read them.
  take(max: number): Buffer | undefined {
    if (max <= 0 || this.buffered === 0) return undefined;
    const size = Math.min(max, this.buffered);
    const result = Buffer.allocUnsafe(size);
    for (let offset = 0; offset < size;) {
      const page = this.received[0];
      const count = Math.min(page.end - page.start, size - offset);
      page.bytes.copy(result, offset, page.start, page.start + count);
      offset += count;
      page.start += count;
      if (page.start === page.end) this.received.shift();
    }
    this.buffered -= size;
    this.delivered += size;
    return result;
  }

  acknowledge(bytes: number): void {
    if (this.failure) return;
    if (!Number.isInteger(bytes) || bytes <= 0 || bytes > this.delivered) throw new Error("Invalid StreamMux consumption");
    this.delivered -= bytes;
    this.session.release(bytes);
    if (!this.remoteFin) this.session.window(this, bytes);
    this.retireIfDone();
  }

  read(max = CHUNK): Buffer | undefined {
    const bytes = this.take(max);
    if (bytes) this.acknowledge(bytes.length);
    return bytes;
  }

  /** @internal Called by the owning session. */
  accept(window: number): void {
    if (this.acked) throw new Error("Duplicate StreamMux OPEN_ACK");
    this.acked = true;
    this.sendCredit = this.sendWindow = window;
    this.session.schedule(this);
    this.emit("open");
  }

  /** @internal */
  addCredit(bytes: number): void {
    if (!this.acked || bytes > this.sendWindow - this.sendCredit) throw new Error("Invalid StreamMux credit");
    this.sendCredit += bytes;
  }

  /** @internal */
  grant(bytes: number): void { this.receiveCredit += bytes; }

  /** @internal */
  receive(data: Uint8Array): void {
    if (!this.acked || this.remoteFin || data.length > this.receiveCredit || !this.session.reserve(data.length)) {
      throw new Error("StreamMux receive window exceeded");
    }
    this.receiveCredit -= data.length;
    this.buffered += data.length;
    for (let offset = 0; offset < data.length;) {
      let page = this.received.at(-1);
      if (!page || page.end === PAGE) {
        page = { bytes: Buffer.allocUnsafe(PAGE), start: 0, end: 0 };
        this.received.push(page);
      }
      const count = Math.min(PAGE - page.end, data.length - offset);
      page.bytes.set(data.subarray(offset, offset + count), page.end);
      page.end += count;
      offset += count;
    }
    this.emit("readable");
  }

  /** @internal */
  receiveFin(): void {
    if (!this.acked || this.remoteFin) throw new Error("Invalid StreamMux FIN");
    this.remoteFin = true;
    this.emit("readable");
    this.retireIfDone();
  }

  /** @internal */
  fail(error: Error): void {
    if (this.failure) return;
    this.failure = error;
    this.session.release(this.buffered + this.delivered);
    this.buffered = this.delivered = 0;
    this.received.length = 0;
    this.write?.reject(error);
    this.ending?.reject(error);
    this.write = this.ending = undefined;
    this.emit("reset", error);
  }

  /** @internal */
  get runnable(): boolean {
    return this.acked && (this.write ? this.sendCredit > 0 && this.write.offset < this.write.data.length : !!this.ending);
  }

  /** @internal */
  get finReady(): boolean { return this.acked && !this.write && !!this.ending; }

  /** @internal */
  next(availableData: number): { frame: MuxFrame; sent: () => void } {
    if (this.write) {
      const write = this.write;
      const length = Math.min(CHUNK, write.data.length - write.offset, this.sendCredit, availableData);
      const payload = write.data.subarray(write.offset, write.offset + length);
      write.offset += length;
      this.sendCredit -= length;
      this.inflightSent += length;
      return {
        frame: { type: MuxType.Data, streamId: this.id, value: 0, payload },
        sent: () => {
          if (write.offset === write.data.length && this.write === write) {
            this.write = undefined;
            write.resolve();
          }
        },
      };
    }
    return {
      frame: { type: MuxType.Fin, streamId: this.id, value: 0 },
      sent: () => {
        if (!this.ending) return;
        this.localFin = true;
        this.ending.resolve();
        this.ending = undefined;
        this.retireIfDone();
      },
    };
  }

  private retireIfDone(): void {
    if (this.localFin && this.ended && this.delivered === 0) this.session.retire(this);
  }
}

export class StreamMuxSession extends EventEmitter {
  private readonly streams = new Map<number, RelayMuxStream>();
  private readonly controls: MuxFrame[] = [];
  private readonly windows = new Map<number, MuxFrame>();
  private readonly ready = new Set<RelayMuxStream>();
  private lastId = 0;
  private buffered = 0;
  private sessionInflightData = 0;
  private sending = false;
  private failure?: Error;

  constructor(
    private readonly role: "initiator" | "responder",
    private readonly noise: NoiseTransport,
    private readonly transport: MuxTransport,
  ) { super(); }

  open(): RelayMuxStream {
    if (this.failure) throw this.failure;
    if (this.role !== "initiator" || this.streams.size >= MUX_MAX_STREAMS || this.lastId >= 0xffff_ffff) {
      throw new Error("StreamMux cannot open another stream");
    }
    this.lastId = this.lastId ? this.lastId + 2 : 1;
    const stream = this.create(this.lastId);
    this.control({ type: MuxType.Open, streamId: stream.id, value: MUX_WINDOW });
    return stream;
  }

  ping(value = 0): void {
    this.control({ type: MuxType.Ping, streamId: 0, value });
  }

  receive(message: Uint8Array): void {
    if (this.failure) return;
    try {
      const { type, streamId, value, payload } = decodeMuxFrame(this.noise.open(message));
      if (type === MuxType.Ping) {
        this.control({ type: MuxType.Pong, streamId: 0, value });
      } else if (type === MuxType.Pong) {
        this.emit("pong", value);
      } else if (type === MuxType.Open) {
        if (this.role !== "responder" || streamId <= this.lastId || streamId % 2 !== 1) {
          throw new Error("Invalid StreamMux OPEN");
        }
        this.lastId = streamId;
        if (this.streams.size >= MUX_MAX_STREAMS) {
          this.control({ type: MuxType.Rst, streamId, value: 1 });
          return;
        }
        const stream = this.create(streamId);
        this.control({ type: MuxType.OpenAck, streamId, value: MUX_WINDOW });
        stream.accept(value);
        this.emit("stream", stream);
      } else {
        const stream = this.streams.get(streamId);
        if (!stream) {
          if (streamId > this.lastId || streamId % 2 !== 1) throw new Error("Unknown StreamMux stream");
          return; // A reset can cross already in-flight frames.
        }
        switch (type) {
          case MuxType.OpenAck:
            if (this.role !== "initiator") throw new Error("Unexpected StreamMux OPEN_ACK");
            stream.accept(value);
            break;
          case MuxType.Data: stream.receive(payload!); break;
          case MuxType.Window:
            stream.addCredit(value);
            this.releaseInflightData(stream, Math.min(stream.inflightSent, value));
            this.schedule(stream);
            this.kick();
            break;
          case MuxType.Fin: stream.receiveFin(); break;
          case MuxType.Rst:
            this.retire(stream);
            stream.fail(new Error(`StreamMux reset (${value})`));
            break;
        }
      }
    } catch (error) {
      this.close(error instanceof Error ? error : new Error(String(error)));
    }
  }

  close(error = new Error("StreamMux session closed")): void {
    if (this.failure) return;
    this.failure = error;
    this.controls.length = 0;
    this.windows.clear();
    this.ready.clear();
    const streams = [...this.streams.values()];
    this.streams.clear();
    for (const stream of streams) {
      this.releaseInflightData(stream, stream.inflightSent);
      stream.fail(error);
    }
    this.noise.close();
    this.transport.close(error);
    this.emit("close", error);
  }

  /** @internal */
  schedule(stream: RelayMuxStream): void {
    if (this.streams.get(stream.id) !== stream || !stream.runnable) return;
    this.ready.add(stream);
    this.kick();
  }

  /** @internal */
  reserve(bytes: number): boolean {
    if (this.buffered + bytes > MUX_SESSION_BUFFER) return false;
    this.buffered += bytes;
    return true;
  }

  /** @internal */
  release(bytes: number): void { this.buffered -= bytes; }

  /** @internal */
  window(stream: RelayMuxStream, bytes: number): void {
    const pending = this.windows.get(stream.id);
    if (pending) {
      pending.value += bytes;
    } else {
      const frame = { type: MuxType.Window, streamId: stream.id, value: bytes };
      this.windows.set(stream.id, frame);
      this.control(frame);
    }
  }

  /** @internal */
  reset(stream: RelayMuxStream, code: number): void {
    if (this.streams.get(stream.id) !== stream) return;
    this.retire(stream);
    this.control({ type: MuxType.Rst, streamId: stream.id, value: code });
    stream.fail(new Error(`StreamMux reset (${code})`));
  }

  /** @internal */
  retire(stream: RelayMuxStream): void {
    this.streams.delete(stream.id);
    this.ready.delete(stream);
    this.windows.delete(stream.id);
    // Preserve OPEN if it was queued just before a local reset.
    for (let i = this.controls.length - 1; i >= 0; i -= 1) {
      const frame = this.controls[i];
      if (frame.streamId === stream.id && frame.type !== MuxType.Open) this.controls.splice(i, 1);
    }
    this.releaseInflightData(stream, stream.inflightSent);
    this.kick();
  }

  private releaseInflightData(stream: RelayMuxStream, bytes: number): void {
    stream.inflightSent -= bytes;
    this.sessionInflightData -= bytes;
  }

  private create(id: number): RelayMuxStream {
    const stream = new RelayMuxStream(id, this);
    this.streams.set(id, stream);
    return stream;
  }

  private control(frame: MuxFrame): void {
    if (this.failure) return;
    if (this.controls.length >= MAX_CONTROL) {
      this.close(new Error("StreamMux control queue exhausted"));
      return;
    }
    this.controls.push(frame);
    this.kick();
  }

  private kick(): void {
    if (this.sending || this.failure) return;
    this.sending = true;
    queueMicrotask(() => void this.drain());
  }

  private async drain(): Promise<void> {
    try {
      while (!this.failure) {
        const control = this.controls.shift();
        if (control) {
          if (control.type === MuxType.Window) {
            this.windows.delete(control.streamId);
          }
          if (control.type === MuxType.Open || control.type === MuxType.OpenAck || control.type === MuxType.Window) {
            this.streams.get(control.streamId)?.grant(control.value);
          }
          await this.transport.send(this.noise.seal(encodeMuxFrame(control)));
          continue;
        }
        const availableData = Math.max(0, MAX_SESSION_INFLIGHT_DATA - this.sessionInflightData);
        // FIN can bypass blocked DATA once its own stream's writes have finished.
        const stream = [...this.ready].find((candidate) => candidate.finReady)
          ?? (availableData > 0 ? this.ready.values().next().value : undefined);
        if (!stream) break;
        this.ready.delete(stream);
        if (!stream.runnable) continue;
        const frame = stream.next(availableData);
        this.sessionInflightData += frame.frame.payload?.length ?? 0;
        await this.transport.send(this.noise.seal(encodeMuxFrame(frame.frame)));
        frame.sent();
        this.schedule(stream);
      }
    } catch (error) {
      this.close(error instanceof Error ? error : new Error(String(error)));
    } finally {
      this.sending = false;
    }
  }
}
