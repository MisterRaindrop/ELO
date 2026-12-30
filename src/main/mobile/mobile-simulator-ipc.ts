import type { ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import { AvccFrameDropper } from "./relay/avcc-frame-dropper";
import type { RtcEvent, RtcPeer } from "./mobile-simulator-rtc";

export interface CaptureTarget { windowID: number; pid: number; bundleID: string }
type Message = Record<string, unknown>;
type Pending = { resolve(value: Message): void; reject(error: Error): void; timer: NodeJS.Timeout };

// Two inherited AF_UNIX stream pairs. See scripts/mac-window-capture/IPC.md.
// Only an explicit rtc:true in the pinned helper's ready message enables the
// PeerConnection commands. Old builds remain usable for L3.
export class SocketpairCapture implements RtcPeer {
  private readonly pending = new Map<string, Pending>();
  private readonly viewers = new Map<ServerResponse, (record: Buffer) => void>();
  private readonly parser = new AvccFrameDropper(() => 0, (record) => {
    if (record.readUInt32BE(4) & 1) this.config = record;
    for (const send of this.viewers.values()) send(record);
  });
  private config?: Buffer;
  private buffer = "";
  private serial = 0;
  private closed = false;
  private started = false;
  private startedCallback!: () => void;
  private failedCallback!: (error: Error) => void;
  readonly ready = new Promise<void>((resolve, reject) => {
    this.startedCallback = resolve;
    this.failedCallback = reject;
  });
  supportsRtc = false;

  constructor(private control: Duplex, private media: Duplex, private target: CaptureTarget,
    private codec: "h264" | "mjpeg", private terminate: () => void, private event: (event: RtcEvent) => void) {
    for (const socket of [control, media]) {
      socket.on("error", terminate).once("close", terminate).once("end", terminate);
    }
    control.setEncoding("utf8").on("data", (chunk: string) => {
      if (this.closed) return;
      try {
        this.buffer += chunk;
        let index: number;
        while ((index = this.buffer.indexOf("\n")) !== -1) {
          if (index > 1_048_576) throw Error();
          const line = this.buffer.slice(0, index);
          this.buffer = this.buffer.slice(index + 1);
          this.receive(JSON.parse(line));
          if (this.closed) return;
        }
        if (this.buffer.length > 1_048_576) throw Error();
      } catch { terminate(); }
    });
    media.on("data", (chunk: Buffer) => {
      if (this.closed) return;
      try {
        if (codec === "h264") this.parser.push(chunk);
        else for (const send of this.viewers.values()) send(chunk);
      } catch { terminate(); }
    });
  }

  private receive(message: Message) {
    if (message.type === "ready") {
      if (this.started || message.windowID !== this.target.windowID || message.pid !== this.target.pid ||
          message.bundleID !== this.target.bundleID) return this.terminate();
      this.supportsRtc = message.rtc === true;
      this.started = true;
      this.startedCallback();
    } else if (message.type === "rtcEvent" && this.supportsRtc) {
      this.event(message.body as RtcEvent);
    } else if (typeof message.id === "string") {
      const pending = this.pending.get(message.id);
      if (!pending) return;
      this.pending.delete(message.id);
      clearTimeout(pending.timer);
      if (message.ok !== true) pending.reject(new Error("窗口操作失败"));
      else pending.resolve((message.result ?? {}) as Message);
    } else this.terminate();
  }

  private send(message: Message) {
    const line = JSON.stringify(message) + "\n";
    if (this.closed || !this.control.writable || Buffer.byteLength(line) > 16_384 || this.control.writableLength > 65_536) {
      throw new Error("窗口控制通道不可用");
    }
    this.control.write(line);
  }

  lease() {
    try { this.send({ type: "lease" }); }
    catch { this.terminate(); }
  }

  async request(type: string, body: Message): Promise<Message> {
    if (!this.started || this.pending.size >= 32) throw new Error("窗口控制通道繁忙");
    const id = String(++this.serial);
    this.send({ type, id, body });
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error("窗口操作超时"));
      }, 4_000).unref();
      this.pending.set(id, { resolve, reject, timer });
    });
  }

  get streaming() { return this.viewers.size > 0; }

  stream(codec: string, res: ServerResponse, dropper?: AvccFrameDropper) {
    if (codec !== this.codec) throw new Error("窗口画面编码不匹配");
    if (this.viewers.size >= 2) { res.writeHead(429).end(); return; }
    if (dropper) this.send({ type: "keyframe" });
    res.writeHead(200, {
      "Content-Type": dropper ? "application/octet-stream" : "multipart/x-mixed-replace; boundary=frame",
      "Cache-Control": "no-store", "Connection": "close",
    });
    res.flushHeaders();
    let waiting = true;
    this.viewers.set(res, (record) => {
      if (res.destroyed || res.writableEnded) return;
      if (!dropper) {
        if (res.writableLength > 4_000_000) res.destroy();
        else res.write(record);
        return;
      }
      if (waiting) {
        if (!this.config || !(record.readUInt32BE(4) & 2)) return;
        dropper.push(this.config);
        waiting = false;
      }
      dropper.push(record);
    });
    res.once("error", () => res.destroy());
    res.once("close", () => {
      dropper?.dispose();
      if (this.viewers.delete(res) && !this.streaming && !this.closed) {
        try { this.send({ type: "disconnect" }); }
        catch { this.terminate(); }
      }
    });
  }

  stopVideo() {
    if (!this.closed) this.send({ type: "disconnect" });
    for (const res of this.viewers.keys()) res.destroy();
    this.viewers.clear();
    this.config = undefined;
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.control.end('{"type":"revoke"}\n', () => this.control.destroy());
    this.media.destroy();
    this.stopVideo();
    this.parser.dispose();
    this.buffer = "";
    const error = new Error("窗口预览已关闭");
    this.failedCallback(error);
    for (const item of this.pending.values()) { clearTimeout(item.timer); item.reject(error); }
    this.pending.clear();
  }
}
