import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPublicKey, generateKeyPairSync, X509Certificate } from "node:crypto";
import { createSecureContext } from "node:tls";
import { execFileSync } from "node:child_process";
import type { MobileServerOptions } from "./mobile-server";

const fake = vi.hoisted(() => ({
  address: "100.100.100.10" as string | undefined,
  interfaces: {} as Record<string, Array<{ family: string; address: string; internal?: boolean }>>,
  menus: [] as Array<{ id?: string; label: string; submenu: Array<{ label: string; click(): unknown }> }>,
  instances: [] as Array<{ options: MobileServerOptions; start: ReturnType<typeof vi.fn>; stop: ReturnType<typeof vi.fn>; revokeAll: ReturnType<typeof vi.fn>; boundTailscaleAddress?: string; boundLanAddress?: string }>,
  start: vi.fn<() => Promise<void>>(),
  boundTailscaleOverride: undefined as undefined | ((options: MobileServerOptions) => string | undefined),
  boundLanOverride: undefined as undefined | ((options: MobileServerOptions) => string | undefined),
  dialRelay: vi.fn(),
  wakeRelay: vi.fn(),
  probeRelay: vi.fn(),
  trusted: undefined as undefined | { publicHost: string; certificate: string; privateKey: string },
  copy: vi.fn(), dialog: vi.fn(),
  windows: [] as Array<{ title: string; loadedURL: string; shown: boolean; destroyed: boolean; navigate?: (event: { preventDefault(): void }, url: string) => void; close(): void }>,
}));
vi.mock("electron", () => {
  class FakeMenu {
    items: Array<{ id?: string; label: string; submenu: Array<{ label: string; click(): unknown }> }> = [];
    append(item: { id?: string; label: string; submenu: Array<{ label: string; click(): unknown }> }) {
      this.items.push(item);
      fake.menus.push(item);
    }
    static current?: FakeMenu;
    static getApplicationMenu() {
      FakeMenu.current ??= new FakeMenu();
      return FakeMenu.current;
    }
    static setApplicationMenu = vi.fn((menu: FakeMenu) => { FakeMenu.current = menu; });
  }
  return {
    app: { name: "Temporary ELO", getVersion: () => "test" },
    clipboard: { writeText: fake.copy }, dialog: { showMessageBox: fake.dialog },
    Menu: FakeMenu,
    MenuItem: class { constructor(options: object) { Object.assign(this, options); } },
    BrowserWindow: class {
      title = ""; loadedURL = ""; shown = false; destroyed = false;
      navigate?: (event: { preventDefault(): void }, url: string) => void;
      closed?: () => void;
      webContents = { setWindowOpenHandler: vi.fn(), on: (_event: string, listener: (event: { preventDefault(): void }, url: string) => void) => { this.navigate = listener; } };
      constructor(options?: { title?: string }) { this.title = options?.title ?? ""; fake.windows.push(this); }
      on(_event: string, listener: () => void) { this.closed = listener; }
      async loadURL(url: string) { this.loadedURL = url; }
      show() { this.shown = true; }
      isDestroyed() { return this.destroyed; }
      close() { this.destroyed = true; this.closed?.(); }
    },
  };
});
vi.mock("./pairing-qr", () => ({ pairingQRCodePNG: vi.fn(async () => Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1])) }));
vi.mock("./trusted-tailnet-certificate", () => ({ loadTrustedTailnetCertificate: vi.fn(async () => fake.trusted) }));
vi.mock("./relay/relay-transport", async (original) => ({
  ...await original<typeof import("./relay/relay-transport")>(),
  testRelayConnection: fake.probeRelay,
  RelayTransport: class {
    state = "connected";
    constructor(config: unknown) { fake.dialRelay(config); }
    start() {}
    stop() {}
    wake() { fake.wakeRelay(); }
    disconnectAll() {}
  },
}));
vi.mock("node:os", async (original) => ({
  ...await original<typeof import("node:os")>(),
  networkInterfaces: () => ({ test: fake.address ? [{ family: "IPv4", address: fake.address }] : [], ...fake.interfaces }),
  hostname: () => "temporary-test-mac",
}));
vi.mock("./mobile-server", () => ({
  MobileServer: class {
    url = "https://temporary.invalid:48847";
    httpsURL = this.url;
    connectedDevices = 2;
    pairedDevices = [{ id: "iphone-15", transport: "tailscale", name: "iPhone 15", expiresAt: Date.now() + 60_000 }];
    boundTailscaleAddress: string | undefined;
    boundLanAddress: string | undefined;
    start = vi.fn(() => fake.start()); stop = vi.fn(async () => undefined); revokeAll = vi.fn(async () => undefined);
    constructor(readonly options: MobileServerOptions) {
      this.boundTailscaleAddress = fake.boundTailscaleOverride ? fake.boundTailscaleOverride(options) : options.address;
      this.boundLanAddress = fake.boundLanOverride ? fake.boundLanOverride(options) : options.lanAddress;
      fake.instances.push(this);
    }
    createPairing() { return "temporary-pairing-test-link"; }
  },
}));
import { lanAddress, MobileRuntime, tailscaleAddress } from "./mobile-runtime";
import { loadRelayIdentity, memoryMobileSecrets, relaySecretRef } from "./relay/identity";

