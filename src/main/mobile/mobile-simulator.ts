import { execFile, spawn, type ChildProcess } from "node:child_process";
import { promisify } from "node:util";
import { access, constants } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { Agent, request, type ClientRequest, type ServerResponse } from "node:http";
import { isNormalizedCoordinate, sanitizeDesktopInput, type LocalWindowInspector } from "./mobile-mac-window-cdp";
import { AvccFrameDropper } from "./relay/avcc-frame-dropper";
import { MuxStreamSocket } from "./relay/mux-stream-socket";

const execute = promisify(execFile);
const DIRECT_REQUEST_TIMEOUT = 5_000;
const MAX_DIRECT_STREAMS = 2;
const MAX_INSPECTION_CHARS = 1_048_576;
const PLATFORM_UNAVAILABLE = "iOS Simulator preview requires macOS with Xcode";
const SIMULATOR_ID = /^[a-f0-9-]{36}$/iu;
const WINDOW_ID = /^win:([1-9]\d{0,9})$/u;
interface Simulator {
  id: string; name: string; runtime: string;
  // Older catalog providers only supply the three fields above.
  kind?: "ios-simulator"; platform?: "ios"; state?: "booted";
}
interface MacWindow {
  id: string; name: string; kind: "macos"; platform: "macos";
  appName: string; windowTitle: string; bundleID: string; pid: number; windowID: number;
  width: number; height: number; onScreen: boolean; supportsCDP: boolean;
}
interface WindowListOutput {
  permissions: { screenRecording: boolean; accessibility: boolean };
  windows: MacWindow[];
}
interface DirectConnection {
  port: number; token: string; agent: Agent;
  inputs: Set<ClientRequest>; streams: Set<ServerResponse | ClientRequest>;
}
interface Session {
  owner: string; child?: ChildProcess; touchedAt: number; direct?: DirectConnection;
  kind: "ios-simulator" | "macos";
  pid?: number; bundleID?: string; appName?: string; windowTitle?: string;
}

async function listSimulators(helper: string, addon: string): Promise<Simulator[] | undefined> {
  try { await Promise.all([access(helper), access(addon)]); }
  catch { return undefined; }
  const { stdout } = await execute("/usr/bin/xcrun", ["simctl", "list", "devices", "booted", "--json"], { timeout: 10_000, maxBuffer: 2_000_000 });
  const devices = JSON.parse(stdout).devices as Record<string, { udid: string; name: string; state: string; isAvailable: boolean }[]>;
  return Object.entries(devices).flatMap(([runtime, values]) =>
    values.filter((v) => v.state === "Booted" && v.isAvailable && SIMULATOR_ID.test(v.udid))
      .map((v): Simulator => ({ id: v.udid, name: v.name, runtime, kind: "ios-simulator", platform: "ios", state: "booted" })));
}

async function listMacWindows(binary: string | undefined, canInspectSelf: boolean): Promise<WindowListOutput | undefined> {
  if (!binary) return undefined;
  try { await access(binary, constants.X_OK); }
  catch { return undefined; }
  const { stdout } = await execute(binary, ["--list"], { timeout: 8_000, maxBuffer: 2 * 1024 * 1024 });
  const { permissions, windows } = JSON.parse(stdout) as WindowListOutput;
  return {
    permissions,
    // Keep the helper's local CDP port private.
    windows: windows.map((w) => ({
      id: w.id, kind: "macos", platform: "macos", name: w.name,
      appName: w.appName, windowTitle: w.windowTitle, bundleID: w.bundleID, pid: w.pid, windowID: w.windowID,
      width: w.width, height: w.height, onScreen: w.onScreen,
      supportsCDP: w.supportsCDP || (canInspectSelf && w.pid === process.pid),
    })),
  };
}

