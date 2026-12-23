import { execFile, spawn, type ChildProcess } from "node:child_process";
import { promisify } from "node:util";
import { access } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { Agent, request, type ClientRequest, type ServerResponse } from "node:http";
import { AvccFrameDropper } from "./relay/avcc-frame-dropper";
import { MuxStreamSocket } from "./relay/mux-stream-socket";

const execute = promisify(execFile);
const DIRECT_REQUEST_TIMEOUT = 5_000;
const MAX_DIRECT_STREAMS = 2;
const PLATFORM_UNAVAILABLE = "iOS Simulator preview requires macOS with Xcode";
interface Simulator { id: string; name: string; runtime: string }
interface DirectConnection {
  port: number; token: string; agent: Agent;
  inputs: Set<ClientRequest>; streams: Set<ServerResponse | ClientRequest>;
}
interface Session { owner: string; child?: ChildProcess; touchedAt: number; direct?: DirectConnection }

function sanitizeInput(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const { button, type, x, y } = value as Record<string, unknown>;
  if (button === "home") return { button: "home" };
  if (typeof type === "string" && ["begin", "move", "end", "tap"].includes(type)
    && typeof x === "number" && Number.isFinite(x) && x >= 0 && x <= 1
    && typeof y === "number" && Number.isFinite(y) && y >= 0 && y <= 1) {
    return { type, x, y };
  }
  return undefined;
}

