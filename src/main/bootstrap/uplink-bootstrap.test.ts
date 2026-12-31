import { execFileSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { duplexPair, PassThrough } from "node:stream";
import { TLSSocket } from "node:tls";
import type { IpcMainInvokeEvent } from "electron";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ipcChannels, type AppSnapshot, type HostRecord } from "../../shared/contracts";
import { normalizeActivityAiSummarySettings } from "../../shared/activity";
import { defaultPluginModelSettings } from "../../shared/plugins/plugin-model-settings";
import { tailscaleChannels, uplinkChannels as ch } from "../../shared/uplink/channels";
import type { HostBinding, UplinkCreateUpCommandResult, UplinkSpaceConfig, UplinkUpTicketSummary } from "../../shared/uplink/contracts";
import type {
  UplinkAcceptOobPairingResult, UplinkInitOwnerResult, UplinkOobPairingSession, UplinkSignedDeviceRoster,
} from "../../shared/uplink/contracts";
import { parseOobDevicePairingUri } from "../../shared/uplink/pairing-uri";
import { computeUpAttestationMac, type UpTicket } from "../hosts/pending-up-tickets";
import { AppleICloudKeychain } from "../hosts/apple-icloud-keychain";
import { HostBindingRegistry } from "../hosts/host-binding";
import { HostStore } from "../hosts/host-store";
import { HostUplinkStore } from "../hosts/host-uplink-store";
import { reserveTerminalConnection } from "../hosts/uplink-orchestrator";
import { UplinkRosterManager } from "../hosts/uplink-roster-manager";
import { registerIpcHandlers, type IpcDependencies } from "../ipc/register-ipc";
import { testCertificate } from "../mobile/relay/network-test-support";
import { KeychainSshRunner } from "../remote";
import { closeSshHostLocally, installUplinkSubsystem, observeNetworkChanges } from "./uplink-bootstrap";

const mock = vi.hoisted(() => {
  const handlers = new Map<string, (event: IpcMainInvokeEvent, payload?: unknown) => Promise<unknown>>();
  const ipcMain = {
    handle: vi.fn((channel, handler) => { handlers.set(channel, handler); }),
    removeHandler: vi.fn((channel) => { handlers.delete(channel); }),
    on: vi.fn(), removeListener: vi.fn(),
  };
  return {
    interfaces: vi.fn(() => ({})), checkRemoteHealth: vi.fn(), handlers, ipcMain, root: "", dialog: vi.fn(), resolveProxy: vi.fn(), fetch: vi.fn(),
    spawn: vi.fn(), execFile: vi.fn(), connect: vi.fn(), tls: vi.fn(),
  };
});
vi.mock("electron", () => ({
  app: { getAppPath: () => mock.root, isPackaged: false },
  ipcMain: mock.ipcMain, dialog: { showMessageBox: mock.dialog },
  session: { defaultSession: { resolveProxy: mock.resolveProxy } },
  BrowserWindow: { getAllWindows: () => [] }, nativeTheme: {}, Notification: { isSupported: () => false },
}));
vi.mock("node:os", async (original) => ({ ...await original<typeof import("node:os")>(), networkInterfaces: mock.interfaces }));
vi.mock("node:net", async (original) => ({ ...await original<typeof import("node:net")>(), connect: mock.connect }));
vi.mock("node:tls", async (original) => ({ ...await original<typeof import("node:tls")>(), connect: mock.tls }));
vi.mock("node:child_process", async (original) => {
  const actual = await original<typeof import("node:child_process")>();
  return {
    ...actual, spawn: mock.spawn,
    execFile: (exe: string, ...args: unknown[]) => exe === "/usr/bin/ssh-keygen"
      ? Reflect.apply(actual.execFile, null, [exe, ...args]) : mock.execFile(exe, ...args),
  };
});
vi.mock("node:fs/promises", async (original) => {
  const fs = await original<typeof import("node:fs/promises")>();
  return { ...fs, lstat: async (path: string, options?: { bigint: boolean }) =>
    path.endsWith("/ssh") ? { isSocket: () => true } : fs.lstat(path, options) };
});
vi.mock("../network/http-client", () => ({ fetchWithMainHttpClient: mock.fetch }));

const target = { address: "dev.test", sshPort: 22, username: "dev" };
const host: HostRecord = {
  id: "h1", displayName: "Dev", ...target, authKind: "ssh-agent", preferredTransport: "ssh", createdAt: "", updatedAt: "",
};
const relay = { relayUrl: "https://relay.test", spaceId: "team" };
const config = { ...relay, enabled: true, bypassSystemProxy: false };
const space: UplinkSpaceConfig = { ...config, clientId: "mac" };
const key = Buffer.alloc(32, 5).toString("base64");
const binding: HostBinding = {
  ...relay, localHostId: host.id, boundTarget: target, bindingId: "b", bindingRevision: 3,
  uplinkHostId: "host_0123456789abcdef", sshLoopbackPort: 22, noisePubKey: key,
  routePolicy: "uplink-only", enrolledAt: "now",
};
const frame = {};
const event = { senderFrame: frame, sender: { mainFrame: frame } } as IpcMainInvokeEvent;
const invoke = (channel: string, payload?: unknown) => mock.handlers.get(channel)!(event, payload);
const digest = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const installations: Awaited<ReturnType<typeof installUplinkSubsystem>>[] = [];
const clean = new Set<string>();
const invalidateHost = vi.fn();
const credentials = new Map<string, string>();
const keychain = {
  setSecret: vi.fn(async (ref, value) => { credentials.set(ref, value); }),
  getSecret: vi.fn(async (ref) => credentials.get(ref) ?? null),
};
const disposeAskpass = vi.fn(async () => {});
const askpass = { acquireForHost: vi.fn(async () => ({ env: {}, dispose: disposeAskpass })) };
const profile = "test-profile";
let directory: string;
let binary: string;
const children: Array<EventEmitter & { kill: ReturnType<typeof vi.fn> }> = [];
const requests: Array<{ method: string; params: Record<string, unknown>; helperEpoch?: number }> = [];
let rosterId: string;
let epoch: number;
let badReply: boolean;
let rosterPadding: number;
let hostOnline: boolean;

beforeEach(async () => {
  vi.clearAllMocks();
  mock.interfaces.mockReturnValue({});
  mock.fetch.mockReset();
  mock.tls.mockReset();
  rosterPadding = 0;
  hostOnline = true;
  mock.root = await mkdtemp(join(tmpdir(), "uplink-bootstrap-"));
  clean.add(mock.root);
  directory = join(mock.root, profile);
  binary = join(mock.root, "build", "runtime", "bin", "elo-uplink");
  children.length = requests.length = 0;
  rosterId = binding.uplinkHostId;
  epoch = 7;
  badReply = false;
  mock.resolveProxy.mockResolvedValue("PROXY proxy.test:8080; DIRECT");
  mock.dialog.mockResolvedValue({ response: 0 });
  mock.spawn.mockImplementation(() => {
    const child = Object.assign(new EventEmitter(), { kill: vi.fn() });
    children.push(child);
    return child;
  });
  // Exercise the actual JSON-line encoder and reader over a split, in-memory stream.
  mock.connect.mockImplementation(() => {
    const [socket, peer] = duplexPair();
    peer.on("error", () => {});
    peer.once("data", (chunk: Buffer) => {
      expect(chunk.toString().endsWith("\n")).toBe(true);
      const req = JSON.parse(chunk.toString());
      requests.push(req);
      const replies = {
        health: { healthy: true, profile, helperEpoch: epoch, lastError: null },
        set_proxy_config: { updated: true },
        list_hosts: { online: true, hosts: [{ host_id: rosterId, online: hostOnline, status: hostOnline ? "active" : "offline", noise_pub_key: key,
          name: "x".repeat(rosterPadding) }] },
        resolve_uplink_lease: { ...req.params, profile, route: "uplink", leaseId: "lease", generation: epoch },
      };
      const reply = JSON.stringify({
        id: badReply ? "wrong" : req.id, ok: true, helperEpoch: epoch, result: replies[req.method as keyof typeof replies],
      });
      peer.write(reply.slice(0, 5));
      queueMicrotask(() => peer.end(reply.slice(5) + "\n"));
    });
    return socket;
  });
});

afterEach(async () => {
  for (const subsystem of installations.splice(0)) subsystem.dispose();
  mock.handlers.clear();
  credentials.clear();
  vi.restoreAllMocks();
  vi.useRealTimers();
  await Promise.all([...clean].map((path) => rm(path, { recursive: true, force: true })));
  clean.clear();
});

async function install({ missing = false, testRoot, appleKeychain, snapshot }: {
  missing?: boolean; testRoot?: string; appleKeychain?: AppleICloudKeychain; snapshot?: AppSnapshot;
} = {}) {
  if (!missing) {
    await mkdir(dirname(binary), { recursive: true });
    await writeFile(binary, "", { mode: 0o700 });
  }
  clean.add(`/tmp/elo-uplink-${process.getuid?.() ?? "user"}-${digest(JSON.stringify([directory, profile])).slice(0, 20)}`);
  const hosts = new HostStore(join(directory, "hosts.json"));
  const subsystem = await installUplinkSubsystem({
    dataDirectory: directory, testRoot, appleKeychain, runtimeProfile: { userDataDirectoryName: profile },
    ipcMain: mock.ipcMain, isTrustedSender: (source) => source === event, keychain, askpass, sshPath: "/test/ssh",
    getHost: async (id) => id === host.id ? host : hosts.get(id), isLocalHost: (h) => h.id === "local",
    getSnapshot: () => snapshot,
    saveHost: (h) => hosts.save(h), removeHost: (id) => hosts.remove(id), hostsChanged: vi.fn(),
    knownHostsPath: join(directory, "known_hosts"),
    invalidateHost, closeDirectMaster: vi.fn(), checkRemoteHealth: mock.checkRemoteHealth,
  });
  installations.push(subsystem);
  return subsystem;
}

