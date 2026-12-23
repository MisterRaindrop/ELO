import { createHash } from "node:crypto";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { copyFile, mkdir, mkdtemp, open, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import { expect, it, vi } from "vitest";
import type { AppSnapshot, HostRecord } from "../../../shared/contracts";
import { MobileNotifications } from "../mobile-notifications";
import { MobilePreview } from "../mobile-preview";
import { MobileRuntime } from "../mobile-runtime";
import type { MobileTerminal } from "../mobile-server";
import { memoryMobileSecrets } from "./identity";
import { listenOnLoopback } from "./network-test-support";

const electron = vi.hoisted(() => ({ root: "", pairingHTML: "" }));
vi.mock("electron", () => ({
  app: { name: "Moshi Relay integration", getVersion: () => "test", getAppPath: () => electron.root },
  BrowserWindow: class {
    webContents = { setWindowOpenHandler() {}, on() {} };
    on() {}
    show() {}
    close() {}
    isDestroyed() { return false; }
    async loadURL(url: string) { electron.pairingHTML = decodeURIComponent(url); }
  },
  dialog: { async showMessageBox(options: { message: string }) { throw new Error(options.message); } },
  Menu: { getApplicationMenu: () => ({ append() {} }), setApplicationMenu() {} },
  MenuItem: class {},
}));

const executable = process.env.MOSHI_RELAY_LIVE_BINARY;
const swiftScratch = process.env.MOSHI_RELAY_SWIFT_SCRATCH;
const serverId = "phase2-test-mac";
const serverSecret = "temporary-phase2-server-secret";
const transferBytes = 64 * 1024 * 1024;

it.skipIf(!executable || !swiftScratch)("pairs and exercises the production Mac runtime and Swift MacClient through real Go Relay without a tailnet", async () => {
  const root = await mkdtemp(join(tmpdir(), "moshi-phase2-live-"));
  const mobile = join(root, "mobile");
  electron.root = root;
  const tls = join(root, "tls");
  const config = join(root, "relay.yaml");
  await writeFile(config, JSON.stringify({
    listen_addr: "127.0.0.1:0",
    tls: { mode: "self-signed", public_ips: ["127.0.0.1"], cert_dir: tls, min_version: "1.3" },
    limits: { ip_rate_limit_per_min: 120 },
    servers: [{ server_id: serverId, server_secret_hash: `sha256:${createHash("sha256").update(serverSecret).digest("hex")}` }],
  }));
  const relay = spawn(executable!, ["-config", config], { stdio: ["ignore", "ignore", "pipe"] });
  const relayExited = once(relay, "exit");
  let relayLog = "";
  let readyTimer: NodeJS.Timeout | undefined;
  const ready = new Promise<string>((resolve, reject) => {
    readyTimer = setTimeout(() => reject(new Error(`Go relay failed to listen: ${relayLog}`)), 5_000).unref();
    createInterface({ input: relay.stderr }).on("line", (line) => {
      relayLog += line + "\n";
      const address = /listening on (127\.0\.0\.1:\d+)$/.exec(line)?.[1];
      if (address) { clearTimeout(readyTimer); resolve(address); }
    });
    void relayExited.then(() => { clearTimeout(readyTimer); reject(new Error(`Go relay exited: ${relayLog}`)); }, reject);
  });
  void ready.catch(() => undefined);
  const children = new AbortController();
  const sockets = new Set<Socket>();
  let previewSocket: Socket | undefined;
  const previewOrigin = createServer((socket) => {
    previewSocket = socket;
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });
  const previews = new MobilePreview(async () => ({ host: { address: "127.0.0.1" } as HostRecord }));
  const notifications = new MobileNotifications(mobile, () => ({ hosts: [] }) as unknown as AppSnapshot, { send: async () => 200 });
  const register = vi.spyOn(notifications, "register");
  const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  const secrets = memoryMobileSecrets();
  const readSecret = vi.spyOn(secrets, "get");
  let tailnet: string | undefined;
  let output: Parameters<MobileTerminal["onData"]>[0];
  const terminal: MobileTerminal = {
    open: vi.fn(async () => ({ connectionId: "terminal-live", transport: "tmux" })),
    ready: (connectionId) => output({ connectionId, data: "relay-ready\r\n" }),
    write: vi.fn((connectionId, data) => output({ connectionId, data })),
    resize: vi.fn(), close: vi.fn(),
    onData: (listener) => { output = listener; return () => undefined; },
    onExit: () => () => undefined,
  };
  let releaseWrite!: () => void;
  const writeGate = new Promise<void>((resolve) => { releaseWrite = resolve; });
  const command = vi.fn(async (input: unknown) => {
    if ((input as { title?: string }).title === "resume test") await writeGate;
    return { title: (input as { title?: string }).title };
  });
  const fixture = join(root, "transfer.bin");
  const upload = vi.fn(async (_host: string, _directory: string, localPath: string) => {
    const file = await open(localPath, "r");
    try {
      const bytes = Buffer.alloc(1);
      expect((await file.stat()).size).toBe(transferBytes);
      await file.read(bytes, 0, 1, transferBytes - 1);
      expect(bytes[0]).toBe(123);
      return { size: transferBytes };
    } finally { await file.close(); }
  });
  let cancelDownloadStarted = false;
  let releaseDownload!: () => void;
  const downloadGate = new Promise<void>((resolve) => { releaseDownload = resolve; });
  const httpsProbe = createServer();
  const httpsPort = await listenOnLoopback(httpsProbe);
  await new Promise<void>((resolve, reject) => httpsProbe.close((error) => error ? reject(error) : resolve()));
  const options = {
    dataDirectory: root, secrets, tailscaleAddress: () => tailnet, port: httpsPort, terminal, notifications, previews,
    snapshot: () => ({ hosts: [], tasks: [], stages: [], sessions: [], bots: [], messages: [] }),
    commands: new Map([["task:create", command]]),
    files: { upload, download: async (_host: string, remote: string, path: string) => {
      if (remote === "/cancel.bin") { cancelDownloadStarted = true; await downloadGate; }
      await copyFile(fixture, path);
      return { name: remote.slice(1) };
    } },
  };
  let runtime = new MobileRuntime(options);
  let swift: Promise<{ stdout: string; stderr: string }> | undefined;
  const put = (name: string, value = "ready") => writeFile(join(root, name), value, { mode: 0o600 });
  const signal = async (name: string) => {
    const ready = vi.waitFor(async () => { expect((await stat(join(root, name))).isFile()).toBe(true); }, { timeout: 90_000, interval: 25 });
    await Promise.race([ready, swift!.then((result) => { throw new Error(`Swift exited before ${name}\n${result.stdout}`); })]);
  };
  const connected = async () => {
    await vi.waitFor(async () => expect((await runtime.status()).relay.state).toBe("connected"), { timeout: 8_000 });
  };
  const devices = async (file: string) => JSON.parse(await readFile(join(mobile, file), "utf8")) as Array<{ id: string; identityScope?: string }>;

  try {
    const address = await ready;
    const pin = (await readFile(join(tls, "fingerprint.txt"), "utf8")).trim();
    const settings = { enabled: true, url: `wss://${address}/ws`, serverId, fingerprint: pin };
    const fixtureFile = await open(fixture, "wx", 0o600);
    await fixtureFile.truncate(transferBytes);
    await fixtureFile.write(Buffer.of(123), 0, 1, transferBytes - 1);
    await fixtureFile.close();
    const previewPort = await listenOnLoopback(previewOrigin);
    await runtime.initialize();
    await runtime.saveRelayConfig({ ...settings, serverSecret });
    await runtime.stop();
    runtime = new MobileRuntime(options);
    await runtime.initialize();
    await connected();
    expect(await runtime.status()).toMatchObject({ running: true, tailscale: false, relay: { serverId, hasSecret: true, state: "connected" } });
    expect((await runtime.status()).url).toBeUndefined();
    expect(await readFile(join(mobile, "settings.json"), "utf8")).not.toContain(serverSecret);
    expect(await readFile(join(mobile, "identity.json"), "utf8")).not.toContain(serverSecret);
    expect((await stat(join(mobile, "identity.json"))).mode & 0o777).toBe(0o600);
    expect(await runtime.testRelayConfig(settings)).toMatchObject({ ok: true });
    expect(await runtime.testRelayConfig({ ...settings, fingerprint: "0".repeat(64) })).toEqual({ ok: false, error: "请填写中继 Server Secret" });
    expect(await runtime.testRelayConfig({ ...settings, fingerprint: "0".repeat(64), serverSecret })).toEqual({ ok: false, error: "中继 TLS 证书指纹不匹配" });
    await mkdir(join(root, "build"));
    await promisify(execFile)("swiftc", [
      "-module-cache-path", join(root, "qr-cache"), "scripts/mobile-pairing-qr.swift",
      "-o", join(root, "build", "mobile-pairing-qr"),
    ], { timeout: 30_000 });
    await runtime.pair();
    const qr = /src="data:image\/png;base64,([A-Za-z0-9+/=]+)"/.exec(electron.pairingHTML)?.[1];
    expect(qr).toBeDefined();
    await writeFile(join(root, "primary.png"), Buffer.from(qr!, "base64"), { mode: 0o600 });
    swift = promisify(execFile)("swift", [
      "test", "--skip-build", "--disable-sandbox", "--disable-dependency-cache",
      "--cache-path", join(root, "swift-cache"), "--config-path", join(root, "swift-config"), "--security-path", join(root, "swift-security"),
      "--package-path", "ios/Packages/MoshiCore",
      "--scratch-path", swiftScratch!, "--filter", "phase2MacClientOverRelay",
    ], {
      timeout: 160_000, signal: children.signal,
      env: { ...process.env, MOSHI_PHASE2_ROOT: root, MOSHI_PHASE2_PREVIEW_PORT: String(previewPort) },
    }).catch((error: Error & { stdout?: string; stderr?: string }) => {
      throw new Error(`Swift MacClient integration failed\n${error.stdout ?? ""}\n${error.stderr ?? ""}`, { cause: error });
    });
    void swift.catch(() => undefined);

    await signal("preview-open");
    await vi.waitFor(() => expect(previewSocket).toBeDefined(), { timeout: 3_000 });
    await signal("preview-cancelled");
    previewSocket!.write("preview-after-cancellation");
    await vi.waitFor(() => expect(cancelDownloadStarted).toBe(true), { timeout: 80_000 });
    await put("cancel-download");
    await signal("download-cancelled");
    releaseDownload();
    await signal("transfers-done");
    expect(upload).toHaveBeenCalledTimes(1);
    expect(terminal.close).toHaveBeenCalledWith("terminal-live");
    expect(terminal.write).toHaveBeenCalledWith("terminal-live", "relay-terminal-write");
    expect(register).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ macFingerprint: expect.stringMatching(/^[0-9a-f]{64}$/) }));
    const [primary] = await devices("relay-devices.json");
    expect(primary!.identityScope).toBe(register.mock.calls[0]![1].macFingerprint);
    expect((await stat(join(mobile, "relay-devices.json"))).mode & 0o777).toBe(0o600);
    await expect(stat(join(mobile, "devices.json"))).rejects.toMatchObject({ code: "ENOENT" });

    await put("second.invitation", await runtime.createPairing());
    await signal("second-paired");
    await vi.waitFor(() => expect(command).toHaveBeenCalledWith({ title: "resume test" }), { timeout: 8_000 });
    readSecret.mockRejectedValue(new Error("keychain locked during wake"));
    runtime.onSystemResume();
    await connected();
    releaseWrite();
    await put("resumed");
    await signal("replay-done");
    expect(command.mock.calls.filter(([input]) => (input as { title?: string }).title === "resume test")).toHaveLength(1);

    // Assign loopback as the test-only HTTPS bind address once pure Relay verification is finished.
    tailnet = "127.0.0.1";
    await runtime.saveRelayConfig({ ...settings, enabled: false });
    await put("https.invitation", await runtime.createPairing());
    await signal("https-paired");
    const v1 = await readFile(join(mobile, "devices.json"), "utf8");
    await runtime.saveRelayConfig(settings);
    await connected();
    await put("both-ready");
    await signal("isolation-done");

    await mkdir(join(mobile, "mobile-push.json.tmp")); // Preserve the old registration on write failure.
    await runtime.revokeDevice(primary!.id);
    expect(warn).toHaveBeenCalledWith("手机访问已撤销，APNs 注册清理失败");
    expect(await devices("relay-devices.json")).toHaveLength(1);
    expect(await readFile(join(mobile, "devices.json"), "utf8")).toBe(v1);
    await put("one-revoked");
    await signal("one-verified");
    await runtime.disable();
    await runtime.revokeAll();
    expect(await devices("relay-devices.json")).toEqual([]);
    expect(await devices("devices.json")).toEqual([]);
    await runtime.saveRelayConfig(settings);
    await connected();
    await put("all-revoked");
    const result = await swift;
    expect(result.stdout + result.stderr).toMatch(/Test phase2MacClientOverRelay\(\) passed/);
    console.log((result.stdout + result.stderr).trim());
  } finally {
    releaseWrite();
    releaseDownload();
    children.abort();
    await swift?.catch(() => undefined);
    await runtime.stop();
    for (const socket of sockets) socket.destroy();
    previewOrigin.close();
    relay.kill();
    await relayExited.catch(() => undefined);
    warn.mockRestore();
    electron.pairingHTML = "";
    await rm(root, { recursive: true, force: true });
  }
}, 180_000);