describe("mobile menu and lifecycle with temporary certificates", () => {
  let root: string; let directory: string; let runtime: MobileRuntime;
  const makeRuntime = (overrides: Partial<ConstructorParameters<typeof MobileRuntime>[0]> = {}) => new MobileRuntime({
    dataDirectory: root, snapshot: () => ({}), commands: new Map(), terminal: {} as MobileServerOptions["terminal"], ...overrides,
  });
  const click = (label: string) => fake.menus.at(-1)!.submenu.find((item) => item.label === label)!.click();
  const settings = async () => JSON.parse(await readFile(join(directory, "settings.json"), "utf8"));
  const trustedFixture = async () => {
    await mkdir(directory, { recursive: true });
    execFileSync("/usr/bin/openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-sha256", "-days", "1",
      "-keyout", join(directory, "test-key.pem"), "-out", join(directory, "test-cert.pem"), "-subj", "/CN=Temporary"], { stdio: "ignore" });
    return { publicHost: "temporary.tailnet.ts.net", certificate: await readFile(join(directory, "test-cert.pem"), "utf8"),
      privateKey: await readFile(join(directory, "test-key.pem"), "utf8") };
  };
  beforeEach(async () => {
    vi.clearAllMocks(); fake.instances.length = 0; fake.menus.length = 0; fake.windows.length = 0; fake.address = "100.100.100.10"; fake.trusted = undefined;
    fake.interfaces = {};
    fake.boundTailscaleOverride = undefined;
    fake.boundLanOverride = undefined;
    fake.start.mockReset(); fake.start.mockResolvedValue(undefined); fake.dialog.mockReset(); fake.dialog.mockResolvedValue({ response: 0 });
    root = await mkdtemp(join(tmpdir(), "moshi-runtime-test-")); directory = join(root, "mobile"); runtime = makeRuntime();
  });
  afterEach(async () => { await runtime.stop(); vi.restoreAllMocks(); vi.useRealTimers(); await rm(root, { recursive: true, force: true }); });

  it("starts disabled, installs its menu, and only accepts the Tailscale IPv4 range", async () => {
    await runtime.initialize(); expect(fake.instances).toHaveLength(0);
    expect(fake.menus.at(-1)!.label).toBe("Phone Connection");
    expect(fake.menus.at(-1)!.submenu.map((item) => item.label)).toContain("Connect iPhone…");
    expect(tailscaleAddress()).toBe("100.100.100.10");
    for (const address of ["192.168.1.2", "100.63.255.255", "100.128.0.1", "127.0.0.1"]) { fake.address = address; expect(tailscaleAddress()).toBeUndefined(); }
  });
  it("forwards the registered project resolver to the server started for pairing", async () => {
    const resolveProject = (id: string) => id === "registered-ssh" ? { hostId: "ssh-host", path: "/srv/app" } : undefined;
    runtime = new MobileRuntime({ dataDirectory: root, snapshot: () => ({}), resolveProject,
      commands: new Map(), terminal: {} as MobileServerOptions["terminal"] });
    fake.trusted = await trustedFixture();
    await runtime.createPairing();
    expect(fake.instances[0]!.options.resolveProject).toBe(resolveProject);
  });

  it("selects a private external IPv4 address, preferring Wi-Fi and Ethernet interfaces", () => {
    fake.interfaces = {
      utun0: [{ family: "IPv4", address: "10.3.0.1" }],
      en0: [{ family: "IPv6", address: "fd12::1" }, { family: "IPv4", address: "192.168.3.1", internal: true },
        { family: "IPv4", address: "169.254.3.1" }, { family: "IPv4", address: "172.32.0.1" }],
      en1: [{ family: "IPv4", address: "172.31.9.3" }],
    };
    expect(lanAddress()).toBe("172.31.9.3");
    fake.interfaces.en0!.push({ family: "IPv4", address: "192.168.3.2" });
    expect(lanAddress()).toBe("192.168.3.2");
    fake.interfaces.en0!.pop();
    delete fake.interfaces.en1;
    expect(lanAddress()).toBe("10.3.0.1");
    delete fake.interfaces.utun0;
    expect(lanAddress()).toBeUndefined();
    expect(tailscaleAddress()).toBe("100.100.100.10");
  });

  it("reuses or replaces the separate LAN certificate while preserving the Tailscale identity and pairings", async () => {
    const lanCert = join(directory, "lan-server-cert.pem");
    const lanKey = join(directory, "lan-server-key.pem");
    fake.interfaces = { en0: [{ family: "IPv4", address: "192.168.3.2" }] };
    await runtime.initialize();
    await click("Connect iPhone…");
    const certificate = await readFile(lanCert, "utf8");
    const privateKey = await readFile(lanKey, "utf8");
    expect(fake.instances[0]!.options).toMatchObject({ lanAddress: "192.168.3.2", lanCertificate: certificate, lanPrivateKey: privateKey, lanPort: 0 });
    expect(new X509Certificate(certificate).checkIP("192.168.3.2")).toBe("192.168.3.2");
    expect((await stat(lanKey)).mode & 0o777).toBe(0o600);
    expect(() => createSecureContext({ key: privateKey, cert: certificate })).not.toThrow();

    const tailscaleFiles = ["server-cert.pem", "server-key.pem", "active-certificate-sha256.txt", "devices.json"];
    await writeFile(join(directory, "devices.json"), JSON.stringify([{ id: "tailscale-phone", name: "Phone", hash: "a".repeat(64), expiresAt: Date.now() + 60_000 }]));
    const readTailscale = () => Promise.all(tailscaleFiles.map((file) => readFile(join(directory, file), "utf8")));
    const tailscale = await readTailscale();
    expect(tailscale[0]).not.toBe(certificate);
    await runtime.stop();
    runtime = makeRuntime();
    await runtime.initialize();
    expect(fake.instances.at(-1)!.options.lanCertificate).toBe(certificate);

    await runtime.stop();
    const revokeFingerprint = vi.fn();
    const revoke = vi.fn();
    runtime = makeRuntime({ lanAddress: () => "10.3.0.2", notifications: { revokeFingerprint, revoke } as unknown as MobileServerOptions["notifications"] });
    await runtime.initialize();
    const renewed = await readFile(lanCert, "utf8");
    expect(renewed).not.toBe(certificate);
    expect(new X509Certificate(renewed).checkIP("10.3.0.2")).toBe("10.3.0.2");
    expect(fake.instances.at(-1)!.options).toMatchObject({ lanAddress: "10.3.0.2", lanCertificate: renewed });
    expect(await readTailscale()).toEqual(tailscale);
    expect(revokeFingerprint).not.toHaveBeenCalled();
    expect(revoke).not.toHaveBeenCalled();
  });

  it("continues with Tailscale when the LAN certificate cannot be prepared", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await mkdir(join(directory, "lan-server-key.pem"), { recursive: true });
    runtime = makeRuntime({ lanAddress: () => "192.168.3.2" });
    await runtime.initialize();
    await click("Connect iPhone…");
    expect(warn).toHaveBeenCalledWith("局域网手机连接证书不可用", expect.objectContaining({ code: "EISDIR" }));
    expect(fake.instances[0]!.options.address).toBe(fake.address);
    expect(fake.instances[0]!.options.lanAddress).toBeUndefined();
    expect(fake.instances[0]!.start).toHaveBeenCalledOnce();
    expect(await settings()).toEqual({ enabled: true });
  });

  it("prepares LAN with a relay and forwards the event subscription without Tailscale", async () => {
    const subscribeEvents = vi.fn(() => () => undefined);
    runtime = makeRuntime({ tailscaleAddress: () => undefined, lanAddress: () => "192.168.3.2", subscribeEvents });
    await runtime.initialize();
    await runtime.saveRelayConfig({ enabled: true, url: "wss://relay.example/ws", serverId: "test-mac", serverSecret: "fixture-secret" });
    expect(fake.instances[0]!.options).toMatchObject({ lanAddress: "192.168.3.2", relayFingerprint: expect.stringMatching(/^[a-f0-9]{64}$/u), subscribeEvents });
    expect(fake.instances[0]!.options.address).toBeUndefined();
    await expect(readFile(join(directory, "server-cert.pem"))).rejects.toMatchObject({ code: "ENOENT" });
  });
  it("generates a restricted certificate, displays a local QR, and persists explicit disable", async () => {
    await runtime.initialize(); await click("Connect iPhone…");
    expect(fake.instances[0]!.options.address).toBe(fake.address);
    const cert = new X509Certificate(await readFile(join(directory, "server-cert.pem")));
    expect(cert.checkIP(fake.address!)).toBe(fake.address); expect(cert.checkIP("127.0.0.1")).toBe("127.0.0.1");
    expect((await stat(join(directory, "server-key.pem"))).mode & 0o777).toBe(0o600);
    expect((await stat(directory)).mode & 0o777).toBe(0o700);
    expect(fake.windows).toHaveLength(1);
    expect(fake.windows[0]!.shown).toBe(true);
    expect(fake.windows[0]!.title).toBe("Connect iPhone");
    const html = decodeURIComponent(fake.windows[0]!.loadedURL);
    expect(html).toContain('<html lang="en">');
    expect(html).toContain("ELO");
    expect(html).not.toContain("iPhone Moshi");
    expect(html).toContain("Copy Pairing Info");
    expect(html).toContain("data:image/png;base64,");
    expect(html).not.toContain("temporary-pairing-test-link");
    expect(fake.copy).not.toHaveBeenCalled();
    const event = { preventDefault: vi.fn() };
    fake.windows[0]!.navigate?.(event, "moshi-pairing-copy://local");
    expect(event.preventDefault).toHaveBeenCalledOnce();
    expect(fake.copy).toHaveBeenCalledWith("temporary-pairing-test-link");
    expect(await settings()).toEqual({ enabled: true });
    await click("Turn Off Phone Connection"); expect(fake.instances[0]!.stop).toHaveBeenCalledOnce(); expect(await settings()).toEqual({ enabled: false });
    expect(fake.windows[0]!.destroyed).toBe(true);
  });
  it("localizes pairing QR window, menus, and dialogs for both en and zh-CN", async () => {
    await runtime.initialize();
    await click("Connection Status…");
    expect(fake.dialog).toHaveBeenLastCalledWith(expect.objectContaining({
      title: "Phone Connection",
      message: "Phone connection is not enabled",
    }));
    await click("Revoke All Phones…");
    expect(fake.dialog).toHaveBeenLastCalledWith(expect.objectContaining({
      title: "Revoke Phone Access",
      buttons: ["Cancel", "Revoke"],
    }));

    runtime.setLanguage("zh-CN");
    expect(fake.menus.at(-1)!.label).toBe("手机连接");
    expect(fake.menus.at(-1)!.submenu.map((item) => item.label)).toEqual([
      "连接 iPhone…", "连接状态…", "撤销所有手机授权…", "关闭手机连接",
    ]);
    await click("连接 iPhone…");
    const zhWindow = fake.windows.at(-1)!;
    const zhHtml = decodeURIComponent(zhWindow.loadedURL);
    expect(zhWindow.title).toBe("连接 iPhone");
    expect(zhHtml).toContain('<html lang="zh-CN">');
    expect(zhHtml).toContain("在 iPhone 版 ELO 中打开");
    expect(zhHtml).not.toContain("iPhone Moshi");
    expect(zhHtml).toContain("复制配对信息");
    await click("连接状态…");
    expect(fake.dialog).toHaveBeenLastCalledWith(expect.objectContaining({
      title: "手机连接",
      message: "已开启 · 2 台已配对设备",
    }));
    await click("撤销所有手机授权…");
    expect(fake.dialog).toHaveBeenLastCalledWith(expect.objectContaining({
      title: "撤销手机授权",
      buttons: ["取消", "撤销"],
    }));

    // Error dialog respects active language when Tailscale is unavailable.
    await click("关闭手机连接");
    fake.address = undefined;
    await click("连接 iPhone…");
    expect(fake.dialog).toHaveBeenLastCalledWith(expect.objectContaining({
      type: "error",
      title: "无法开启手机连接",
      message: expect.stringContaining("Tailscale"),
    }));
    runtime.setLanguage("en");
    await click("Connect iPhone…");
    expect(fake.dialog).toHaveBeenLastCalledWith(expect.objectContaining({
      type: "error",
      title: "Unable to Start Phone Connection",
      message: "Please turn on Tailscale or configure a self-hosted relay first.",
    }));
  });
  it("reuses a valid certificate and existing pairings on restart", async () => {
    await runtime.initialize(); await click("Connect iPhone…");
    const cert = await readFile(join(directory, "server-cert.pem"), "utf8");
    await writeFile(join(directory, "devices.json"), '[{"temporary":"paired"}]');
    await runtime.stop(); runtime = makeRuntime(); await runtime.initialize();
    expect(fake.instances).toHaveLength(2); expect(await readFile(join(directory, "server-cert.pem"), "utf8")).toBe(cert);
    expect(await readFile(join(directory, "devices.json"), "utf8")).toContain("paired");
  });
  it("uses an explicitly configured Tailscale HTTPS identity and advertises its DNS name", async () => {
    fake.trusted = await trustedFixture();
    await runtime.initialize(); await click("Connect iPhone…");
    expect(fake.instances[0]!.options).toMatchObject({ address: "100.100.100.10", publicHost: "temporary.tailnet.ts.net",
      certificate: fake.trusted.certificate, privateKey: fake.trusted.privateKey });
    await expect(readFile(join(directory, "server-cert.pem"))).rejects.toMatchObject({ code: "ENOENT" });
  });
  it("revokes only v1 credentials and v1 push registrations when the HTTPS certificate changes", async () => {
    await runtime.initialize(); await click("Connect iPhone…");
    const previousFingerprint = (await readFile(join(directory, "active-certificate-sha256.txt"), "utf8")).trim();
    await writeFile(join(directory, "devices.json"), '[{"temporary":"old device"}]');
    const relay = JSON.stringify([{ id: "relay-id", name: "Relay phone", hash: "a".repeat(64),
      relayAccessHash: "b".repeat(64), expiresAt: Date.now() + 60_000, identityScope: "c".repeat(64) }]);
    await writeFile(join(directory, "relay-devices.json"), relay, { mode: 0o600 });
    await runtime.stop();
    const revoke = vi.fn();
    const revokeFingerprint = vi.fn(async () => undefined);
    fake.trusted = await trustedFixture();
    runtime = new MobileRuntime({ dataDirectory: root, snapshot: () => ({}), commands: new Map(),
      terminal: {} as MobileServerOptions["terminal"], notifications: { revoke, revokeFingerprint } as unknown as MobileServerOptions["notifications"] });
    await runtime.initialize();
    expect(fake.instances.at(-1)!.options.publicHost).toBe("temporary.tailnet.ts.net");
    expect(await readFile(join(directory, "devices.json"), "utf8")).toBe("[]");
    expect(await readFile(join(directory, "relay-devices.json"), "utf8")).toBe(relay);
    expect(revokeFingerprint).toHaveBeenCalledExactlyOnceWith(previousFingerprint);
    expect(revoke).not.toHaveBeenCalled();
  });
  it("rejects QR window navigation and only copies the current invitation", async () => {
    await runtime.initialize();
    await click("Connect iPhone…");
    const first = fake.windows[0]!;
    const event = { preventDefault: vi.fn() };
    first.navigate?.(event, "https://example.invalid/");
    expect(event.preventDefault).toHaveBeenCalledOnce();
    expect(fake.copy).not.toHaveBeenCalled();
    await click("Connect iPhone…");
    expect(first.destroyed).toBe(true);
    first.navigate?.(event, "moshi-pairing-copy://local");
    expect(fake.copy).not.toHaveBeenCalled();
    fake.windows[1]!.navigate?.(event, "moshi-pairing-copy://local");
    expect(fake.copy).toHaveBeenCalledWith("temporary-pairing-test-link");
  });
  it.each(["address", "expiry"])("rotates certificate and revokes pairings after %s changes", async (change) => {
    await runtime.initialize(); await click("Connect iPhone…");
    const original = new X509Certificate(await readFile(join(directory, "server-cert.pem")));
    await writeFile(join(directory, "devices.json"), '[{"temporary":"paired"}]'); await runtime.stop();
    if (change === "address") fake.address = "100.100.100.11";
    else vi.spyOn(Date, "now").mockReturnValue(Date.parse(original.validTo) - 60_000);
    runtime = makeRuntime(); await runtime.initialize();
    const renewed = new X509Certificate(await readFile(join(directory, "server-cert.pem")));
    expect(renewed.fingerprint256).not.toBe(original.fingerprint256); expect(renewed.checkIP(fake.address!)).toBe(fake.address);
    expect(await readFile(join(directory, "devices.json"), "utf8")).toBe("[]");
  });
  it.each(["mismatched key", "damaged certificate"])("repairs a %s before accepting a pairing", async (damage) => {
    await runtime.initialize(); await click("Connect iPhone…");
    const oldCertificate = new X509Certificate(await readFile(join(directory, "server-cert.pem")));
    await writeFile(join(directory, "devices.json"), '[{"temporary":"paired"}]');
    await runtime.stop();
    if (damage === "mismatched key") {
      const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { format: "pem", type: "pkcs8" }, publicKeyEncoding: { format: "pem", type: "spki" } });
      await writeFile(join(directory, "server-key.pem"), privateKey);
    } else await writeFile(join(directory, "server-cert.pem"), "incomplete certificate");
    runtime = makeRuntime(); await runtime.initialize();
    const renewed = new X509Certificate(await readFile(join(directory, "server-cert.pem")));
    expect(renewed.fingerprint256).not.toBe(oldCertificate.fingerprint256);
    expect(createPublicKey(await readFile(join(directory, "server-key.pem"))).export({ format: "der", type: "spki" }))
      .toEqual(renewed.publicKey.export({ format: "der", type: "spki" }));
    const key = await readFile(join(directory, "server-key.pem"));
    const certificate = await readFile(join(directory, "server-cert.pem"));
    expect(() => createSecureContext({ key, cert: certificate })).not.toThrow();
    expect((await stat(join(directory, "server-key.pem"))).mode & 0o777).toBe(0o600);
    expect(await readFile(join(directory, "devices.json"), "utf8")).toBe("[]");
    expect((await readdir(directory)).filter((name) => name.startsWith(".server-"))).toEqual([]);
    expect(fake.instances).toHaveLength(2);
  });
  it("retries an enabled service when Tailscale becomes available", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] }); vi.spyOn(console, "warn").mockImplementation(() => undefined);
    fake.address = undefined; await mkdir(directory); await writeFile(join(directory, "settings.json"), '{"enabled":true}');
    await runtime.initialize(); expect(fake.instances).toHaveLength(0);
    fake.address = "100.100.100.10"; vi.advanceTimersByTime(30_000);
    await vi.waitFor(() => expect(fake.instances[0]?.start).toHaveBeenCalledOnce(), { timeout: 10_000 });
    await click("Turn Off Phone Connection"); vi.advanceTimersByTime(60_000); expect(fake.instances).toHaveLength(1);
  });
  it.each(["retry", "resume", "resume with HTTPS"])("retries a locked Relay Keychain after %s", async (trigger) => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    if (trigger !== "resume with HTTPS") fake.address = undefined;
    const secrets = memoryMobileSecrets();
    const relay = { enabled: true, url: "wss://relay.example/ws", serverId: "test-mac" };
    const ref = relaySecretRef(await loadRelayIdentity(directory, secrets));
    await secrets.set(ref, "fixture-secret");
    await writeFile(join(directory, "settings.json"), JSON.stringify({ enabled: true, relay }));
    const get = secrets.get.bind(secrets);
    let locked = true;
    const read = vi.spyOn(secrets, "get").mockImplementation(async (key) => {
      if (key === ref && locked) throw new Error("Keychain is locked");
      return get(key);
    });
    runtime = new MobileRuntime({ dataDirectory: root, snapshot: () => ({}), commands: new Map(), secrets, terminal: {} as MobileServerOptions["terminal"] });
    await runtime.initialize();
    expect(await runtime.status()).toMatchObject({ running: trigger === "resume with HTTPS", relay: { state: "error", hasSecret: false } });
    expect(fake.dialRelay).not.toHaveBeenCalled();
    locked = false;
    if (trigger === "retry") vi.advanceTimersByTime(30_000);
    else runtime.onSystemResume();
    await vi.waitFor(async () => expect(await runtime.status()).toMatchObject({ running: true, relay: { state: "connected", hasSecret: true } }));
    expect(read.mock.calls.filter(([key]) => key === ref)).toHaveLength(2);
    expect(fake.dialRelay).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ serverSecret: "fixture-secret" }));
  });
  it("binds saved secrets to the persisted origin, fingerprint and server ID before making a connection", async () => {
    fake.address = undefined;
    const relay = { enabled: true, url: "wss://relay.example/ws", fingerprint: "a".repeat(64), serverId: "test-mac" };
    const secrets = memoryMobileSecrets();
    const makeRelayRuntime = () => new MobileRuntime({ dataDirectory: root, snapshot: () => ({}), commands: new Map(), secrets,
      terminal: {} as MobileServerOptions["terminal"] });
    runtime = makeRelayRuntime();
    await runtime.initialize();
    await runtime.saveRelayConfig({ ...relay, serverSecret: "fixture-secret" });
    await runtime.stop();
    runtime = makeRelayRuntime();
    await runtime.initialize();
    fake.dialRelay.mockClear();
    for (const change of [{ url: "wss://evil.example/ws" }, { url: "wss://relay.example:8443/ws" },
      { fingerprint: "b".repeat(64) }, { fingerprint: "" }, { serverId: "another-mac" }]) {
      const input = { ...relay, ...change, serverSecret: "" };
      await expect(runtime.testRelayConfig(input)).resolves.toEqual({ ok: false, error: "请填写中继 Server Secret" });
      await expect(runtime.saveRelayConfig(input)).rejects.toThrow("请填写中继 Server Secret");
    }
    expect(fake.probeRelay).not.toHaveBeenCalled();
    expect(fake.dialRelay).not.toHaveBeenCalled();
    expect(await settings()).toEqual({ enabled: true, relay });
    fake.probeRelay.mockResolvedValue({ ok: true, latencyMs: 1 });
    await expect(runtime.testRelayConfig({ ...relay, url: "wss://RELAY.example:443/other", fingerprint: "A".repeat(64) }))
      .resolves.toEqual({ ok: true, latencyMs: 1 });
    expect(fake.probeRelay).toHaveBeenCalledExactlyOnceWith({ ...relay, url: "wss://relay.example/other", serverSecret: "fixture-secret" });
    await expect(runtime.saveRelayConfig({ ...relay, url: "wss://new.example/ws", serverSecret: "new-secret" })).resolves.toBeUndefined();
    expect(fake.dialRelay).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ url: "wss://new.example/ws", serverSecret: "new-secret" }));
  });
  it("reports corrupt authorization while disabled and status polling leaves the Keychain untouched", async () => {
    const secrets = memoryMobileSecrets();
    const get = vi.spyOn(secrets, "get");
    const set = vi.spyOn(secrets, "set");
    runtime = new MobileRuntime({ dataDirectory: root, snapshot: () => ({}), commands: new Map(), secrets,
      terminal: {} as MobileServerOptions["terminal"] });
    await runtime.initialize();
    await mkdir(directory);
    await writeFile(join(directory, "relay-devices.json"), "[{");
    for (let i = 0; i < 2; i++) {
      expect(await runtime.status()).toMatchObject({ enabled: false, authorizationBlocked: true, devices: [], relay: { serverId: "" } });
    }
    expect(get).not.toHaveBeenCalled();
    expect(set).not.toHaveBeenCalled();
    expect(await readdir(directory)).toEqual(["relay-devices.json"]);
  });
  it("closes an in-flight start when disabled and permits a later explicit start", async () => {
    let release!: () => void; fake.start.mockImplementationOnce(() => new Promise<void>((resolve) => { release = resolve; }));
    await runtime.initialize(); const opening = click("Connect iPhone…");
    await vi.waitFor(() => expect(fake.instances[0]?.start).toHaveBeenCalledOnce(), { timeout: 10_000 });
    const closing = click("Turn Off Phone Connection"); release(); await Promise.all([opening, closing]);
    expect(fake.instances[0]!.stop).toHaveBeenCalledOnce(); expect(await settings()).toEqual({ enabled: false }); expect(fake.copy).not.toHaveBeenCalled();
    await click("Connect iPhone…"); expect(fake.instances).toHaveLength(2); expect(await settings()).toEqual({ enabled: true });
  });
  it("does not open or copy a pairing after application shutdown", async () => {
    let release!: () => void; fake.start.mockImplementationOnce(() => new Promise<void>((resolve) => { release = resolve; }));
    await runtime.initialize(); const opening = click("Connect iPhone…");
    await vi.waitFor(() => expect(fake.instances[0]?.start).toHaveBeenCalledOnce(), { timeout: 10_000 });
    const stopping = runtime.stop(); release(); await Promise.all([opening, stopping]);
    expect(fake.instances[0]!.stop).toHaveBeenCalledOnce(); expect(fake.copy).not.toHaveBeenCalled();
    await click("Connect iPhone…"); expect(fake.instances).toHaveLength(1);
  });
  it("tells 设置 › 手机 its state and paired phones, and revokes or turns off without the menu's dialog", async () => {
    await runtime.initialize();
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, "devices.json"), JSON.stringify([
      { id: "a", name: "旧 iPhone", hash: "a".repeat(64), expiresAt: Date.now() + 60_000 },
      { id: "b", name: "过期的 iPad", hash: "b".repeat(64), expiresAt: Date.now() - 1 },
    ]));
    const stopped = await runtime.status();
    expect(stopped).toMatchObject({ available: true, enabled: false, running: false, tailscale: true,
      devices: [{ id: "a", name: "旧 iPhone", transport: "tailscale", expiresAt: expect.any(String) }],
      relay: { state: "off", enabled: false, hasSecret: false } });
    expect(JSON.stringify(stopped)).not.toContain("aaaa");
    await runtime.pair();
    expect(fake.windows.at(-1)?.shown).toBe(true);
    expect(await runtime.status()).toMatchObject({ enabled: true, running: true, url: "https://temporary.invalid:48847", devices: [{ name: "iPhone 15" }] });
    await runtime.revokeAll();
    expect(fake.dialog).not.toHaveBeenCalled();
    expect(fake.instances[0]!.revokeAll).toHaveBeenCalledOnce();
    await runtime.disable();
    expect(await settings()).toEqual({ enabled: false });
    expect(await runtime.status()).toMatchObject({ enabled: false, running: false });
    fake.address = undefined;
    expect((await runtime.status()).tailscale).toBe(false);
  });
  it("waits for a starting server before revoking its loaded devices", async () => {
    let release!: () => void; fake.start.mockImplementationOnce(() => new Promise<void>((resolve) => { release = resolve; }));
    await runtime.initialize(); const opening = click("Connect iPhone…");
    await vi.waitFor(() => expect(fake.instances[0]?.start).toHaveBeenCalledOnce(), { timeout: 10_000 });
    fake.dialog.mockResolvedValue({ response: 1 }); const revoking = click("Revoke All Phones…");
    release(); await Promise.all([opening, revoking]); expect(fake.instances[0]!.revokeAll).toHaveBeenCalledOnce();
  });
  it("keeps the live server on an equivalent save, but reconnects for a changed path or secret", async () => {
    fake.address = undefined;
    await runtime.initialize();
    const relay = { enabled: true, url: "wss://relay.example/ws", serverId: "test-mac" };
    await runtime.saveRelayConfig({ ...relay, serverSecret: "fixture-secret" });
    await runtime.saveRelayConfig({ ...relay, url: "wss://RELAY.example:443/ws" });
    await runtime.saveRelayConfig({ ...relay, serverSecret: "fixture-secret" });
    expect(fake.dialRelay).toHaveBeenCalledOnce();
    expect(fake.instances[0]!.stop).not.toHaveBeenCalled();
    const changed = { ...relay, url: "wss://relay.example/other" };
    await runtime.saveRelayConfig(changed);
    expect(fake.instances[0]!.stop).toHaveBeenCalledOnce();
    await runtime.saveRelayConfig({ ...changed, serverSecret: "replacement-secret" });
    expect(fake.instances[1]!.stop).toHaveBeenCalledOnce();
    expect(fake.dialRelay).toHaveBeenCalledTimes(3);
    expect(fake.dialRelay).toHaveBeenLastCalledWith(expect.objectContaining({ ...changed, serverSecret: "replacement-secret" }));
  });
  it("wakes relay and rebinds direct listeners immediately on network changes", async () => {
    const secrets = memoryMobileSecrets();
    runtime = makeRuntime({ secrets });
    await runtime.initialize();
    await runtime.saveRelayConfig({
      enabled: true,
      url: "wss://relay.example.test/ws",
      serverId: "mac-1",
      serverSecret: "relay-secret-123",
    });
    expect(fake.instances).toHaveLength(1);
    fake.wakeRelay.mockClear();

    // Same interface addresses: still wakes relay immediately without restarting the server.
    runtime.onNetworkChanged();
    expect(fake.wakeRelay).toHaveBeenCalledTimes(1);
    expect(fake.instances).toHaveLength(1);

    // A changed direct endpoint needs one rebind without probing the outgoing relay.
    fake.address = undefined;
    runtime.onNetworkChanged();
    await vi.waitFor(() => expect(fake.instances).toHaveLength(2));
    expect(fake.instances[0]!.stop).toHaveBeenCalledOnce();
    expect(fake.instances[1]!.options.address).toBeUndefined();
    expect(fake.wakeRelay).toHaveBeenCalledTimes(1);
  });

  it("retries binding a missing Tailscale listener even when the interface IP stays unchanged", async () => {
    const secrets = memoryMobileSecrets();
    let bindAttempts = 0;
    fake.boundTailscaleOverride = (options) => {
      bindAttempts += 1;
      // First start simulates a transient bind error falling back to relay-only.
      return bindAttempts === 1 ? undefined : options.address;
    };
    runtime = makeRuntime({ secrets });
    await runtime.initialize();
    await runtime.saveRelayConfig({
      enabled: true,
      url: "wss://relay.example.test/ws",
      serverId: "mac-1",
      serverSecret: "relay-secret-123",
    });
    expect(fake.instances).toHaveLength(1);
    expect(fake.instances[0]!.boundTailscaleAddress).toBeUndefined();

    // Immediate burst before backoff only wakes relay instead of spinning restarts.
    fake.wakeRelay.mockClear();
    runtime.onNetworkChanged();
    expect(fake.instances).toHaveLength(1);
    expect(fake.wakeRelay).toHaveBeenCalledTimes(1);

    // System resume clears backoff and immediately rebinds the missing direct listener
    // even though fake.address never changed.
    runtime.onSystemResume();
    await vi.waitFor(() => expect(fake.instances).toHaveLength(2));
    expect(fake.instances[0]!.stop).toHaveBeenCalledOnce();
    expect(fake.instances[1]!.boundTailscaleAddress).toBe("100.100.100.10");

    // Once bound, another network event with the same IP does not restart again.
    runtime.onNetworkChanged();
    expect(fake.instances).toHaveLength(2);
  });
});