describe("Uplink main lifecycle", () => {
  it("debounces VPN interface changes, ignores reorder and disposes pending work", async () => {
    vi.useFakeTimers();
    const changed = vi.fn();
    const ethernet = { family: "IPv4" as const, address: "10.0.0.5", netmask: "255.255.255.0",
      internal: false, mac: "00:00:00:00:00:00", cidr: "10.0.0.5/24" };
    const vpn = { ...ethernet, address: "100.64.0.8" };
    let active = { en0: [ethernet], utun5: [vpn] };
    const stop = observeNetworkChanges(changed, () => active);
    active = { utun5: [vpn], en0: [ethernet] };
    await vi.advanceTimersByTimeAsync(2_500);
    active.utun5 = [];
    await vi.advanceTimersByTimeAsync(1_999);
    expect(changed).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(changed).toHaveBeenCalledOnce();
    active.utun5 = [vpn];
    await vi.advanceTimersByTimeAsync(1_500);
    stop();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(changed).toHaveBeenCalledOnce();
  });

  it.each(["unconfigured", "disabled", "missing", "testRoot"])("keeps %s profiles completely direct", async (mode) => {
    const persisted = new HostUplinkStore(directory, new HostBindingRegistry());
    if (mode !== "unconfigured") {
      await persisted.saveSpace({ ...space, enabled: mode !== "disabled" });
      await persisted.saveBinding(binding);
    }
    const subsystem = await install({ missing: mode === "missing", testRoot: mode === "testRoot" ? directory : undefined });
    const read = vi.spyOn(subsystem.store, "read");
    expect(await subsystem.resolveRoute(host)).toBeUndefined();
    expect(await subsystem.resolveTerminalRoute(host)).toBeUndefined();
    await subsystem.onSystemResume();
    expect(read).not.toHaveBeenCalled();
    expect(mock.spawn).not.toHaveBeenCalled();
    expect(mock.connect).not.toHaveBeenCalled();
    expect(mock.resolveProxy).not.toHaveBeenCalled();
    expect(mock.handlers.has(tailscaleChannels.discover)).toBe(true);
    await expect(mock.handlers.get(ch.getSpace)!({ ...event })).rejects.toThrow(/Untrusted/);
    subsystem.dispose();
    subsystem.dispose();
    expect(mock.handlers.size).toBe(0);
  });

  it("runs the actual save and remove IPC callbacks without remote side effects", async () => {
    const uplink = await install({ testRoot: directory });
    const edited = vi.spyOn(uplink, "onHostEdited");
    await uplink.store.saveSpace(space);
    await uplink.store.saveBinding(binding);
    const old = uplink.bindingRegistry.createHandle(host.id, "editor");
    let current = host;
    const onHostRemoved = vi.fn();
    const unregister = registerIpcHandlers({
      uplink, onHostRemoved, trustedSender: () => true,
      coordinator: {
        subscribe: () => () => {}, getSnapshot: () => ({ hosts: [], tasks: [] }),
        reloadHosts: vi.fn(), syncHost: vi.fn(), reloadManualSessions: vi.fn(), reloadTasks: vi.fn(),
      },
      hostStore: { list: async () => [current], get: async () => current, save: async (h: HostRecord) => current = h, remove: vi.fn() },
      sshRunner: { closeHost: vi.fn() }, manualSessionStore: { removeHost: vi.fn() }, workbenchStore: { removeHost: vi.fn() },
      terminal: { onData: () => () => {}, onExit: () => () => {}, closeHost: vi.fn() },
    } as unknown as IpcDependencies);
    try {
      await invoke(ipcChannels.hostSave, { ...host, hostId: host.id, displayName: "New" });
      expect(edited).toHaveBeenCalledWith(host, expect.objectContaining({ displayName: "New" }));
      expect(uplink.bindingRegistry.isHandleCurrent(old)).toBe(true);
      expect(invalidateHost).not.toHaveBeenCalled();
      await invoke(ipcChannels.hostSave, { ...host, hostId: host.id, sshPort: 2222 });
      expect(uplink.bindingRegistry.isHandleCurrent(old)).toBe(false);
      expect(invalidateHost).toHaveBeenCalledExactlyOnceWith(host.id, old.bindingRevision);
      expect(await uplink.store.getBinding(host.id)).toBeUndefined();
      await uplink.store.saveBinding({ ...binding, boundTarget: { ...target, sshPort: 2222 } });
      await invoke(ipcChannels.hostRemove, { hostId: host.id });
      expect(onHostRemoved).toHaveBeenCalledExactlyOnceWith(host.id);
      expect(await uplink.store.listBindings()).toEqual([]);
      expect(await uplink.store.listPendingOps()).toEqual([]);
      expect(mock.spawn).not.toHaveBeenCalled();
      expect(mock.fetch).not.toHaveBeenCalled();
    } finally { unregister(); }
  });

  it("defaults the all-Mac decommission warning to cancel before any mutation", async () => {
    const { store } = await install();
    await store.saveSpace(space);
    await store.saveBinding(binding);
    await expect(invoke(ch.hostDecommission, { hostId: host.id })).rejects.toThrow(/cancelled/);
    expect(mock.dialog).toHaveBeenCalledWith(expect.objectContaining({
      type: "warning", cancelId: 0, defaultId: 0, detail: expect.stringMatching(/Space.*所有 Mac/u),
    }));
    expect(await store.getBinding(host.id)).toEqual(binding);
    expect(await store.listPendingOps()).toEqual([]);
    expect(mock.spawn).not.toHaveBeenCalled();
  });
});

describe.skipIf(process.platform !== "darwin")("macOS Uplink adapters", () => {
  it("schedules name repair on startup, space activation and rename without waiting on the relay", async () => {
    const persisted = new HostUplinkStore(directory, new HostBindingRegistry());
    await persisted.saveSpace(space);
    const names = vi.spyOn(UplinkRosterManager.prototype, "syncHostDisplayNames").mockRejectedValue(new Error("offline"));
    const subsystem = await install();
    expect(names).toHaveBeenCalledOnce();
    await subsystem.store.saveSpace({ ...space, enabled: false });
    expect(names).toHaveBeenCalledOnce();
    await subsystem.store.saveSpace(space);
    await subsystem.onHostEdited(host, { ...host, displayName: "New" });
    expect(names).toHaveBeenCalledTimes(3);
  });

  it("wires VPN changes to route invalidation and immediate daemon health checks until dispose", async () => {
    const persisted = new HostUplinkStore(directory, new HostBindingRegistry());
    await persisted.saveSpace(space);
    vi.useFakeTimers();
    mock.interfaces.mockReturnValue({ utun6: [{ address: "100.64.0.5", family: "IPv4", internal: false }] });
    const subsystem = await install();
    const change = vi.spyOn(subsystem.orchestrator, "onNetworkChanged").mockResolvedValue();
    mock.interfaces.mockReturnValue({});
    await vi.advanceTimersByTimeAsync(2_500);
    expect(change).toHaveBeenCalledOnce();
    expect(mock.checkRemoteHealth).toHaveBeenCalledOnce();
    subsystem.dispose();
    mock.interfaces.mockReturnValue({ en0: [{ address: "10.0.0.4", internal: false }] });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(mock.checkRemoteHealth).toHaveBeenCalledOnce();
  });

  it("does not resolve a new lease when closing an offline host with no tracked master", async () => {
    const subsystem = await install();
    await subsystem.store.saveSpace(space);
    await subsystem.store.saveBinding(binding);
    const runner = new KeychainSshRunner(askpass, "/test/ssh", undefined, subsystem.resolveRoute);
    await closeSshHostLocally(runner, host);
    expect(mock.spawn).not.toHaveBeenCalled();
    expect(mock.connect).not.toHaveBeenCalled();
    expect((await subsystem.resolveRoute(host))?.route).toBe("uplink");
  });

  it("aborts an in-flight start when disabled and keeps later resume events dormant", async () => {
    const subsystem = await install();
    await subsystem.store.saveSpace(space);
    await subsystem.store.saveBinding(binding);
    let finish!: (pac: string) => void;
    mock.resolveProxy.mockReturnValueOnce(new Promise<string>((resolve) => { finish = resolve; }));
    const route = subsystem.resolveRoute(host);
    await vi.waitFor(() => expect(mock.resolveProxy).toHaveBeenCalledOnce());
    await subsystem.store.saveSpace({ ...space, enabled: false });
    finish("DIRECT");
    await expect(route).rejects.toThrow();
    await subsystem.onSystemResume();
    expect(children[0].kill).toHaveBeenCalledOnce();
    expect(requests.map((r) => r.method)).toEqual(["health"]);
    expect(mock.spawn).toHaveBeenCalledOnce();
  });

  it("re-handshakes after a child exit and never asks the system proxy in bypass mode", async () => {
    const subsystem = await install();
    await subsystem.store.saveSpace({ ...space, bypassSystemProxy: true });
    await subsystem.store.saveBinding(binding);
    const first = await subsystem.resolveRoute(host);
    children[0].emit("exit", 1);
    epoch++;
    const next = await subsystem.resolveRoute(host);
    expect(next?.generation).toBe(epoch);
    expect(next?.controlPath).not.toBe(first?.controlPath);
    expect(mock.spawn).toHaveBeenCalledTimes(2);
    expect(mock.resolveProxy).not.toHaveBeenCalled();
    expect(requests.filter((r) => r.method === "set_proxy_config")).toEqual(
      expect.arrayContaining([expect.objectContaining({ params: { candidates: ["DIRECT"], bypassSystemProxy: true } })]),
    );
  });

  it("deduplicates startup, scopes the UDS by profile and separates PTY and multiplexed leases", async () => {
    directory = join(mock.root, "目录".repeat(25), profile);
    const subsystem = await install();
    await subsystem.store.saveSpace(space);
    expect(await subsystem.resolveRoute(host)).toBeUndefined();
    await subsystem.store.saveBinding(binding);
    expect(mock.spawn).not.toHaveBeenCalled();
    const [sessionLease, terminal] = await Promise.all([subsystem.resolveRoute(host), subsystem.resolveTerminalRoute(host)]);
    expect(mock.spawn).toHaveBeenCalledTimes(1);
    const [exe, args] = mock.spawn.mock.calls[0];
    expect(exe).toBe(binary);
    expect(args).toEqual(["daemon", "--profile", profile, "--config-dir", directory, "--socket", expect.stringMatching(/^\/tmp\/elo-uplink-/u)]);
    expect(Buffer.byteLength(args.at(-1))).toBeLessThan(104);
    expect(sessionLease?.controlPath).not.toBe("none");
    expect(terminal?.controlPath).toBe("none");
    expect(terminal?.sshPrefixArgs[1]).toContain(args.at(-1));
    expect(requests[0].method).toBe("health");
    expect(requests[1]).toMatchObject({ method: "set_proxy_config", helperEpoch: epoch,
      params: { candidates: ["PROXY proxy.test:8080", "DIRECT"], bypassSystemProxy: false } });
    expect(requests[2]).toMatchObject({ method: "resolve_uplink_lease", helperEpoch: epoch,
      params: { bindingRevision: binding.bindingRevision, bindingId: binding.bindingId, localHostId: host.id } });
    expect(await invoke(ch.hostStatus, { hostId: host.id })).toMatchObject({ runtime: { relayHostOnline: true } });
    await subsystem.onSystemResume();
    expect(subsystem.orchestrator.networkEpoch).toBe(1);
    expect(requests.at(-1)?.method).toBe("set_proxy_config");
    badReply = true;
    await expect(subsystem.resolveRoute(host)).rejects.toThrow(/Stale/);
    await subsystem.store.saveSpace({ ...space, enabled: false });
    expect(children[0].kill).toHaveBeenCalledOnce();
    expect(await subsystem.resolveRoute(host)).toBeUndefined();
  });

  it("keeps the enrolled client ID and Keychain identity when re-saving with or without a Space key", async () => {
    const { store } = await install();
    mock.fetch.mockResolvedValueOnce(Response.json({ space_id: space.spaceId, client_id: space.clientId, client_token: "client-secret" }));
    const saved = await invoke(ch.saveSpace, { ...config, spaceKey: "space-secret" }) as UplinkSpaceConfig;
    expect(mock.fetch).toHaveBeenCalledWith("https://relay.test/api/v2/clients/enroll", expect.objectContaining({
      redirect: "error", headers: expect.objectContaining({ Authorization: "Bearer space-secret" }),
    }));
    const [ref, item] = keychain.setSecret.mock.calls[0];
    expect(decodeURIComponent(ref)).toBe(`keychain://elo-uplink/${profile}:team:mac`);
    expect(JSON.parse(item)).toMatchObject({ relay_url: space.relayUrl, client_token: "client-secret" });
    for (const spaceKey of ["space-secret", "", undefined]) {
      expect(await invoke(ch.saveSpace, { ...config, bypassSystemProxy: true, spaceKey })).toEqual({
        ...saved, clientId: "mac", bypassSystemProxy: true,
      });
    }
    expect(keychain.setSecret).toHaveBeenCalledOnce();
    expect(credentials.get(ref)).toBe(item);
    expect(mock.fetch).toHaveBeenCalledOnce();
    expect(JSON.stringify(await store.read())).not.toMatch(/secret|client_private|spaceKey/u);
    expect(mock.spawn).not.toHaveBeenCalled();
  });

  it("re-enrolls on a missing Keychain item, but never on a Keychain read error", async () => {
    const { store } = await install();
    await store.saveSpace(space);
    const input = { ...config, spaceKey: "space-secret" };
    keychain.getSecret.mockRejectedValueOnce(new Error("Keychain locked"));
    await expect(invoke(ch.saveSpace, input)).rejects.toThrow("registration failed");
    expect(mock.fetch).not.toHaveBeenCalled();
    expect(await store.getSpace()).toEqual(space);
    mock.fetch.mockResolvedValueOnce(Response.json({ space_id: space.spaceId, client_id: "replacement", client_token: "secret" }));
    expect(await invoke(ch.saveSpace, input)).toMatchObject({ clientId: "replacement" });
    expect(mock.fetch).toHaveBeenCalledOnce();
  });

});