export class MobileSimulator {
  private sessions = new Map<string, Session>();
  private timer?: ReturnType<typeof setInterval>;
  constructor(private helper: string, private addon: string, private localHostID: () => string | undefined,
    private executable = process.execPath, private platform = process.platform) {}
  async list() {
    if (this.platform !== "darwin") throw new Error(PLATFORM_UNAVAILABLE);
    const hostID = this.localHostID();
    if (!hostID) throw new Error("请先在 ELO 添加本机主机");
    try { await access(this.helper); await access(this.addon); }
    catch { throw new Error("当前 Mac 构建缺少模拟器组件，请安装包含模拟器预览的完整版本"); }
    const { stdout } = await execute("/usr/bin/xcrun", ["simctl", "list", "devices", "booted", "--json"], { timeout: 10_000, maxBuffer: 2_000_000 });
    const devices = JSON.parse(stdout).devices as Record<string, { udid: string; name: string; state: string; isAvailable: boolean }[]>;
    const items: Simulator[] = Object.entries(devices).flatMap(([runtime, values]) =>
      values.filter((v) => v.state === "Booted" && v.isAvailable && /^[a-f0-9-]{36}$/iu.test(v.udid))
        .map((v) => ({ id: v.udid, name: v.name, runtime })));
    return { hostID, devices: items };
  }
  async open(owner: string, input: Record<string, unknown>, defaultProfile: "default" | "relay" = "default") {
    if (typeof input.deviceID !== "string" || !/^[a-f0-9-]{36}$/iu.test(input.deviceID)) throw new Error("请选择一个已启动的模拟器");
    const profile = input.profile === undefined ? defaultProfile : input.profile;
    if (profile !== "default" && profile !== "relay") throw new Error("模拟器画面档位无效");
    if ([...this.sessions.values()].some((s) => s.owner === owner) || this.sessions.size >= 2) throw new Error("请先关闭正在使用的模拟器预览");
    const id = randomUUID(), session: Session = { owner, touchedAt: Date.now() };
    this.sessions.set(id, session);
    try {
      const catalog = await this.list();
      if (!catalog.devices.some((s) => s.id === input.deviceID) || this.sessions.get(id) !== session) throw new Error("模拟器已关闭");
      // The integrity-pinned serve-sim 0.10.2 adapter uses a fixed 5s GOP for both profiles.
      const child = spawn(this.executable, [this.helper, this.addon, input.deviceID, profile], {
        env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" }, stdio: ["ignore", "pipe", "pipe"],
      });
      session.child = child;
      const result = await new Promise<{ port: number; path: string }>((resolve, reject) => {
        let buffer = "";
        const timer = setTimeout(() => reject(new Error("启动模拟器画面超时")), 20_000);
        child.once("error", (error) => { clearTimeout(timer); reject(error); });
        child.once("exit", () => { clearTimeout(timer); reject(new Error("模拟器预览已退出")); this.remove(id, session); });
        child.stderr?.on("data", () => {}); // No token/native logging into app logs.
        child.stdout?.on("data", (data) => {
          buffer += data.toString();
          if (buffer.length > 16_384) { clearTimeout(timer); reject(new Error("模拟器返回无效")); return; }
          while (buffer.includes("\n")) {
            const at = buffer.indexOf("\n"), line = buffer.slice(0, at); buffer = buffer.slice(at + 1);
            if (!line.startsWith('{"port":')) continue; // Native capture can write diagnostics.
            try {
              const value = JSON.parse(line);
              if (!Number.isInteger(value.port) || value.port < 1024 || value.port > 65535
                || typeof value.path !== "string" || !/^\/\?token=[a-f0-9]{64}$/u.test(value.path)) throw Error();
              clearTimeout(timer); resolve(value);
            } catch { clearTimeout(timer); reject(new Error("模拟器返回无效")); }
          }
        });
      });
      if (this.sessions.get(id) !== session) throw new Error("模拟器预览已关闭");
      session.touchedAt = Date.now();
      session.direct = {
        port: result.port, token: result.path.slice("/?token=".length), agent: new Agent({ keepAlive: true, maxSockets: 4 }),
        inputs: new Set(), streams: new Set(),
      };
      if (!this.timer) {
        this.timer = setInterval(() => {
          const now = Date.now();
          for (const [key, s] of this.sessions) {
            if (s.direct?.streams.size) s.touchedAt = now;
            else if (now - s.touchedAt > 120_000) this.remove(key, s);
          }
        }, 10_000);
        this.timer.unref();
      }
      return { ...result, simulatorID: id, hostID: catalog.hostID };
    } catch (error) { this.remove(id, session); throw error; }
  }
  async input(owner: string, body: Record<string, unknown>): Promise<{ ok: true }> {
    const session = this.owned(owner, body.simulatorID);
    session.touchedAt = Date.now();
    const { events } = body;
    let sanitized: Record<string, unknown> | undefined;
    if (events === undefined) {
      sanitized = sanitizeInput(body);
    } else if (Array.isArray(events) && events.length >= 1 && events.length <= 32) {
      const cleaned = events.map(sanitizeInput);
      if (cleaned.every((item): item is Record<string, unknown> => item !== undefined)) {
        sanitized = { events: cleaned };
      }
    }
    if (!sanitized) throw new Error("模拟器输入无效");
    const direct = session.direct;
    if (!direct) throw new Error("模拟器预览尚未就绪");
    const payload = JSON.stringify(sanitized);
    return new Promise((resolve, reject) => {
      const upstream = request({ host: "127.0.0.1", port: direct.port, path: "/input", method: "POST", agent: direct.agent,
        headers: { Cookie: `MoshiSimulator=${direct.token}`, "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) },
      }, (response) => {
        response.once("error", () => reject(new Error("模拟器输入连接已断开")));
        response.once("end", () => {
          if (response.statusCode === 204) resolve({ ok: true });
          else reject(new Error("无法发送模拟器操作"));
        });
        response.resume();
      });
      const timeout = setTimeout(() => {
        reject(new Error("发送模拟器操作超时"));
        upstream.destroy();
      }, DIRECT_REQUEST_TIMEOUT);
      direct.inputs.add(upstream);
      upstream.on("socket", (socket) => socket.setNoDelay(true));
      upstream.once("error", () => reject(new Error("模拟器输入连接已断开")));
      upstream.once("close", () => { clearTimeout(timeout); direct.inputs.delete(upstream); });
      upstream.end(payload);
    });
  }
  stream(owner: string, simulatorID: string, codec: "h264" | "mjpeg", res: ServerResponse): void {
    const session = this.owned(owner, simulatorID);
    session.touchedAt = Date.now();
    const direct = session.direct;
    if (!direct) throw new Error("模拟器预览尚未就绪");
    // Each stream occupies two entries, one for each side of the proxy.
    if (direct.streams.size >= MAX_DIRECT_STREAMS * 2) {
      res.writeHead(429).end(JSON.stringify({ error: "模拟器画面连接过多" }));
      return;
    }
    res.socket?.setNoDelay(true);
    res.setTimeout(0);
    const relaySocket = res.socket instanceof MuxStreamSocket ? res.socket : undefined;
    const dropper = codec === "h264" ? new AvccFrameDropper(
      () => res.writableLength + (relaySocket?.unacknowledgedWriteBytes ?? 0),
      (record) => { res.write(record); },
    ) : undefined;
    const upstream = request({ host: "127.0.0.1", port: direct.port, path: codec === "mjpeg" ? "/mjpeg" : "/video",
      headers: { Cookie: `MoshiSimulator=${direct.token}` }, agent: false,
    }, (response) => {
      clearTimeout(timeout);
      response.once("error", () => fail(502));
      if (res.destroyed || res.writableEnded) { cleanup(); return; }
      if (response.statusCode !== 200) { fail(response.statusCode === 429 ? 429 : 502); return; }
      res.writeHead(200, {
        "Content-Type": codec === "mjpeg" ? "multipart/x-mixed-replace; boundary=frame" : "application/octet-stream",
        "Cache-Control": "no-store", "Connection": "close",
      });
      res.flushHeaders();
      if (!dropper) { response.pipe(res); return; }
      response.on("data", (chunk: Buffer) => {
        try { dropper.push(chunk); }
        catch { fail(502); }
      });
      response.once("end", () => {
        try { dropper.finish(); res.end(); }
        catch { fail(502); }
      });
    });
    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      clearTimeout(timeout);
      dropper?.dispose();
      direct.streams.delete(res);
      direct.streams.delete(upstream);
      upstream.destroy();
    };
    const fail = (status: number) => {
      cleanup();
      if (res.destroyed || res.writableEnded) return;
      if (res.headersSent) res.destroy();
      else res.writeHead(status).end(JSON.stringify({ error: "无法连接模拟器画面" }));
    };
    const timeout = setTimeout(() => fail(504), DIRECT_REQUEST_TIMEOUT);
    direct.streams.add(res);
    direct.streams.add(upstream);
    res.once("close", cleanup);
    res.once("error", fail.bind(undefined, 502));
    upstream.on("socket", (socket) => socket.setNoDelay(true));
    upstream.once("error", () => fail(502));
    upstream.end();
  }
  keepalive(owner: string, input: Record<string, unknown>) {
    this.owned(owner, input.simulatorID).touchedAt = Date.now(); return { active: true };
  }
  close(owner: string, input: Record<string, unknown>) {
    const s = this.owned(owner, input.simulatorID); this.remove(String(input.simulatorID), s); return { closed: true };
  }
  revoke(owner?: string) { for (const [id, s] of this.sessions) if (!owner || s.owner === owner) this.remove(id, s); }
  stop() { this.revoke(); clearInterval(this.timer); this.timer = undefined; }
  private owned(owner: string, id: unknown) {
    const s = typeof id === "string" ? this.sessions.get(id) : undefined;
    if (!s || s.owner !== owner || Date.now() - s.touchedAt > 120_000) throw new Error("模拟器预览已过期");
    return s;
  }
  private remove(id: string, s: Session) {
    if (this.sessions.get(id) !== s) return;
    this.sessions.delete(id);
    if (s.direct) {
      for (const stream of s.direct.streams) stream.destroy();
      s.direct.streams.clear();
      for (const input of s.direct.inputs) input.destroy();
      s.direct.agent.destroy();
    }
    const child = s.child;
    if (child && child.exitCode == null && child.signalCode == null) {
      child.kill("SIGTERM");
      const timer = setTimeout(() => { if (child.exitCode == null && child.signalCode == null) child.kill("SIGKILL"); }, 3_000);
      timer.unref();
    }
  }
}