export class MobileSimulator {
  private sessions = new Map<string, Session>();
  private timer?: ReturnType<typeof setInterval>;
  constructor(
    private helper: string,
    private addon: string,
    private localHostID: () => string | undefined,
    private executable = process.execPath,
    private platform = process.platform,
    private macWindowBinary?: string,
    private selfInspector?: LocalWindowInspector,
  ) {}
  get supportsMacWindows(): boolean { return this.platform === "darwin" && Boolean(this.macWindowBinary); }
  async list() {
    if (this.platform !== "darwin") throw new Error(PLATFORM_UNAVAILABLE);
    const hostID = this.localHostID();
    if (!hostID) throw new Error("请先在 ELO 添加本机主机");
    // Either helper can work independently, including on Macs without Xcode.
    const [simulators, windows] = await Promise.allSettled([
      listSimulators(this.helper, this.addon),
      listMacWindows(this.macWindowBinary, Boolean(this.selfInspector)),
    ]);
    const ios = simulators.status === "fulfilled" ? simulators.value : undefined;
    const mac = windows.status === "fulfilled" ? windows.value : undefined;
    if (!ios && !mac) {
      if (windows.status === "rejected") throw windows.reason;
      if (simulators.status === "rejected") throw simulators.reason;
      throw new Error("当前 Mac 构建缺少模拟器组件，请安装包含模拟器预览的完整版本");
    }
    return { hostID, devices: [...(ios ?? []), ...(mac?.windows ?? [])], ...(mac && { permissions: mac.permissions }) };
  }
  async open(owner: string, input: Record<string, unknown>, defaultProfile: "default" | "relay" = "default") {
    const { deviceID } = input;
    const windowID = typeof deviceID === "string" && WINDOW_ID.exec(deviceID)?.[1];
    if (typeof deviceID !== "string" || (!windowID && !SIMULATOR_ID.test(deviceID))) throw new Error("请选择一个已启动的模拟器");
    const profile = input.profile === undefined ? defaultProfile : input.profile;
    if (profile !== "default" && profile !== "relay") throw new Error("模拟器画面档位无效");
    if ([...this.sessions.values()].some((s) => s.owner === owner) || this.sessions.size >= 2) throw new Error("请先关闭正在使用的模拟器预览");
    const id = randomUUID(), session: Session = { owner, touchedAt: Date.now(), kind: windowID ? "macos" : "ios-simulator" };
    this.sessions.set(id, session);
    try {
      const catalog = await this.list();
      const device = catalog.devices.find((d) => d.id === deviceID);
      if (!device || this.sessions.get(id) !== session) throw new Error("模拟器已关闭");
      let child: ChildProcess;
      if (windowID) {
        if (!this.macWindowBinary || device.kind !== "macos" || device.windowID !== Number(windowID)) throw new Error("模拟器已关闭");
        session.pid = device.pid;
        session.bundleID = device.bundleID;
        session.appName = device.appName;
        session.windowTitle = device.windowTitle;
        child = spawn(this.macWindowBinary, ["--window", windowID, "--profile", profile], { stdio: ["ignore", "pipe", "pipe"] });
      } else {
        // The integrity-pinned serve-sim 0.10.2 adapter uses a fixed 5s GOP for both profiles.
        child = spawn(this.executable, [this.helper, this.addon, deviceID, profile], {
          env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" }, stdio: ["ignore", "pipe", "pipe"],
        });
      }
      session.child = child;
      const result = await new Promise<{ port: number; path: string }>((resolve, reject) => {
        let buffer = "";
        const timer = setTimeout(() => reject(new Error("启动模拟器画面超时")), 20_000);
        child.once("error", (error) => { clearTimeout(timer); reject(error); });
        child.once("exit", () => { clearTimeout(timer); reject(new Error("模拟器预览已退出")); this.remove(id, session); });
        child.stderr?.on("data", () => {}); // No token/native logging into app logs.
        child.stdout?.setEncoding("utf8").on("data", (data: string) => {
          buffer += data;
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
      return { ...result, simulatorID: id, hostID: catalog.hostID, kind: session.kind };
    } catch (error) { this.remove(id, session); throw error; }
  }
  async input(owner: string, body: Record<string, unknown>): Promise<{ ok: true }> {
    const session = this.owned(owner, body.simulatorID);
    session.touchedAt = Date.now();
    const { events } = body;
    let sanitized: Record<string, unknown> | undefined;
    if (events === undefined) {
      sanitized = sanitizeDesktopInput(body);
    } else if (Array.isArray(events) && events.length >= 1 && events.length <= 32) {
      const cleaned = Array.from(events, sanitizeDesktopInput);
      if (cleaned.every((item): item is Record<string, unknown> => item !== undefined)) {
        sanitized = { events: cleaned };
      }
    }
    if (!sanitized) throw new Error("模拟器输入无效");
    const direct = session.direct;
    if (!direct) throw new Error("模拟器预览尚未就绪");
    await this.post(direct, "/input", sanitized);
    return { ok: true };
  }
  async inspect(owner: string, body: Record<string, unknown>): Promise<Record<string, unknown>> {
    const session = this.owned(owner, body.simulatorID);
    const { x, y } = body;
    if (!isNormalizedCoordinate(x) || !isNormalizedCoordinate(y)) throw new Error("检查坐标无效");
    session.touchedAt = Date.now();
    if (session.kind !== "macos") return { kind: "ios-simulator", x, y, unsupported: true };
    if (!session.direct) throw new Error("模拟器预览尚未就绪");
    const json = await this.post(session.direct, "/inspect", { x, y });
    let result: Record<string, unknown>;
    try {
      result = JSON.parse(json);
      if (!result || typeof result !== "object" || Array.isArray(result)) throw Error();
    } catch { throw new Error("窗口检查结果无效"); }
    if (result.cdp == null && this.selfInspector && session.pid !== undefined) {
      try {
        const overlay = await this.selfInspector({
          pid: session.pid, bundleID: session.bundleID ?? "", windowTitle: session.windowTitle ?? "", x, y,
        });
        if (overlay?.cdp) result.cdp = overlay.cdp;
      } catch { /* Keep native accessibility data if the renderer went away. */ }
    }
    return result;
  }
  private post(direct: DirectConnection, path: "/input" | "/inspect", body: Record<string, unknown>): Promise<string> {
    const payload = JSON.stringify(body);
    const input = path === "/input";
    const disconnected = input ? "模拟器输入连接已断开" : "窗口检查连接已断开";
    return new Promise((resolve, reject) => {
      const upstream = request({ host: "127.0.0.1", port: direct.port, path, method: "POST", agent: direct.agent,
        headers: { Cookie: `MoshiSimulator=${direct.token}`, "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) },
      }, (response) => {
        response.once("error", () => reject(new Error(disconnected)));
        let json = "";
        if (!input) {
          response.setEncoding("utf8");
          response.on("data", (chunk: string) => {
            json += chunk;
            if (json.length > MAX_INSPECTION_CHARS) {
              reject(new Error("窗口检查结果无效"));
              upstream.destroy();
            }
          });
        }
        response.once("end", () => {
          if (response.statusCode === (input ? 204 : 200)) resolve(json);
          else reject(new Error(input ? "无法发送模拟器操作" : "无法检查窗口元素"));
        });
        response.resume();
      });
      const timeout = setTimeout(() => {
        reject(new Error(input ? "发送模拟器操作超时" : "窗口检查超时"));
        upstream.destroy();
      }, DIRECT_REQUEST_TIMEOUT);
      direct.inputs.add(upstream);
      upstream.on("socket", (socket) => socket.setNoDelay(true));
      upstream.once("error", () => reject(new Error(disconnected)));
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
      !relaySocket && session.kind === "macos"
        ? { highWaterBytes: 384 * 1024, lowWaterBytes: 96 * 1024 }
        : undefined,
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