async function mockSshHost(arch: "x64" | "arm64", {
  broken = false, system = arch === "x64" ? "x86_64 2200" : "aarch64 2200", persistence = "systemd-linger",
  decommissionExit = 0,
} = {}) {
  const inspection: Record<string, unknown> = {};
  const dir = join(mock.root, "out", "uplink");
  await mkdir(dir, { recursive: true });
  const file = `elo-uplink-linux-${arch}.tar.gz`;
  const archiveSha256 = digest("archive");
  const binarySha256 = digest("binary");
  await writeFile(join(dir, file), broken ? "damaged" : "archive");
  await writeFile(join(dir, "uplink-manifest.json"), JSON.stringify({
    version: "1.2.3", protocolVersion: 2,
    artifacts: [{ platform: "linux", arch, file, archiveSha256, binarySha256 }],
  }));
  let uploadedHash = "";
  const upload = vi.spyOn(KeychainSshRunner.prototype, "uploadFile").mockImplementation(async (_host, path) => {
    uploadedHash = createHash("sha256").update(await readFile(path)).digest("hex");
  });
  const calls: Array<{ args: readonly string[]; input: string }> = [];
  vi.spyOn(KeychainSshRunner.prototype, "spawnStream").mockImplementation(async (_h, args, options) => {
    expect(options?.extraSshArgs).toContain("StrictHostKeyChecking=yes");
    const streams = { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() };
    const child = Object.assign(new EventEmitter(), streams);
    let input = "";
    streams.stdin.on("data", (chunk) => { input += chunk.toString(); });
    streams.stdin.on("end", () => {
      calls.push({ args, input });
      let output: string;
      if (args.includes("init")) {
        output = JSON.stringify({ host_id: rosterId, host_pub: key, ssh_loopback_port: 22 });
      } else if (args.includes("authorize")) {
        output = '{"authorized":true}';
      } else if (args.includes("install")) {
        output = JSON.stringify({ running: true, persistence });
      } else if (args.includes("stage")) {
        output = uploadedHash;
      } else if (args.includes("read-host-session-meta")) {
        output = JSON.stringify({ v: 1, hostId: binding.uplinkHostId, updatedAt: "2026-01-01T00:00:00Z", entries: {} });
      } else if (args.includes("core-roots")) {
        output = "/home/dev\0/home/dev\0";
      } else if (args.includes("chat-host-node")) {
        output = "v22.5.0";
      } else if (args.includes("install-chat-host")) {
        output = "";
      } else if (args.includes("install-core")) {
        output = "0.1.0";
      } else if (args.includes("verify-core")) {
        output = "ready";
      } else if (args.includes("anchor-owner")) {
        output = JSON.stringify({ ok: true, ...JSON.parse(input) });
      } else if (args.includes("service") && args.includes("status")) {
        output = JSON.stringify({ process: { boot_instance_id: "boot" } });
      } else if (args.some((arg) => arg.includes("grep -Fq"))) {
        output = "removed";
      } else {
        output = (args.includes("inspect") ? "" : system + "\n") + JSON.stringify({
          home_free_kib: 12345, home_executable: true, ca_available: true, proxy_env: [], persistence: "unknown", running: false,
          ...inspection,
        });
      }
      streams.stdout.end(output + "\n");
      child.emit("close", args.includes("decommission") ? decommissionExit : 0);
    });
    return child as unknown as ChildProcessWithoutNullStreams;
  });
  mock.execFile.mockImplementation((_exe, args, _options, cb) => {
    const marker = args.at(-1).split(" ").at(-1);
    const output = args.at(-1).includes("service status") ? JSON.stringify({ persistence: inspection.persistence ?? persistence })
      : args.includes("-W") ? "SSH-2.0-OpenSSH" : marker;
    queueMicrotask(() => cb(null, output));
    return { stdin: new PassThrough() };
  });
  credentials.set(`keychain://elo-uplink/${encodeURIComponent(profile + ":team:mac")}`,
    JSON.stringify({ relay_url: relay.relayUrl, client_private: key, client_token: "client-secret" }));
  return { calls, upload, file, binarySha256, archiveSha256, inspection };
}

async function addDarwinArchive(dir: string, arch: "x64" | "arm64") {
  const path = join(dir, "uplink-manifest.json");
  const manifest = JSON.parse(await readFile(path, "utf8"));
  const file = `elo-uplink-darwin-${arch}.tar.gz`;
  const executable = `#!/bin/sh\n# ${arch}\necho "elo-uplink ${manifest.version}"\n`;
  await writeFile(join(dir, "elo-uplink"), executable);
  const archive = execFileSync("/usr/bin/tar", ["-czf", "-", "elo-uplink"], {
    cwd: dir, env: { ...process.env, COPYFILE_DISABLE: "1" },
  });
  await writeFile(join(dir, file), archive);
  const archiveSha256 = digest(archive);
  manifest.artifacts.push({ platform: "darwin", arch, file, archiveSha256, binarySha256: digest(executable) });
  await writeFile(path, JSON.stringify(manifest));
  return { file, archive, archiveSha256, executable };
}

// Replay the SSH payload with only the selected tools available in a temporary HOME.
async function remoteShell(...tools: string[]) {
  await Promise.all(tools.map((tool) => symlink(tool, join(mock.root, basename(tool)))));
  return (args: readonly string[]) => execFileSync("/bin/sh", args.slice(1), {
    cwd: mock.root, encoding: "utf8", stdio: "pipe",
    env: { HOME: mock.root, PATH: mock.root, SSH_CONNECTION: "192.0.2.1 1234 192.0.2.2 2200" },
  });
}

describe.skipIf(process.platform !== "darwin")("SSH enrollment", () => {
  it("wires summary opt-in, verified stdin writes, language refresh, removal and metadata reconnects", async () => {
    vi.useFakeTimers();
    const snapshot: AppSnapshot = {
      language: "en", stages: [], tasks: [], hosts: [{ host, runtimeState: "online",
        sessions: [{ id: "s", hostId: host.id, provider: "tmux", runtimeState: "ready", remoteSessionId: "app" }] }],
    };
    const subsystem = await install({ snapshot });
    const { calls, inspection } = await mockSshHost("x64", { system: "Linux x86_64 22" });
    Object.assign(inspection, {
      host_id: binding.uplinkHostId, noise_pub_key: key, space_id: space.spaceId, relay_url: space.relayUrl, ssh_loopback_port: 22,
    });
    await subsystem.store.saveSpace(space);
    await subsystem.store.saveBinding(binding);
    const apiKey = vi.fn(async () => "test-key-on-stdin");
    subsystem.connectActivity({
      titles: { getSnapshot: async () => ({}), peekConversationId: () => undefined, importHostTitle: vi.fn(),
        hostTitle: () => ({ title: "Dev title", titleSource: "custom", updatedAt: "2026-02-01T00:00:00Z" }) },
      summaries: { loadCachedSummaries: async () => {}, hostSummary: vi.fn(), importHostSummary: vi.fn() },
      inbox: { hostSessionMarks: async () => new Map(), importHostMarks: vi.fn() },
    }, { settings: () => normalizeActivityAiSummarySettings({ enabled: true }), pluginModelSettings: () => defaultPluginModelSettings, apiKey });
    await vi.advanceTimersByTimeAsync(500);
    const writes = (label: string) => calls.filter(({ args }) => args.includes(label));
    await vi.waitFor(() => expect(writes("write-host-session-meta")).toHaveLength(1));
    expect(JSON.parse(writes("write-host-session-meta")[0].input).entries["tmux:app"].title).toBe("Dev title");
    expect(apiKey).not.toHaveBeenCalled();
    await invoke(ch.hostSetSummarySync, { hostId: host.id, enabled: true });
    await vi.advanceTimersByTimeAsync(500);
    const status = () => invoke(ch.hostSummarySyncStatus, { hostId: host.id });
    await vi.waitFor(async () => expect(await status()).toBe("synced"));
    expect(JSON.parse(writes("summary-provider")[0].input)).toMatchObject({ language: "en", apiKey: "test-key-on-stdin" });
    snapshot.language = "zh-CN";
    subsystem.observeHostSessions(snapshot);
    await vi.advanceTimersByTimeAsync(500);
    await vi.waitFor(() => expect(writes("summary-provider")).toHaveLength(2));
    expect(JSON.parse(writes("summary-provider")[1].input).language).toBe("zh");
    snapshot.hosts[0].runtimeState = "disconnected";
    subsystem.observeHostSessions(snapshot);
    await invoke(ch.hostSetSummarySync, { hostId: host.id, enabled: false });
    await vi.advanceTimersByTimeAsync(500);
    expect(await status()).toBe("waiting");
    expect(writes("summary-provider")).toHaveLength(2);
    snapshot.hosts[0].runtimeState = "online";
    subsystem.observeHostSessions(snapshot);
    await vi.advanceTimersByTimeAsync(500);
    await vi.waitFor(async () => expect(await status()).toBe("removed"));
    expect(writes("summary-provider")[2].input).toBe("");
    expect(writes("summary-provider")[2].args[2]).toContain("rm -f");
    expect(JSON.stringify(calls.map(({ args }) => args))).not.toMatch(/test-key-on-stdin|Dev title/u);
    expect(JSON.stringify(await subsystem.store.read())).not.toContain("test-key-on-stdin");
  });

  it("checks the bound SSH identity before projection or Core deployment and keeps task JSON on stdin", async () => {
    vi.useFakeTimers();
    const snapshot: AppSnapshot = {
      language: "en", stages: [], hosts: [{ host, runtimeState: "online",
        sessions: [{ id: "s", hostId: host.id, provider: "tmux", runtimeState: "ready", remoteSessionId: "app" }] }],
      tasks: [{ id: "t", title: "Task for dev", sessionId: "s", stage: "plan", updatedAt: "2026-01-01T00:00:00Z",
        createdAt: "2026-01-01T00:00:00Z", checklist: [], priority: "medium" }],
    };
    const subsystem = await install({ snapshot });
    const { calls, inspection } = await mockSshHost("x64", { system: "Linux x86_64 22" });
    await subsystem.store.saveSpace(space);
    await subsystem.store.saveBinding(binding);
    await vi.advanceTimersByTimeAsync(3000);
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    const input = { hostId: host.id, enableHooks: false };
    await expect(invoke(ch.hostDeployCore, input)).resolves.toMatchObject({ ok: false, socketReady: false });
    expect(calls.every(({ args }) => args[2].includes("uname -s"))).toBe(true);
    Object.assign(inspection, {
      host_id: binding.uplinkHostId, noise_pub_key: key, space_id: space.spaceId, relay_url: space.relayUrl, ssh_loopback_port: 22,
    });
    subsystem.scheduleHostTasks();
    await vi.advanceTimersByTimeAsync(3000);
    await vi.waitFor(() => expect(calls.some(({ args }) => args.includes("host-tasks"))).toBe(true));
    const write = calls.find(({ args }) => args.includes("host-tasks"))!;
    expect(write.args.join(" ")).not.toContain("Task for dev");
    expect(JSON.parse(write.input)).toMatchObject({ hostId: binding.uplinkHostId, tasks: [{ title: "Task for dev" }] });
    const dir = join(mock.root, "out", "core");
    await mkdir(dir, { recursive: true });
    const file = "elo-core-linux-x64.tar.gz";
    await writeFile(join(dir, file), "core archive");
    await writeFile(join(dir, "core-manifest.json"), JSON.stringify({
      protocolVersion: 1, version: "0.1.0", artifacts: [{
        file, arch: "x64", platform: "linux", binarySha256: digest("binary"), archiveSha256: digest("core archive"),
      }],
    }));
    const chatHostDir = join(mock.root, "out", "chat-host");
    const chatHost = "export {};\n";
    await mkdir(chatHostDir, { recursive: true });
    await writeFile(join(chatHostDir, "elo-chat-host.mjs"), chatHost);
    await expect(invoke(ch.hostDeployCore, input)).resolves.toEqual({
      ok: true, socketReady: true, coreVersion: "0.1.0", hooksInstalled: false, roots: ["/home/dev"],
    });
    expect(calls.find(({ args }) => args.includes("install-chat-host"))?.input).toBe(chatHost);
    expect(calls.find(({ args }) => args.includes("install-core"))?.input).toBe("core archive");
    expect(calls.find(({ args }) => args.includes("core-service"))?.input).toContain('"--display-name" "Dev"');
  });

  it("requires a matching macOS archive even when the Linux architecture matches", async () => {
    const { store } = await install();
    await store.saveSpace(space);
    const { upload } = await mockSshHost("arm64", { system: "Darwin arm64 22" });
    await expect(invoke(ch.hostEnable, { hostId: host.id })).rejects.toThrow(/Missing macOS Uplink artifacts.*--darwin/u);
    expect(upload).not.toHaveBeenCalled();
    expect(mock.fetch).not.toHaveBeenCalled();
  });

  it.each([
    ["arm64", "arm64", "shasum"], ["x64", "x86_64", "openssl"],
  ] as const)("enrolls Darwin %s (%s) with launchd and verifies both digests via %s", async (arch, machine, tool) => {
    const { store } = await install();
    await store.saveSpace(space);
    const { calls, upload } = await mockSshHost(arch, { system: `Darwin ${machine} 2200`, persistence: "launchd" });
    const dir = join(mock.root, "out", "uplink");
    const { file, archive, archiveSha256, executable } = await addDarwinArchive(dir, arch);
    mock.fetch.mockResolvedValueOnce(Response.json({ space_id: space.spaceId, join_token: "ticket" }));
    await invoke(ch.hostEnable, { hostId: host.id });
    const stage = calls.find(({ args }) => args.includes("stage"))!.args;
    expect(upload).toHaveBeenCalledWith(host, join(dir, file), stage[4], expect.any(Object));
    expect(JSON.parse(calls.find(({ args }) => args.includes("init"))!.input).ssh_loopback_port).toBe(2200);
    expect((await store.getBinding(host.id))?.capabilities).toMatchObject({ persistence: "launchd", warnings: [] });

    const run = await remoteShell("/usr/bin/uname", "/bin/df", "/usr/bin/awk", "/bin/mkdir", "/usr/bin/mktemp",
      "/usr/bin/tar", "/bin/chmod", "/bin/mv", "/bin/rm", "/usr/bin/" + tool);
    expect(run(calls[0].args).split("\n")[0]).toMatch(/^Darwin (arm64|x86_64) 2200$/u);
    const uploaded = join(mock.root, stage[4]);
    for (const index of [5, 6]) {
      const invalid = [...stage];
      invalid[index] = "0".repeat(64);
      await writeFile(uploaded, archive);
      expect(() => run(invalid)).toThrow();
    }
    await writeFile(uploaded, archive);
    expect(run(stage).trim()).toBe(archiveSha256);
    expect(await readFile(join(mock.root, ".moshi/uplink/staged/elo-uplink"), "utf8")).toBe(executable);
  });

  it("keeps the binding and relay registration when Darwin decommission fails remotely", async () => {
    const { store } = await install();
    await store.saveSpace(space);
    const saved = await store.saveBinding(binding);
    const { inspection, calls } = await mockSshHost("arm64", { system: "Darwin arm64 22", decommissionExit: 1 });
    Object.assign(inspection, { host_id: rosterId, noise_pub_key: key, space_id: space.spaceId, relay_url: space.relayUrl,
      running: true, persistence: "launchd" });
    mock.dialog.mockResolvedValueOnce({ response: 1 });
    await expect(invoke(ch.hostDecommission, { hostId: host.id })).rejects.toThrow(/decommission-host failed/);
    expect(calls.at(-1)?.args).toContain("decommission");
    expect(mock.fetch).not.toHaveBeenCalled();
    expect(await store.getBinding(host.id)).toEqual(saved);
  });

  async function darwinUninstall(persistence: string) {
    const { store } = await install();
    await store.saveSpace(space);
    await store.saveBinding(binding);
    const { calls, inspection } = await mockSshHost("arm64", { system: "Darwin arm64 22" });
    Object.assign(inspection, { host_id: rosterId, noise_pub_key: key, space_id: space.spaceId, relay_url: space.relayUrl,
      running: true, persistence });
    mock.dialog.mockResolvedValueOnce({ response: 1 });
    mock.fetch.mockResolvedValueOnce(new Response(null, { status: 204 }));
    await invoke(ch.hostDecommission, { hostId: host.id });
    const uninstall = calls.find(({ args }) => args.includes("decommission"))!.args;
    const label = "com.misterraindrop.elo.uplink";
    const plist = join(mock.root, "Library/LaunchAgents", label + ".plist");
    const config = join(mock.root, ".config/elo-uplink");
    const staged = join(mock.root, ".moshi/uplink/staged/elo-uplink");
    await mkdir(dirname(staged), { recursive: true });
    await mkdir(config, { recursive: true });
    if (persistence === "launchd") {
      await mkdir(dirname(plist), { recursive: true });
      await writeFile(plist, "fixture");
    }
    const run = await remoteShell("/usr/bin/uname", "/usr/bin/id", "/bin/cat", "/bin/rm");
    return { run: () => run(uninstall), staged, config, plist, label, action: join(mock.root, "action") };
  }

  it.each(["launchd", "ephemeral-nohup"])("requires down to succeed before resetting a Darwin %s host", async (persistence) => {
    const { run, staged, config, plist, action } = await darwinUninstall(persistence);
    const program = '#!/bin/sh\necho "$1" >> "$HOME/action"\n';
    await writeFile(staged, program + 'if [ "$1" = down ]; then echo "cannot stop" >&2; exit 1; fi\n', { mode: 0o700 });
    expect(run).toThrow(/cannot stop/);
    expect(await readFile(action, "utf8")).toBe("down\n");
    if (persistence === "launchd") expect(await readFile(plist, "utf8")).toBe("fixture");
    await expect(readFile(join(config, "stop"))).rejects.toMatchObject({ code: "ENOENT" });

    await writeFile(staged, program);
    run();
    expect(await readFile(action, "utf8")).toBe("down\ndown\nreset-identity\n");
    await expect(readFile(staged)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it.each(["launchd", "ephemeral-nohup"])("keeps identity when a legacy Darwin %s service remains live", async (persistence) => {
    const { run, staged, config, plist, label, action } = await darwinUninstall(persistence);
    await writeFile(staged, `#!/bin/sh
if [ "$1" = down ]; then echo "error: unrecognized subcommand 'down'" >&2; exit 2; fi
echo "$1" > "$HOME/action"`, { mode: 0o700 });
    if (persistence === "launchd") {
      const launchctl = join(mock.root, "launchctl");
      await writeFile(launchctl, '#!/bin/sh\necho "$*" >> "$HOME/jobs"\n[ "$1" = print ]\n', { mode: 0o700 });
      expect(run).toThrow(/Cannot unload/);
      const job = `gui/${process.getuid?.()}/${label}`;
      expect(await readFile(join(mock.root, "jobs"), "utf8")).toBe(`bootout ${job}\nprint ${job}\n`);
      expect(await readFile(plist, "utf8")).toBe("fixture");
      await writeFile(launchctl, "#!/bin/sh\nexit 1\n"); // Already unloaded.
    } else {
      const pid = join(config, "serve.pid");
      await writeFile(pid, String(process.pid));
      await writeFile(join(mock.root, "sleep"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
      expect(run).toThrow(/still running/);
      expect(await readFile(join(config, "stop"), "utf8")).toBe("boot");
      await rm(pid);
    }
    await expect(readFile(action)).rejects.toMatchObject({ code: "ENOENT" });
    run();
    expect(await readFile(action, "utf8")).toBe("reset-identity\n");
    await expect(readFile(plist)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(readFile(staged)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("refreshes persistence and its warning at the verified binding revision on upgrade", async () => {
    const { store } = await install();
    await store.saveSpace(space);
    const saved = await store.saveBinding({ ...binding, capabilities: {
      checkedAt: "before", controlOnline: true, sshLogin: true, remoteExec: true, interactiveTerminal: true,
      daemonSocketForward: true, previewForward: false, autopilotReverseForward: true, persistence: "ephemeral-nohup",
      warnings: ["Preview unavailable", "Service persistence: ephemeral-nohup"],
    } });
    const { inspection } = await mockSshHost("arm64", { system: "Darwin arm64 22", persistence: "launchd" });
    await addDarwinArchive(join(mock.root, "out", "uplink"), "arm64");
    Object.assign(inspection, { host_id: rosterId, noise_pub_key: key, space_id: space.spaceId, relay_url: space.relayUrl,
      running: true, persistence: "ephemeral-nohup", version: "1.0.0" });
    const save = vi.spyOn(store, "saveBinding");
    await invoke(ch.hostUpgrade, { hostId: host.id });
    const expected = { ...saved, capabilities: { ...saved.capabilities, persistence: "launchd", warnings: ["Preview unavailable"] } };
    expect(save).toHaveBeenCalledExactlyOnceWith(expected, saved.bindingRevision);
    expect(await store.getBinding(host.id)).toEqual(expected);
  });

  it("rejects an invalid archive before sending any file or requesting a token", async () => {
    const { store } = await install();
    await store.saveSpace(space);
    const { upload } = await mockSshHost("arm64", { broken: true });
    await expect(invoke(ch.hostEnable, { hostId: host.id })).rejects.toThrow(/archive checksum/);
    expect(upload).not.toHaveBeenCalled();
    expect(mock.fetch).not.toHaveBeenCalled();
    expect(mock.spawn).not.toHaveBeenCalled();
    expect(await store.listBindings()).toEqual([]);
  });

  it.each([
    ["x64", "x86_64 2200"], ["arm64", "aarch64 2200"], ["x64", "Linux x86_64 2200"],
  ] as const)("verifies a %s host (%s) through an isolated daemon before committing", async (arch, system) => {
    const subsystem = await install();
    await subsystem.store.saveSpace(space);
    if (arch === "x64") rosterId = "0123456789abcdef0123456789abcdef";
    const { calls, upload, file, binarySha256, archiveSha256 } = await mockSshHost(arch, { system });
    mock.fetch.mockResolvedValueOnce(Response.json({ space_id: space.spaceId, join_token: "ticket-only-on-stdin" }));
    await invoke(ch.hostEnable, { hostId: host.id });
    expect(upload).toHaveBeenCalledWith(host, join(mock.root, "out", "uplink", file), expect.any(String), expect.any(Object));
    expect(calls[0].args.join(" ")).toContain("inspect");
    expect(calls.find(({ args }) => args.includes("stage"))?.args).toEqual(expect.arrayContaining([binarySha256, archiveSha256]));
    expect(calls.map(({ args }) => args).flat().join(" ")).not.toMatch(/ticket-only-on-stdin|client-secret/u);
    expect(JSON.parse(calls.find(({ args }) => args.includes("init"))!.input)).toMatchObject({
      join_token: "ticket-only-on-stdin", initial_client_pub: expect.any(String), relay_url: space.relayUrl,
      space_id: space.spaceId, ssh_loopback_port: 2200,
    });
    expect(calls.filter(({ input }) => input)).toHaveLength(1);
    expect(calls.find(({ args }) => args.includes("authorize"))).toBeDefined();
    expect(calls.find(({ args }) => args.includes("service"))?.args.at(-1)).toBe("install");
    const daemons = mock.spawn.mock.calls.filter(([exe]) => exe === binary);
    expect(daemons).toHaveLength(2);
    const provisional = daemons[1][1].at(-1);
    expect(provisional).not.toBe(daemons[0][1].at(-1));
    const master = mock.spawn.mock.calls.find(([exe]) => exe === "/test/ssh");
    expect(master?.[1]).toContain("StrictHostKeyChecking=yes");
    expect(master?.[1].join(" ")).toContain(provisional);
    expect(master?.[1].join(" ")).toContain(rosterId);
    expect(mock.execFile).toHaveBeenCalledTimes(5);
    expect(disposeAskpass).toHaveBeenCalledOnce();
    await expect(readFile(join(dirname(provisional), "host-uplinks.json"))).rejects.toMatchObject({ code: "ENOENT" });
    const saved = (await subsystem.store.getBinding(host.id))!;
    expect(saved.capabilities).toMatchObject({ sshLogin: true, remoteExec: true, interactiveTerminal: true, previewForward: true });
    expect(saved.uplinkHostId).toMatch(/^host_[a-zA-Z0-9]{16,48}$/u);
    expect(JSON.stringify(await subsystem.store.read())).not.toMatch(/ticket-only-on-stdin|client-secret/u);
    await subsystem.store.saveBinding({ ...saved, routePolicy: "uplink-only" });
    const lease = await subsystem.resolveTerminalRoute(host);
    expect(lease?.sshPrefixArgs[1]).toContain(`--host '${rosterId}'`);
    const dir = mock.spawn.mock.calls.filter(([exe, args]) => exe === binary && args.at(-1) !== provisional).at(-1)![1][4];
    const wire = JSON.parse(await readFile(join(dir, "host-uplinks.json"), "utf8"));
    expect(wire.bindings[0].uplinkHostId).toBe(rosterId);
    await subsystem.onHostRemoved(host);
    expect(JSON.parse(await readFile(join(dir, "host-uplinks.json"), "utf8")).bindings).toEqual([]);
    subsystem.dispose();
    expect(children.every((child) => child.kill.mock.calls.length === 1)).toBe(true);
  });
});

const relayCapabilities = ["artifacts_v1", "by_token_v1", "reattest_v1"];
const remoteKey = "ssh-ed25519 " + Buffer.concat([
  Buffer.from("0000000b7373682d6564323535313900000020", "hex"), Buffer.alloc(32, 13),
]).toString("base64");

async function setupUp(capabilities = relayCapabilities, appleKeychain?: AppleICloudKeychain) {
  const subsystem = await install({ appleKeychain });
  await subsystem.store.saveSpace(space);
  const { calls, inspection } = await mockSshHost("x64");
  const root = dirname(dirname(binary));
  const artifacts = await Promise.all(["x64", "arm64"].map(async (arch) => {
    const file = "elo-uplink-linux-" + arch + ".tar.gz";
    await writeFile(join(root, file), arch);
    return { arch, file, platform: "linux", archiveSha256: digest(arch), binarySha256: digest("binary") };
  }));
  await writeFile(join(root, "uplink-manifest.json"), JSON.stringify({ version: "1.2.3", protocolVersion: 2, artifacts }));
  const hosts = new HostStore(join(directory, "hosts.json"));
  const known = join(directory, "known_hosts");
  const cache = new Set([digest("arm64")]);
  let token = 0;
  const byToken = vi.fn(async (): Promise<unknown> => ({ found: false }));
  mock.fetch.mockImplementation(async (url: string, init: RequestInit) => {
    const path = new URL(url).pathname;
    expect(init.redirect).toBe("error");
    if (path === "/healthz") return Response.json({ ok: true, uplink_v: 2, capabilities });
    expect(init.headers).toMatchObject({ Authorization: "Bearer client-secret" });
    if (path.startsWith("/api/v2/artifacts/")) {
      const hash = path.split("/").at(-1)!;
      if (init.method === "HEAD") return new Response(null, { status: cache.has(hash) ? 200 : 404 });
      expect(init.method).toBe("PUT");
      expect(init.headers).toMatchObject({ "Content-Type": "application/octet-stream" });
      expect(digest(Buffer.from(init.body as Uint8Array))).toBe(hash);
      cache.add(hash);
      return new Response(null, { status: 201 });
    }
    if (path === "/api/v2/join-tokens") {
      return Response.json({ space_id: "team", join_token: digest(String(++token)),
        expires_at: Date.now() - 15 * 60_000 });
    }
    if (path.startsWith("/api/v2/hosts/by-token/")) return Response.json(await byToken());
    if (path === "/api/v2/hosts/" + rosterId && init.method === "DELETE") return new Response(null, { status: 204 });
    throw new Error("Unexpected relay request " + path);
  });
  async function create(autoSshKey = true) {
    const result = await invoke(ch.upCreateCommand, { autoSshKey, sshPort: 2222 }) as UplinkCreateUpCommandResult;
    const { ticket } = result;
    expect(result.relayCapabilities).toEqual(capabilities);
    expect(ticket.stage).toBe("waiting-remote");
    expect(ticket.command).toContain(digest("arm64"));
    expect(ticket.command).toContain(digest("x64"));
    const encoded = ticket.command.match(/'([A-Za-z0-9_-]{128,})'/u)![1];
    const wire: UpTicket = JSON.parse(Buffer.from(encoded, "base64url").toString());
    expect(wire).toMatchObject({ v: 1, relay_url: space.relayUrl, space_id: space.spaceId, auto_ssh_key: autoSshKey });
    expect(ticket.tokenHash).toBe(digest(wire.join_token));
    expect(!!wire.initial_ssh_pub).toBe(autoSshKey);
    expect(JSON.stringify(mock.fetch.mock.calls)).not.toContain(wire.attest_secret);
    const meta = {
      ssh_user: "alice", hostname: "dev-linux", ssh_loopback_port: 2222, ssh_host_keys: [remoteKey],
      auto_ssh_key_applied: autoSshKey, attest_token_hash: ticket.tokenHash,
      attest_mac: computeUpAttestationMac(wire.attest_secret, {
        spaceId: "team", tokenHash: ticket.tokenHash, noisePubKey: key,
        initialClientPub: wire.initial_client_pub, initialSshPub: wire.initial_ssh_pub,
        sshUser: "alice", sshLoopbackPort: 2222, sshHostKeys: [remoteKey],
      }),
    };
    const found = { found: true, host: { host_id: rosterId, noise_pub_key: key }, meta };
    const request = { ticketId: ticket.ticketId };
    const poll = () => invoke(ch.upPollTicket, request) as Promise<UplinkUpTicketSummary>;
    return { ticket, wire, found, request, poll };
  }
  return { subsystem, hosts, known, byToken, create, calls, inspection };
}

describe.skipIf(process.platform !== "darwin")("zero-touch up", () => {
  it("uploads a Darwin-only manifest and issues a command for that target alone", async () => {
    await setupUp();
    const dir = dirname(dirname(binary));
    const path = join(dir, "uplink-manifest.json");
    await writeFile(path, JSON.stringify({ version: "1.2.3", protocolVersion: 2, artifacts: [] }));
    await expect(invoke(ch.upCreateCommand)).rejects.toThrow(/Missing Uplink archives/);
    expect(mock.fetch.mock.calls.every(([url]) => url.endsWith("/healthz"))).toBe(true);
    const { archive, archiveSha256 } = await addDarwinArchive(dir, "arm64");
    const { ticket } = await invoke(ch.upCreateCommand, { autoSshKey: false }) as UplinkCreateUpCommandResult;
    expect(ticket.command).toContain(`Darwin:arm64) h=${archiveSha256};;`);
    expect(ticket.command).not.toContain("*:arm64)");
    expect(ticket.command).not.toContain("*:x86_64)");
    expect(ticket.command).toContain("up --stdin");
    expect(mock.fetch).toHaveBeenCalledWith(space.relayUrl + "/api/v2/artifacts/" + archiveSha256,
      expect.objectContaining({ method: "PUT", body: Uint8Array.from(archive) }));
  });

  it("rejects a damaged optional macOS archive before uploading it or issuing a token", async () => {
    await setupUp();
    const dir = dirname(dirname(binary));
    const { file, archiveSha256 } = await addDarwinArchive(dir, "arm64");
    await writeFile(join(dir, file), "damaged");
    await expect(invoke(ch.upCreateCommand)).rejects.toThrow(/archive checksum/);
    expect(mock.fetch.mock.calls.some(([url]) => url.endsWith(archiveSha256) || url.endsWith("/join-tokens"))).toBe(false);
  });

  it.each([["arm64", "arm64"], ["x64", "x86_64"]] as const)(
    "uploads the optional darwin-%s archive once and selects it for Darwin:%s", async (arch, machine) => {
      const { create } = await setupUp();
      const { archive, archiveSha256 } = await addDarwinArchive(dirname(dirname(binary)), arch);
      const url = space.relayUrl + "/api/v2/artifacts/" + archiveSha256;
      const { ticket } = await create(false);
      expect(ticket.command).toContain(`Darwin:${machine}) h=${archiveSha256};;`);
      expect(ticket.command).toContain('Darwin:*) echo "Unsupported or unbundled macOS target:');
      expect(mock.fetch).toHaveBeenCalledWith(url, expect.objectContaining({ method: "PUT", body: Uint8Array.from(archive) }));
      await create(false);
      expect(mock.fetch.mock.calls.filter(([target]) => target === url).map(([, init]) => init.method))
        .toEqual(["HEAD", "PUT", "HEAD"]);
    },
  );

  it("requires a matching TLS leaf pin before sending any HTTP request to a self-signed relay", async () => {
    const { cert, key: privateKey, pin } = testCertificate();
    const tls = await vi.importActual<typeof import("node:tls")>("node:tls");
    const peers: TLSSocket[] = [];
    const received: string[] = [];
    // Pair real TLS 1.3 sockets in memory, without listening on a TCP port.
    mock.tls.mockImplementation((options) => {
      const [local, remote] = duplexPair();
      const peer = new TLSSocket(remote, {
        isServer: true, secureContext: tls.createSecureContext({ cert, key: privateKey, minVersion: "TLSv1.3" }),
      });
      const index = peers.push(peer) - 1;
      received[index] = "";
      peer.on("error", () => {});
      peer.on("data", (bytes) => {
        received[index] += bytes.toString();
        if (!received[index].includes("\r\n\r\n")) return;
        const body = JSON.stringify({ ok: true, uplink_v: 2, capabilities: relayCapabilities });
        peer.end(`HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Length: ${body.length}\r\n\r\n${body}`);
      });
      return tls.connect({ ...options, socket: local });
    });
    try {
      await install();
      const input = { relayUrl: "https://127.0.0.1", spaceId: space.spaceId };
      await expect(invoke(ch.testSpace, { ...input, fingerprint: "0".repeat(64) })).resolves.toMatchObject({
        ok: false, error: "Relay TLS fingerprint mismatch",
      });
      await expect(invoke(ch.testSpace, { ...input, fingerprint: pin })).resolves.toMatchObject({
        ok: true, uplinkV: 2, capabilities: relayCapabilities,
      });
      expect(received[0]).toBe("");
      expect(received[1]).toContain("GET /healthz HTTP/1.1");
      expect(mock.fetch).not.toHaveBeenCalled();
    } finally {
      for (const peer of peers) peer.destroy();
    }
  });

  it("requires all Relay capabilities and verified archives before issuing a token", async () => {
    const { store } = await install();
    await store.saveSpace(space);
    mock.fetch.mockResolvedValueOnce(Response.json({ ok: true }));
    await expect(invoke(ch.upCreateCommand)).rejects.toThrow(/upgrade moshi-relay/);
    const health = { ok: true, uplink_v: 2, capabilities: relayCapabilities };
    mock.fetch.mockImplementation(async () => Response.json(health));
    expect(await invoke(ch.testSpace)).toMatchObject({ ok: true, uplinkV: 2, capabilities: relayCapabilities });
    credentials.set("keychain://elo-uplink/" + encodeURIComponent(profile + ":team:mac"),
      JSON.stringify({ relay_url: relay.relayUrl, client_private: key, client_token: "client-secret" }));
    await expect(invoke(ch.upCreateCommand)).rejects.toThrow(/build-uplink.mjs/);
    await mockSshHost("x64", { broken: true });
    await expect(invoke(ch.upCreateCommand)).rejects.toThrow(/checksum/);
    expect(mock.fetch.mock.calls.every(([url]) => url.endsWith("/healthz"))).toBe(true);
  });

  it("checks the signed target before any SSH or local writes, retains failures for cancellation and rejects cross-Space polls", async () => {
    const { subsystem, byToken, create, hosts, known } = await setupUp();
    const { ticket, request, poll, found } = await create(false);
    expect(await invoke(ch.upListTickets)).toEqual([ticket]);
    await subsystem.store.saveSpace({ ...space, clientId: "other" });
    await expect(poll()).rejects.toThrow(/changed/);
    expect(byToken).not.toHaveBeenCalled();
    await subsystem.store.saveSpace(space);
    found.meta.ssh_user = "mallory";
    byToken.mockResolvedValue(found);
    expect(await poll()).toMatchObject({ stage: "failed", lastError: expect.stringMatching(/attestation/) });
    expect(await hosts.list()).toEqual([]);
    expect(await subsystem.store.listBindings()).toEqual([]);
    await expect(readFile(known)).rejects.toMatchObject({ code: "ENOENT" });
    expect(mock.spawn).not.toHaveBeenCalled();
    await invoke(ch.upCancelTicket, request);
    expect(await invoke(ch.upListTickets)).toEqual([]);
  });

  it("recovers after sleep and restart, reuses one identity, and decommissions solely via Relay DELETE", async () => {
    rosterId = "0123456789abcdef0123456789abcdef";
    const { subsystem, byToken, create, hosts, known, calls } = await setupUp();
    const first = await create();
    expect(await first.poll()).toMatchObject({ stage: "waiting-remote" });
    expect(mock.fetch.mock.calls.at(-1)?.[0]).toBe(space.relayUrl + "/api/v2/hosts/by-token/" + first.ticket.tokenHash);
    expect(Date.parse(first.ticket.registrationExpiresAt)).toBeLessThan(Date.now() - 14 * 60_000);
    subsystem.dispose();
    rosterPadding = 75_000; // old 64KiB RPC reader rejected this legitimate roster
    byToken.mockResolvedValue(first.found);
    const reopened = await install();
    await vi.waitFor(async () => expect(await invoke(ch.upListTickets)).toEqual([]), { timeout: 5000 });
    const result = await first.poll();
    expect(result).toMatchObject({ stage: "ready", command: "", capabilities: { controlOnline: true, sshLogin: true } });
    const [saved] = await hosts.list();
    const address = "host_v2hex" + rosterId + ".uplink.elo.invalid";
    expect(saved).toMatchObject({
      id: result.localHostId, displayName: "dev-linux", username: "alice", address, sshPort: 2222,
      authKind: "private-key", privateKeyPath: join(directory, "uplink-ssh/id_ed25519"), preferredTransport: "ssh",
    });
    expect(await readFile(known, "utf8")).toContain("[" + address + "]:2222 " + remoteKey);
    expect(await reopened.store.getBinding(saved.id)).toMatchObject({
      routePolicy: "uplink-only", noisePubKey: key, sshLoopbackPort: 2222, capabilities: result.capabilities,
    });
    expect(await reopened.store.getOperation(result.ticketId)).toMatchObject({ stage: "committed" });
    expect((await reopened.resolveTerminalRoute(saved))?.sshPrefixArgs[1]).toContain(rosterId);
    expect(mock.spawn.mock.calls.find(([exe]) => exe === "/test/ssh")?.[1]).toContain(saved.privateKeyPath);
    expect(mock.fetch.mock.calls.filter(([, init]) => init.method === "PUT")).toHaveLength(1);
    const next = await create();
    expect(next.wire.initial_ssh_pub).toBe(first.wire.initial_ssh_pub);
    byToken.mockResolvedValue(next.found);
    expect(await next.poll()).toMatchObject({ stage: "ready", localHostId: saved.id });
    expect(await hosts.list()).toHaveLength(1);
    expect(mock.fetch.mock.calls.filter(([, init]) => init.method === "PUT")).toHaveLength(1);
    expect(JSON.stringify(mock.fetch.mock.calls)).not.toContain(first.wire.attest_secret);
    expect(await readFile(join(directory, "pending-up-tickets.json"), "utf8")).not.toContain(first.wire.attest_secret);
    mock.dialog.mockResolvedValue({ response: 1 });
    mock.spawn.mockClear();
    await invoke(ch.hostDecommission, { hostId: saved.id });
    expect(mock.fetch).toHaveBeenLastCalledWith(space.relayUrl + "/api/v2/hosts/" + rosterId,
      expect.objectContaining({ method: "DELETE" }));
    expect(calls).toEqual([]);
    expect(mock.spawn).not.toHaveBeenCalled();
    expect(await hosts.list()).toEqual([]);
    expect(await reopened.store.listPendingOps()).toEqual([]);
    expect(await reopened.store.listBindings()).toEqual([]);
    expect(await readFile(known, "utf8")).toBe("");
    await expect(reopened.resolveRoute(saved)).rejects.toThrow(/uplink-only/);
  });

  it.each(["launchd", "systemd-linger", "ephemeral-nohup", "invalid"])(
    "checks service status over the verified master for up (%s)", async (mode) => {
      const { subsystem, byToken, create, inspection, calls } = await setupUp();
      inspection.persistence = mode;
      const { found, poll } = await create(false);
      byToken.mockResolvedValue(found);
      const result = await poll();
      const expected = mode === "invalid" ? "unknown" : mode;
      expect(result.capabilities).toMatchObject({
        persistence: expected,
        warnings: ["launchd", "systemd-linger"].includes(mode) ? [] : [`Service persistence: ${expected}`],
      });
      expect((await subsystem.store.getBinding(result.localHostId!))?.capabilities).toEqual(result.capabilities);
      const master = mock.spawn.mock.calls.find(([exe]) => exe === "/test/ssh")![1];
      const status = mock.execFile.mock.calls.find(([, args]) => args.at(-1).includes("service status"))![1];
      expect(status[status.indexOf("-S") + 1]).toBe(master[master.indexOf("-S") + 1]);
      expect(status).toContain("ProxyCommand=false");
      expect(calls).toEqual([]);
    },
  );

  it("checks every SSH capability and reports partial for a restricted ssh-agent login", async () => {
    const { subsystem, byToken, create, hosts } = await setupUp();
    const { found, poll } = await create(false);
    byToken.mockResolvedValue(found);
    mock.execFile.mockImplementationOnce((_exe, _args, _options, cb) => {
      queueMicrotask(() => cb(new Error("ForceCommand"), ""));
      return { stdin: new PassThrough() };
    });
    const result = await poll();
    expect(result).toMatchObject({ stage: "partial", capabilities: {
      sshLogin: true, remoteExec: false, interactiveTerminal: true, daemonSocketForward: true,
    } });
    expect((await hosts.list())[0]).toMatchObject({ authKind: "ssh-agent" });
    expect((await hosts.list())[0]).not.toHaveProperty("privateKeyPath");
    expect(await subsystem.store.getBinding(result.localHostId!)).toMatchObject({ capabilities: result.capabilities });
    expect(mock.execFile).toHaveBeenCalledTimes(5);
  });

  it("does not resurrect a ticket when a delayed discovery returns after cancellation", async () => {
    const { create, byToken, hosts } = await setupUp();
    const { request, found, poll } = await create(false);
    let finish!: (value: unknown) => void;
    byToken.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    const pending = poll();
    await vi.waitFor(() => expect(byToken).toHaveBeenCalledOnce());
    await invoke(ch.upCancelTicket, request);
    finish(found);
    await expect(pending).rejects.toThrow();
    expect(await invoke(ch.upListTickets)).toEqual([]);
    expect(await hosts.list()).toEqual([]);
  });

  it("reconciles a lost DELETE reply from the live roster without reissuing it or trying SSH", async () => {
    const { subsystem, hosts, create, byToken } = await setupUp();
    const { found, poll } = await create(false);
    byToken.mockResolvedValue(found);
    const result = await poll();
    mock.spawn.mockClear();
    mock.dialog.mockResolvedValueOnce({ response: 1 });
    mock.fetch.mockRejectedValueOnce(new Error("reset after sending DELETE"));
    await expect(invoke(ch.hostDecommission, { hostId: result.localHostId })).rejects.toThrow(/decommission-host failed/);
    expect(await subsystem.store.listPendingOps()).toMatchObject([{ status: "in-progress", opType: "decommission-host" }]);
    mock.fetch.mockClear().mockResolvedValueOnce(Response.json({ hosts: [] }));
    await subsystem.orchestrator.processPendingOps();
    expect(mock.fetch).toHaveBeenCalledExactlyOnceWith(relay.relayUrl + "/api/v2/hosts", expect.objectContaining({ method: "GET" }));
    expect(mock.spawn).not.toHaveBeenCalled();
    expect(await hosts.list()).toEqual([]);
    expect(await subsystem.store.listPendingOps()).toEqual([]);
  });

  it("replays client revocation at wake only in the right Space", async () => {
    const { subsystem } = await setupUp();
    await subsystem.store.enqueuePendingOp({
      opId: "pending", ...relay, opType: "revoke-client", targetId: "other", status: "pending",
      retryCount: 0, createdAt: "", updatedAt: "",
    });
    await subsystem.store.saveSpace({ ...space, spaceId: "another" });
    await subsystem.orchestrator.processPendingOps();
    expect(mock.fetch).not.toHaveBeenCalled();
    mock.fetch.mockResolvedValueOnce(new Response(null, { status: 204 }));
    await subsystem.store.saveSpace(space);
    await subsystem.onSystemResume();
    await vi.waitFor(async () => expect(await subsystem.store.listPendingOps()).toEqual([]));
    expect(mock.fetch).toHaveBeenCalledExactlyOnceWith(relay.relayUrl + "/api/v2/clients/other",
      expect.objectContaining({ method: "DELETE" }));
  });

  it("uses the binding checkpoint when the helper restarts after a verified match", async () => {
    const { subsystem, hosts, create, byToken } = await setupUp();
    const { found, poll, ticket, wire } = await create(false);
    byToken.mockResolvedValueOnce(found);
    badReply = true;
    await expect(poll()).rejects.toThrow(/Stale/);
    expect(await invoke(ch.upListTickets)).toMatchObject([{ stage: "verified", command: "" }]);
    expect(await readFile(join(directory, "pending-up-tickets.json"), "utf8")).not.toContain(wire.attest_secret);
    expect(await hosts.list()).toHaveLength(1);
    subsystem.dispose();
    badReply = false;
    const next = await install();
    await vi.waitFor(async () => {
      expect((await next.store.getOperation(ticket.ticketId))?.stage).toBe("committed");
      expect(await invoke(ch.upListTickets)).toEqual([]);
    });
    expect(byToken).toHaveBeenCalledOnce();
    expect(await hosts.list()).toHaveLength(1);
    expect((await hosts.list())[0].autoConnect).toBe(true);
  });
});

describe.skipIf(process.platform !== "darwin")("Phase 1.5B Main wiring", () => {
  async function setupRoster(appleKeychain?: AppleICloudKeychain) {
    const setup = await setupUp([...relayCapabilities, "roster_v1", "oob_pair_v1"], appleKeychain);
    const fallback = mock.fetch.getMockImplementation()!;
    const signed: UplinkSignedDeviceRoster[] = [];
    let owner: Record<string, unknown> = { anchored: false };
    const token = digest("single-use");
    let pair: Record<string, unknown> = { found: false };
    mock.fetch.mockImplementation(async (url: string, init: RequestInit) => {
      const path = new URL(url).pathname;
      if (path === "/api/v2/clients/enroll") {
        expect(init.headers).toMatchObject({ Authorization: "Bearer new-mac-only" });
        return Response.json({ space_id: "team", client_id: "other", client_token: "other-secret" });
      }
      if (!path.startsWith("/api/v2/space/") && ![
        "/api/v2/client-enroll-tokens", "/api/v2/pairing/" + digest(token), "/api/v2/clients/enroll-with-token",
        "/api/v2/clients/other", "/api/v2/hosts",
      ].includes(path)) return fallback(url, init);
      const body = init.body && JSON.parse(String(init.body));
      if (path.endsWith("/enroll-with-token")) {
        expect(init.headers).toMatchObject({ Authorization: "Bearer " + token });
        pair = { ...body, client_id: "other", client_pub: body.noise_pub_key, found: true };
        return Response.json({ ...owner, space_id: "team", client_id: "other", client_token: "other-secret" });
      }
      expect(init.headers).toMatchObject({ Authorization: "Bearer " + (directory.endsWith("secondary") ? "other-secret" : "client-secret") });
      if (path.endsWith("/recover-owner")) {
        const previous_owner_client_id = owner.owner_client_id;
        owner = { ...owner, owner_client_id: "other" };
        return Response.json({ ...owner, previous_owner_client_id });
      }
      if (path.endsWith("/owner-anchor")) {
        owner = { ...body, anchored: true, owner_client_id: space.clientId };
        return Response.json(owner);
      }
      if (path.endsWith("/owner")) return Response.json({ ...owner, roster_version: signed.length });
      if (path.endsWith("/roster")) {
        if (init.method === "GET") return Response.json({ found: true, signed_roster: signed.at(-1) });
        expect(init.method).toBe("PUT");
        expect(body.roster.version).toBe(signed.length + 1);
        signed.push(body);
        return Response.json({ ok: true, version: signed.length });
      }
      if (path.endsWith("/client-enroll-tokens")) {
        expect(body).toEqual({
          ttl_seconds: 600, device_type: "macos", device_name: "Laptop", allowed_targets: ["ssh", "core"], mobile_scope: "full-control",
        });
        return Response.json({ space_id: "team", enroll_token: token, expires_at: new Date(Date.now() + 600_000).toISOString() });
      }
      if (path.includes("/pairing/")) return Response.json(pair);
      if (path.endsWith("/hosts")) return Response.json({ hosts: [{ host_id: rosterId, online: true, noise_pub_key: key }] });
      if (path.endsWith("/clients/other") && init.method === "DELETE") return new Response(null, { status: 204 });
      throw new Error("Unexpected request " + path);
    });
    return { ...setup, signed };
  }

  it("backs up and restores the owner through Main on a fresh Mac with no renderer or relay exposure", async () => {
    const synced = new Map<string, { account: string; label: string; valueUtf8: string }>();
    const appleKeychain = new AppleICloudKeychain({ backend: {
      probe: () => ({ available: true }),
      saveItem: (account, label, valueUtf8) => { synced.set(account, { account, label, valueUtf8 }); },
      listItems: () => [...synced.values()],
      deleteItem: (account) => synced.delete(account),
    } });
    const { subsystem, signed } = await setupRoster(appleKeychain);
    const { recoveryKit } = await invoke(ch.rosterInitOwner) as UplinkInitOwnerResult;
    const saved = await invoke(ch.rosterSaveRecoveryKitToAppleKeychain);
    expect(saved).toMatchObject({
      ownerStatus: { recoveryKitAcknowledged: true },
      keychainStatus: { available: true, savedKits: [{ spaceId: "team", ownerPubDigest: recoveryKit.ownerPubDigest }] },
    });
    subsystem.dispose();
    credentials.clear();
    directory = join(mock.root, "secondary");
    await install({ appleKeychain });
    const status = await invoke(ch.rosterAppleKeychainStatus);
    const restored = await invoke(ch.rosterRecoverOwnerFromAppleKeychain, { spaceId: "team", spaceKey: "new-mac-only" });
    expect(restored).toMatchObject({
      removedPreviousOwnerClientId: "mac", ownerStatus: { isPrimaryOwner: true, ownerPub: recoveryKit.ownerPub },
    });
    expect(signed.at(-1)?.roster.devices.map((device) => device.client_id)).toEqual(["other"]);
    expect(JSON.stringify([saved, status, restored, mock.fetch.mock.calls])).not.toContain(recoveryKit.code);
    expect(await invoke(ch.rosterExportRecoveryKit)).toMatchObject({ code: recoveryKit.code });
    expect(await invoke(ch.rosterDeleteRecoveryKitFromAppleKeychain, { spaceId: "team" })).toBe(true);
    expect(await invoke(ch.rosterAppleKeychainStatus)).toEqual({ available: true, savedKits: [] });
  });

  it("re-exports the real owner kit and leaves it unacknowledged when dev Keychain access is unavailable", async () => {
    await setupRoster();
    const { recoveryKit } = await invoke(ch.rosterInitOwner) as UplinkInitOwnerResult;
    expect(await invoke(ch.rosterExportRecoveryKit)).toEqual({ ...recoveryKit, createdAt: expect.any(String) });
    expect(await invoke(ch.rosterAppleKeychainStatus)).toEqual({
      available: false, reason: "missing-entitlement", savedKits: [],
    });
    await expect(invoke(ch.rosterSaveRecoveryKitToAppleKeychain)).rejects.toThrow("Apple Keychain operation failed");
    expect(await invoke(ch.rosterGetStatus)).toMatchObject({ recoveryKitAcknowledged: false });
  });

  it("anchors conventional SSH enrollment and removes only its roster entry on global decommission", async () => {
    const { signed, inspection, calls, subsystem } = await setupRoster();
    const { recoveryKit } = await invoke(ch.rosterInitOwner) as UplinkInitOwnerResult;
    expect(signed[0].roster.hosts).toEqual([]);
    rosterId = "0123456789abcdef0123456789abcdef";
    Object.assign(inspection, { host_id: rosterId, noise_pub_key: key, space_id: "team", relay_url: space.relayUrl,
      running: true, ssh_loopback_port: 22 });
    await invoke(ch.hostEnable, { hostId: host.id });
    const anchor = calls.find((c) => c.args.includes("anchor-owner"))!;
    expect(anchor.args.slice(-2)).toEqual(["anchor-owner", "--stdin"]);
    expect(JSON.parse(anchor.input)).toEqual({ space_id: "team", owner_pub: recoveryKit.ownerPub, root_epoch: 1 });
    expect(signed[1].roster).toMatchObject({
      version: 2, hosts: [{ host_id: rosterId, ssh_user: host.username, noise_pub_key: key }],
    });
    mock.dialog.mockResolvedValueOnce({ response: 1 });
    await invoke(ch.hostDecommission, { hostId: host.id });
    expect(signed[2].roster).toMatchObject({ version: 3, hosts: [], devices: signed[1].roster.devices });
    expect(await subsystem.store.getBinding(host.id)).toBeUndefined();
    expect(await subsystem.store.listPendingOps()).toEqual([]);
  });

  it("retries a failed removal PUT after Relay deletion without repeating the DELETE", async () => {
    const { signed, byToken, create, subsystem, hosts } = await setupRoster();
    await invoke(ch.rosterInitOwner);
    const ticket = await create();
    byToken.mockResolvedValueOnce(ticket.found);
    const { localHostId } = await ticket.poll();
    const request = mock.fetch.getMockImplementation()!;
    mock.dialog.mockResolvedValueOnce({ response: 1 });
    mock.fetch.mockImplementationOnce(request).mockResolvedValueOnce(new Response(null, { status: 503 }));
    await expect(invoke(ch.hostDecommission, { hostId: localHostId })).rejects.toThrow(/decommission-host failed/);
    expect(await subsystem.store.listPendingOps()).toMatchObject([{ status: "in-progress" }]);
    expect(signed).toHaveLength(2);
    mock.fetch.mockResolvedValueOnce(Response.json({ hosts: [] }));
    await subsystem.orchestrator.processPendingOps();
    expect(mock.fetch.mock.calls.filter(([, init]) => init.method === "DELETE")).toHaveLength(1);
    expect(signed[2].roster).toMatchObject({ version: 3, hosts: [] });
    expect(await hosts.list()).toEqual([]);
    expect(await subsystem.store.listPendingOps()).toEqual([]);
  });

  it("migrates a real 1.5A checkpoint on stdin and publishes new managed discoveries before cold SSH", async () => {
    const { signed, create, calls, byToken, hosts, inspection, subsystem, known } = await setupRoster();
    const old = await create();
    expect(old.wire.owner_pub).toBeUndefined();
    byToken.mockResolvedValueOnce(old.found);
    expect((await old.poll()).stage).toBe("ready");
    Object.assign(inspection, { host_id: rosterId, noise_pub_key: key, space_id: "team", relay_url: space.relayUrl, running: true });
    const { recoveryKit, migratedHostIds } = await invoke(ch.rosterInitOwner) as UplinkInitOwnerResult;
    expect(migratedHostIds).toEqual([rosterId]);
    const anchor = calls.find((c) => c.args.includes("anchor-owner"))!;
    expect(anchor.args.slice(-2)).toEqual(["anchor-owner", "--stdin"]);
    expect(JSON.parse(anchor.input)).toEqual({ space_id: "team", owner_pub: recoveryKit.ownerPub, root_epoch: 1 });
    expect(signed[0].roster.hosts).toMatchObject([{ host_id: rosterId, ssh_host_keys: [remoteKey] }]);
    inspection.version = "1.1.0";
    await invoke(ch.hostUpgrade, { hostId: (await hosts.list())[0].id });
    expect(calls.at(-1)?.args.slice(-2)).toEqual(["service", "install"]);
    expect(await invoke(ch.rosterAckRecoveryKit)).toMatchObject({ recoveryKitAcknowledged: true });
    rosterId = "abc123abc123abc123abc123abc123ab";
    const next = await create();
    expect(next.wire).toMatchObject({ owner_pub: recoveryKit.ownerPub, root_epoch: 1 });
    next.found.meta.auto_ssh_key_applied = false; // owner-managed hosts use the roster block
    byToken.mockResolvedValueOnce(next.found);
    const result = await next.poll();
    expect(result.stage).toBe("ready");
    expect(signed[1].roster.hosts[1]).toMatchObject({ host_id: rosterId, noise_pub_key: key, ssh_host_keys: [remoteKey] });
    expect((await hosts.get(result.localHostId!))?.privateKeyPath).toBe(join(directory, "uplink-ssh/id_ed25519"));
    const previous = (await subsystem.store.getBinding(result.localHostId!))!;
    const oldLease = await subsystem.resolveTerminalRoute((await hosts.get(result.localHostId!))!);
    expect(oldLease?.sshPrefixArgs[1]).toContain("--host '" + rosterId + "'");
    await invoke(ch.hostAttachDirectAddress, { localHostId: result.localHostId, address: "lan.example", sshPort: 2200 });
    await expect(reserveTerminalConnection(oldLease!, new AbortController().signal)).rejects.toThrow("invalidated");
    expect(await hosts.get(result.localHostId!)).toMatchObject({ address: "lan.example", sshPort: 2200 });
    expect(await readFile(known, "utf8")).toContain("[lan.example]:2200 " + remoteKey);
    const attached = (await subsystem.store.getBinding(result.localHostId!))!;
    expect(attached).toMatchObject({ uplinkHostId: previous.uplinkHostId, noisePubKey: key, routePolicy: "auto", sshLoopbackPort: 2222 });
    expect(attached.bindingRevision).toBeGreaterThan(previous.bindingRevision);
    expect(invalidateHost).toHaveBeenCalledWith(result.localHostId, previous.bindingRevision);
    expect(JSON.stringify(mock.fetch.mock.calls) + JSON.stringify(calls)).not.toContain(recoveryKit.code);
  });

  it("routes OOB enrollment through independent Keychain credentials and checks applied host state over SSH", async () => {
    const { subsystem, byToken, create, signed, inspection, calls } = await setupRoster();
    await invoke(ch.rosterInitOwner);
    const ticket = await create();
    byToken.mockResolvedValueOnce(ticket.found);
    await ticket.poll();
    const session = await invoke(ch.pairCreateSession, { deviceType: "macos", deviceName: "Laptop" }) as UplinkOobPairingSession;
    subsystem.dispose();
    const ownerDir = directory;
    directory = join(mock.root, "secondary");
    const secondary = await install();
    const joined = await invoke(ch.pairAcceptUri, { pairingUri: session.pairingUri }) as UplinkAcceptOobPairingResult;
    expect(joined.syncedHostIds).toHaveLength(1);
    const item = credentials.get("keychain://elo-uplink/" + encodeURIComponent(profile + ":team:other"))!;
    expect(JSON.parse(item)).toMatchObject({ relay_url: space.relayUrl, client_token: "other-secret" });
    expect(JSON.parse(item).client_private).not.toBe(key);
    expect(await invoke(ch.rosterSync)).toMatchObject({ isPrimaryOwner: false, rosterVersion: 2 });
    expect(JSON.stringify(mock.fetch.mock.calls)).not.toContain(parseOobDevicePairingUri(session.pairingUri)!.pairingSecret);
    secondary.dispose();
    directory = ownerDir;
    await install();
    expect(await invoke(ch.pairPollSession, { sessionId: session.sessionId })).toMatchObject({
      stage: "roster-published", rosterVersion: 3, pairedClientId: "other",
    });
    Object.assign(inspection, { host_id: rosterId, noise_pub_key: key, space_id: "team", relay_url: space.relayUrl,
      running: true, roster_version: 4 });
    expect(await invoke(ch.rosterRevokeDevice, { clientId: "other" })).toMatchObject({
      rosterVersion: 4, steps: { relayClientRevoked: "done", hostsAppliedRemoval: [{ status: "done" }], uplinkTunnelsTerminated: "done" },
    });
    expect(calls.at(-1)?.input.trim()).toBe(signed[2].roster.devices[1].ssh_pub?.split(" ")[1]);
  });

  it("reports specific Space errors, reconciles offline uplink runtime state, and gates autoConnect during up verification", async () => {
    const { subsystem, hosts, byToken, create } = await setupUp();
    await subsystem.store.saveSpace(undefined);
    await expect(invoke(ch.upCreateCommand)).rejects.toThrow(/not configured/i);
    await subsystem.store.saveSpace({ ...space, enabled: false });
    await expect(invoke(ch.upCreateCommand)).rejects.toThrow(/disabled/i);
    await subsystem.store.saveSpace({ ...space, clientId: undefined, enabled: true });
    await expect(invoke(ch.upCreateCommand)).rejects.toThrow(/not enrolled/i);
    await subsystem.store.saveSpace(space);

    const { found, poll } = await create();
    byToken.mockResolvedValueOnce(found);
    const verifySpy = vi.spyOn(subsystem.orchestrator, "verifyUpHost").mockRejectedValueOnce(new Error("Uplink operation timed out"));
    await expect(poll()).rejects.toThrow("Uplink operation timed out");

    const pending = await invoke(ch.upListTickets) as UplinkUpTicketSummary[];
    expect(pending).toHaveLength(1);
    expect(pending[0].stage).toBe("verified");
    expect(pending[0].lastError).toContain("elo-uplink service is not online yet");
    const provisional = await hosts.get(pending[0].localHostId!);
    expect(provisional?.autoConnect).toBe(false);

    // A stale uplink lease state must report offline when live presence is false.
    hostOnline = false;
    vi.spyOn(subsystem.orchestrator, "getState").mockReturnValueOnce({
      localHostId: provisional!.id, routeStatus: "uplink-ready", activeRoute: "uplink",
      routePolicy: "uplink-only", relayHostOnline: true, bindingValid: true,
    });
    const offlineStatus = await invoke(ch.hostStatus, { hostId: provisional!.id }) as {
      runtime?: { activeRoute: string; routeStatus: string; relayHostOnline: boolean };
    };
    expect(offlineStatus.runtime).toMatchObject({
      relayHostOnline: false, activeRoute: "none", routeStatus: "offline",
    });

    hostOnline = true;
    verifySpy.mockRestore();
    const settled = await poll();
    expect(settled.stage).toBe("ready");
    expect((await hosts.get(provisional!.id))?.autoConnect).toBe(true);
  });
});
