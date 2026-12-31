import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { IpcMainInvokeEvent } from "electron";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { tailscaleChannels, uplinkChannels as ch } from "../../shared/uplink/channels";
import type {
  HostBinding,
  HostUplinkRuntimeState,
  UplinkOnboardingOperation,
  UplinkSpaceConfig,
} from "../../shared/uplink/contracts";
import { HostBindingRegistry, type HostTarget } from "../hosts/host-binding";
import { HostUplinkStore } from "../hosts/host-uplink-store";
import { discoverTailscalePeers } from "../hosts/tailscale-discovery";
import { handleHostEditedForUplink, handleHostRemovedLocallyForUplink, registerUplinkIpc, UplinkHostStore } from "./uplink-ipc";

vi.mock("../hosts/tailscale-discovery", () => ({ discoverTailscalePeers: vi.fn() }));

const target = { address: "server.example", sshPort: 22, username: "alice" };
const host = { id: "remote", ...target };
const request = { hostId: host.id };
const now = "2026-12-16T00:00:00.000Z";
const space: UplinkSpaceConfig = {
  relayUrl: "wss://relay.example", spaceId: "space_test-1", bypassSystemProxy: false, enabled: true,
};
const binding: HostBinding = {
  bindingId: "binding-1", bindingRevision: 4, localHostId: host.id, boundTarget: target,
  relayUrl: space.relayUrl, spaceId: space.spaceId, uplinkHostId: "host_0123456789ABCDEF",
  noisePubKey: "remote-public-key", sshLoopbackPort: 22, routePolicy: "auto", enrolledAt: now,
};
const runtime: HostUplinkRuntimeState = {
  localHostId: host.id, routeStatus: "direct-ready", activeRoute: "direct", routePolicy: "auto",
  relayHostOnline: true, bindingValid: true,
};

async function setup() {
  const dir = await mkdtemp(join(tmpdir(), "uplink-ipc-"));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const registry = new HostBindingRegistry();
  const store = new HostUplinkStore(dir, registry);
  const reopen = () => new HostUplinkStore(dir, new HostBindingRegistry());
  const mainFrame = {};
  const event = { senderFrame: mainFrame, sender: { mainFrame } } as IpcMainInvokeEvent;
  const handlers = new Map<string, (event: IpcMainInvokeEvent, payload?: unknown) => Promise<unknown>>();
  const invoke = (channel: string, payload?: unknown, sender = event) => handlers.get(channel)!(sender, payload);
  const orchestrator = {
    onRoutePolicyChanged: vi.fn(),
    attachDirectAddress: vi.fn(),
    enableHost: vi.fn(async () => undefined),
    upgradeHost: vi.fn(async () => undefined),
    deployRemoteCore: vi.fn(async () => ({
      ok: true, coreVersion: "0.1.0", socketReady: true, roots: ["/work"], hooksInstalled: false,
    })),
    revokeThisDevice: vi.fn(async () => {}),
    decommissionHost: vi.fn(async () => {}),
  };
  const deps = {
    store,
    orchestrator,
    appleKeychain: {
      getStatus: vi.fn(), saveRecoveryKit: vi.fn(), getRecoveryKitBundle: vi.fn(), deleteRecoveryKit: vi.fn(),
    },
    roster: {
      getOwnerStatus: vi.fn(), exportRecoveryKit: vi.fn(), initSpaceOwner: vi.fn(), acknowledgeRecoveryKit: vi.fn(), syncRoster: vi.fn(),
      revokeDevice: vi.fn(), recoverOwner: vi.fn(), createPairingSession: vi.fn(), pollPairingSession: vi.fn(),
      cancelPairingSession: vi.fn(), acceptPairingUri: vi.fn(),
    },
    getHost: vi.fn((id: string): HostTarget | undefined => id === host.id ? host : undefined),
    isLocalHost: vi.fn(() => false),
    isTrustedSender: vi.fn((sender: IpcMainInvokeEvent) => sender === event),
    getRuntimeState: vi.fn(() => runtime),
    summarySyncChanged: vi.fn(),
    registerSpace: vi.fn(async () => ({ clientId: "this-mac", enrolledAt: now })),
    upCreateCommand: vi.fn(), upListTickets: vi.fn(), upPollTicket: vi.fn(), upCancelTicket: vi.fn(),
    testSpace: vi.fn(async (): Promise<{ ok: boolean; latencyMs?: number; error?: string }> => ({ ok: true, latencyMs: 7 })),
    getClientPublicKey: vi.fn(() => "this-mac-pub"),
    confirmDecommission: vi.fn(async () => true),
  };
  registerUplinkIpc({
    ...deps,
    ipcMain: {
      handle(channel, listener) {
        if (handlers.has(channel)) throw new Error("Duplicate handler");
        handlers.set(channel, listener);
      },
    },
  });
  async function bind() {
    await store.saveSpace(space);
    return store.saveBinding(binding);
  }
  return { dir, deps, store, registry, reopen, bind, handlers, invoke, event, orchestrator };
}

describe("Uplink IPC boundary", () => {
  it("requires an explicit boolean from a trusted window and a valid remote binding for summary sync", async () => {
    const { deps, invoke, bind, reopen, registry } = await setup();
    const enable = { ...request, enabled: true };
    await expect(invoke(ch.hostSetSummarySync, enable)).rejects.toThrow("No valid");
    await bind();
    for (const payload of [request, { ...request, enabled: 1 }, { ...request, enabled: "yes" }, { ...enable, apiKey: "forged" }]) {
      await expect(invoke(ch.hostSetSummarySync, payload)).rejects.toThrow("Invalid summary sync request");
    }
    deps.isTrustedSender.mockReturnValueOnce(false);
    await expect(invoke(ch.hostSetSummarySync, enable)).rejects.toThrow("Untrusted");
    deps.isLocalHost.mockReturnValueOnce(true);
    await expect(invoke(ch.hostSetSummarySync, enable)).rejects.toThrow("remote host");
    expect(deps.summarySyncChanged).not.toHaveBeenCalled();
    await invoke(ch.hostSetSummarySync, enable);
    expect(await invoke(ch.hostStatus, request)).toMatchObject({ binding: { summarySyncEnabled: true } });
    await invoke(ch.hostSetSummarySync, { ...request, enabled: false });
    expect((await reopen().getBinding(host.id))?.summarySyncEnabled).toBe(false);
    expect(deps.summarySyncChanged.mock.calls).toEqual([[host.id], [host.id]]);
    registry.bumpRevision(host.id);
    await expect(invoke(ch.hostSetSummarySync, enable)).rejects.toThrow("No valid");
  });

  it("validates owner, recovery and OOB session requests before dispatching to Main", async () => {
    const { invoke, deps: { roster } } = await setup();
    for (const [channel, handler] of [
      [ch.rosterGetStatus, roster.getOwnerStatus], [ch.rosterInitOwner, roster.initSpaceOwner],
      [ch.rosterExportRecoveryKit, roster.exportRecoveryKit],
      [ch.rosterAckRecoveryKit, roster.acknowledgeRecoveryKit], [ch.rosterSync, roster.syncRoster],
    ] as const) {
      await expect(invoke(channel, { seed: "private" })).rejects.toThrow();
      await invoke(channel);
      expect(handler).toHaveBeenCalledExactlyOnceWith();
    }
    const pairing = { deviceType: "ios", deviceName: "Phone", allowedTargets: ["core"], mobileScope: "read-only" };
    await expect(invoke(ch.pairCreateSession, { ...pairing, pairingSecret: "forged" })).rejects.toThrow();
    await expect(invoke(ch.pairCreateSession, { ...pairing, allowedTargets: ["shell"] })).rejects.toThrow();
    await invoke(ch.pairCreateSession, pairing);
    expect(roster.createPairingSession).toHaveBeenCalledExactlyOnceWith(pairing);
    for (const channel of [ch.pairPollSession, ch.pairCancelSession]) {
      await expect(invoke(channel, { sessionId: "id", proof_mac: "forged" })).rejects.toThrow();
      await invoke(channel, { sessionId: "session" });
    }
    expect(roster.pollPairingSession).toHaveBeenCalledExactlyOnceWith("session");
    expect(roster.cancelPairingSession).toHaveBeenCalledExactlyOnceWith("session");
    await expect(invoke(ch.rosterRevokeDevice, { clientId: "../id" })).rejects.toThrow();
    await invoke(ch.rosterRevokeDevice, { clientId: "other-mac" });
    expect(roster.revokeDevice).toHaveBeenCalledExactlyOnceWith("other-mac");
    const recovery = { recoveryCode: "private", spaceKey: "private" };
    await expect(invoke(ch.rosterRecoverOwner, { ...recovery, rootEpoch: 0 })).rejects.toThrow("Invalid Uplink recovery request");
    await invoke(ch.rosterRecoverOwner, recovery);
    expect(roster.recoverOwner).toHaveBeenCalledExactlyOnceWith(recovery);
    const bundle = { recoveryCode: JSON.stringify({ code: "private", relayUrl: "https://" + "a".repeat(512) }) };
    await invoke(ch.rosterRecoverOwner, bundle);
    expect(roster.recoverOwner).toHaveBeenLastCalledWith(bundle);
    const join = { pairingUri: "private" };
    await expect(invoke(ch.pairAcceptUri, { ...join, clientId: "id" })).rejects.toThrow("Invalid Uplink pairing request");
    await invoke(ch.pairAcceptUri, join);
    expect(roster.acceptPairingUri).toHaveBeenCalledExactlyOnceWith(join);
  });

  it("keeps secrets within Main for Apple Keychain backup and recovery, acknowledging only a successful save", async () => {
    const { invoke, deps: { appleKeychain, roster } } = await setup();
    const summary = { spaceId: "team", ownerPubDigest: "0123456789abcdef" };
    const bundle = { ...summary, code: "recovery-secret" };
    const keychainStatus = { available: true, savedKits: [summary] };
    const ownerStatus = { recoveryKitAcknowledged: true };
    roster.exportRecoveryKit.mockResolvedValue(bundle);
    roster.acknowledgeRecoveryKit.mockResolvedValue(ownerStatus);
    appleKeychain.getStatus.mockReturnValue(keychainStatus);
    appleKeychain.saveRecoveryKit.mockImplementationOnce(() => { throw new Error("locked"); }).mockReturnValue(summary);
    appleKeychain.getRecoveryKitBundle.mockReturnValue(bundle);
    roster.recoverOwner.mockResolvedValue({ ownerStatus });
    appleKeychain.deleteRecoveryKit.mockReturnValue(true);

    for (const channel of [ch.rosterAppleKeychainStatus, ch.rosterSaveRecoveryKitToAppleKeychain,
      ch.rosterRecoverOwnerFromAppleKeychain, ch.rosterDeleteRecoveryKitFromAppleKeychain]) {
      await expect(invoke(channel, bundle)).rejects.toThrow();
    }
    expect(roster.exportRecoveryKit).not.toHaveBeenCalled();
    await expect(invoke(ch.rosterAppleKeychainStatus)).resolves.toEqual(keychainStatus);
    await expect(invoke(ch.rosterSaveRecoveryKitToAppleKeychain)).rejects.toThrow("locked");
    expect(roster.acknowledgeRecoveryKit).not.toHaveBeenCalled();
    await expect(invoke(ch.rosterSaveRecoveryKitToAppleKeychain)).resolves.toEqual({ ownerStatus, keychainStatus });
    expect(appleKeychain.saveRecoveryKit).toHaveBeenCalledWith(bundle);
    expect(roster.acknowledgeRecoveryKit).toHaveBeenCalledExactlyOnceWith(summary);
    const input = { spaceId: "team", spaceKey: "enrollment-only" };
    await expect(invoke(ch.rosterRecoverOwnerFromAppleKeychain, { ...input, relayUrl: "https://other.test" })).rejects.toThrow();
    await expect(invoke(ch.rosterRecoverOwnerFromAppleKeychain, input)).resolves.toEqual({ ownerStatus });
    expect(appleKeychain.getRecoveryKitBundle).toHaveBeenCalledExactlyOnceWith(input.spaceId);
    expect(roster.recoverOwner).toHaveBeenCalledExactlyOnceWith({ recoveryCode: JSON.stringify(bundle), spaceKey: input.spaceKey });
    await expect(invoke(ch.rosterDeleteRecoveryKitFromAppleKeychain, input)).rejects.toThrow();
    await expect(invoke(ch.rosterDeleteRecoveryKitFromAppleKeychain, { spaceId: "team" })).resolves.toBe(true);
    expect(appleKeychain.deleteRecoveryKit).toHaveBeenCalledExactlyOnceWith("team");
  });

  it("restricts direct attachments to bound synthetic hosts and real destinations", async () => {
    const { deps, invoke, bind, store, orchestrator } = await setup();
    const input = { localHostId: host.id, address: "lan.test", sshPort: 2022 };
    await bind();
    await expect(invoke(ch.hostAttachDirectAddress, input)).rejects.toThrow(/synthetic/);
    const synthetic = { ...host, address: binding.uplinkHostId + ".uplink.elo.invalid" };
    deps.getHost.mockReturnValue(synthetic);
    await store.saveBinding({ ...binding, boundTarget: synthetic, routePolicy: "uplink-only" });
    for (const address of [synthetic.address, "*.test", "a,b", "foo\nbar", "-oProxyCommand"]) {
      await expect(invoke(ch.hostAttachDirectAddress, { ...input, address })).rejects.toThrow();
    }
    await invoke(ch.hostAttachDirectAddress, input);
    expect(orchestrator.attachDirectAddress).toHaveBeenCalledExactlyOnceWith(input);
  });

  it("authenticates every invoke before processing data and never passes renderer input to discovery", async () => {
    const { deps, invoke, handlers, event } = await setup();
    const channels = [tailscaleChannels.discover, ...Object.values(ch)];
    expect([...handlers.keys()].sort()).toEqual(channels.sort());
    for (const channel of channels) {
      await expect(invoke(channel, {}, { ...event })).rejects.toThrow("Untrusted");
    }
    deps.isTrustedSender.mockReturnValue(true);
    await expect(invoke(ch.hostEnable, request, { ...event, senderFrame: null })).rejects.toThrow("Untrusted");
    const subframe = {} as Electron.WebFrameMain;
    await expect(invoke(ch.hostEnable, request, { ...event, senderFrame: subframe })).rejects.toThrow("Untrusted");
    expect(deps.getHost).not.toHaveBeenCalled();
    const discovery = { available: true, backendState: "Running", peers: [] };
    vi.mocked(discoverTailscalePeers).mockResolvedValueOnce(discovery);
    await expect(invoke(tailscaleChannels.discover, { args: ["ignored"] })).resolves.toEqual(discovery);
    expect(discoverTailscalePeers).toHaveBeenCalledExactlyOnceWith();
  });

  it("accepts only the public up inputs and never lets the renderer supply ticket secrets", async () => {
    const { invoke, deps } = await setup();
    const input = { autoSshKey: false, sshPort: 2222, customCaCertPath: "/tmp/ca cert" };
    for (const invalid of [null, { autoSshKey: 0 }, { sshPort: 0 }, { sshPort: 65536 }, { sshPort: 2.1 },
      { customCaCertPath: "/tmp/\n" }, { attestSecret: "forged" }]) {
      await expect(invoke(ch.upCreateCommand, invalid)).rejects.toThrow();
    }
    expect(deps.upCreateCommand).not.toHaveBeenCalled();
    await invoke(ch.upCreateCommand, input);
    expect(deps.upCreateCommand).toHaveBeenCalledExactlyOnceWith(input);
    await expect(invoke(ch.upListTickets, {})).rejects.toThrow();
    await invoke(ch.upListTickets);
    expect(deps.upListTickets).toHaveBeenCalledExactlyOnceWith();
    for (const channel of [ch.upPollTicket, ch.upCancelTicket]) {
      for (const invalid of [undefined, "ticket", { ticketId: "../x" }, { ticketId: "id", tokenHash: "x" }]) {
        await expect(invoke(channel, invalid)).rejects.toThrow();
      }
      await invoke(channel, { ticketId: "tkt_01" });
    }
    expect(deps.upPollTicket).toHaveBeenCalledExactlyOnceWith("tkt_01");
    expect(deps.upCancelTicket).toHaveBeenCalledExactlyOnceWith("tkt_01");
  });

  it.each(["v1", ""])("parses a %s pairing URI and reports capabilities without persisting its key", async (version) => {
    const { invoke, deps, store } = await setup();
    const link = `elo-uplink://${version}?url=https://relay.example&space=team&key=temporary&name=VPS&fp=${"B".repeat(64)}`;
    await invoke(ch.saveSpace, version ? { pairingUri: link } : link);
    expect(deps.registerSpace).toHaveBeenCalledWith(expect.objectContaining({
      relayUrl: "https://relay.example", spaceId: "team", fingerprint: "b".repeat(64),
    }), "temporary");
    expect(JSON.stringify(await store.read())).not.toMatch(/temporary|VPS/u);
    const health = { ok: true, uplinkV: 2, capabilities: ["artifacts_v1"] };
    deps.testSpace.mockResolvedValueOnce(health);
    await expect(invoke(ch.testSpace)).resolves.toEqual(health);
    await expect(invoke(ch.saveSpace, link.replace("https", "http"))).rejects.toThrow("Invalid Uplink pairing URI");
  });

  it("blocks synthetic address, port, username and route changes before overwriting the host or binding", async () => {
    const { dir, invoke, deps, store, registry } = await setup();
    const hosts = new UplinkHostStore(join(dir, "hosts.json"));
    const address = binding.uplinkHostId + ".uplink.elo.invalid";
    const original = await hosts.saveVerifiedHost({
      ...host, address, displayName: "Linux", authKind: "ssh-agent", preferredTransport: "ssh", createdAt: now, updatedAt: now,
    });
    deps.getHost.mockReturnValue(original);
    await store.saveBinding({ ...binding, boundTarget: original, routePolicy: "uplink-only" });
    for (const edit of [{ address: "other" }, { sshPort: 2200 }, { username: "bob" }]) {
      const changed = { ...original, ...edit };
      await expect(hosts.save(changed)).rejects.toThrow(/cannot be edited/);
      await expect(handleHostEditedForUplink(original, changed, store, registry, [])).rejects.toThrow(/cannot be edited/);
    }
    expect(await hosts.get(host.id)).toEqual(original);
    await hosts.save({ ...original, displayName: "New" });
    await expect(invoke(ch.hostSetPolicy, { ...request, routePolicy: "auto" })).rejects.toThrow(/uplink-only/);
    expect(await store.getBinding(host.id)).toMatchObject({ routePolicy: "uplink-only", boundTarget: { username: original.username } });
  });

  it.each([
    { relayUrl: "http://relay.example" }, { relayUrl: "ws://relay.example" },
    { relayUrl: "https:relay.example" }, { relayUrl: "wss:///relay.example" },
    { relayUrl: "https://user:password@relay.example" }, { relayUrl: "wss://user@relay.example" },
    { relayUrl: "https://relay.example?token=hidden" }, { relayUrl: "https://relay.example:99999" },
    { relayUrl: "wss://relay.\nexample" }, { relayUrl: "wss://127.0.0.1:443" },
    { relayUrl: "https://[2001:db8::1]" }, { relayUrl: "https://0x7f000001" },
    { relayUrl: "wss://10.0.0.1", fingerprint: "a".repeat(63) }, { fingerprint: "g".repeat(64) },
    { spaceId: "" }, { spaceId: "../other" }, { spaceId: "space name" },
    { customCaCertPath: "/tmp/file\0.pem" }, { customCaCertPath: "/tmp/file\r.pem" },
    { customCaCertPath: "/tmp/file\n.pem" }, { bypassSystemProxy: "false" }, { clientId: "another-mac" },
  ])("rejects invalid Space input before registration or testing %j", async (invalid) => {
    const { invoke, deps, store } = await setup();
    for (const channel of [ch.saveSpace, ch.testSpace]) {
      await expect(invoke(channel, { ...space, ...invalid })).rejects.toThrow(/Invalid|fingerprint/);
    }
    expect(deps.registerSpace).not.toHaveBeenCalled();
    expect(deps.testSpace).not.toHaveBeenCalled();
    expect(await store.getSpace()).toBeUndefined();
  });

  it.each(["https://[2001:db8::1]:8443", "wss://10.0.0.1", "https://relay.example"])(
    "registers %s without storing or returning the Space Key", async (relayUrl) => {
      const { dir, invoke, deps, store, reopen } = await setup();
      const config = { ...space, relayUrl, fingerprint: "aB".repeat(32), customCaCertPath: "/opt/ca cert.pem" };
      const spaceKey = "secret-key";
      const saved = { ...config, clientId: "this-mac", enrolledAt: now };
      const privateRegistration = { ...saved, spaceKey, clientToken: "secret-token" };
      deps.registerSpace.mockResolvedValueOnce(privateRegistration);
      await expect(invoke(ch.getSpace)).resolves.toBeUndefined();
      await expect(invoke(ch.saveSpace, { ...config, spaceKey })).resolves.toEqual(saved);
      expect(deps.registerSpace).toHaveBeenCalledExactlyOnceWith(config, spaceKey);
      expect(await reopen().getSpace()).toEqual(saved);
      expect(await readFile(join(dir, "host-uplinks.json"), "utf8")).not.toMatch(/secret-|spaceKey/);
      vi.spyOn(store, "getSpace").mockResolvedValueOnce(privateRegistration);
      await expect(invoke(ch.getSpace)).resolves.toEqual(saved);
      await expect(invoke(ch.testSpace)).resolves.toEqual({ ok: true, latencyMs: 7 });
      expect(deps.testSpace).toHaveBeenCalledWith(saved, undefined);
    },
  );

  it.each([
    [new Error("Relay TLS fingerprint mismatch"), "Relay TLS fingerprint mismatch"],
    [new Error("Relay TLS handshake timed out"), "Relay TLS handshake timed out"],
    [new Error("Uplink HTTP 403"), "Uplink HTTP 403"],
    [Object.assign(new Error("private"), { code: "ETIMEDOUT" }), "Uplink Space test timed out"],
    [Object.assign(new Error("private"), { name: "AbortError" }), "Uplink Space test cancelled or timed out"],
    [Object.assign(new Error("private"), { code: "ECONNREFUSED" }), "Relay connection refused"],
    [Object.assign(new Error("private"), { code: "EAI_AGAIN" }), "Relay DNS lookup failed"],
    [new Error("net::ERR_NAME_NOT_RESOLVED"), "Relay DNS lookup failed"],
    [new TypeError("fetch failed", { cause: Object.assign(new Error("private"), { code: "ENOTFOUND" }) }), "Relay DNS lookup failed"],
    [new Error("Uplink HTTP 403 private"), "Uplink Space test failed"],
  ])("returns only a safe category for %s", async (error, expected) => {
    const { invoke, deps } = await setup();
    deps.testSpace.mockRejectedValueOnce(error);
    await expect(invoke(ch.testSpace, { ...space, spaceKey: "private" })).resolves.toEqual({ ok: false, error: expected });
  });

  it("keeps unsaved tests read-only and strips secrets from test and registration errors", async () => {
    const { invoke, deps, store } = await setup();
    const spaceKey = "sensitive";
    const input = { ...space, spaceKey };
    deps.testSpace.mockResolvedValueOnce({ ok: false, error: "invalid sensitive" });
    await expect(invoke(ch.testSpace, input)).resolves.toEqual({ ok: false, error: "invalid [redacted]" });
    expect(deps.testSpace).toHaveBeenCalledExactlyOnceWith(space, spaceKey);
    deps.testSpace.mockRejectedValueOnce(new Error(spaceKey));
    await expect(invoke(ch.testSpace, input)).resolves.toEqual({ ok: false, error: "Uplink Space test failed" });
    deps.registerSpace.mockRejectedValueOnce(new Error(spaceKey));
    await expect(invoke(ch.saveSpace, input)).rejects.toThrow(/^Uplink Space registration failed$/);
    expect(await store.getSpace()).toBeUndefined();
  });
});

describe("host status and controls", () => {
  it("reports only the current target's binding and latest operation in this Space", async () => {
    const { invoke, deps, store, bind } = await setup();
    await expect(invoke(ch.hostStatus, { hostId: "missing" })).rejects.toThrow("Unknown hostId");
    await bind();
    const op: UplinkOnboardingOperation = {
      operationId: "op-1", localHostId: host.id, target, spaceId: space.spaceId, relayUrl: space.relayUrl,
      startedAt: now, updatedAt: now, stage: "preflight",
    };
    await store.saveOperation(op);
    await store.saveOperation({ ...op, operationId: "op-2", updatedAt: "2025-01-01" });
    await store.saveOperation({ ...op, operationId: "op-3", updatedAt: "2027-01-01", spaceId: "other" });
    await store.saveOperation({ ...op, operationId: "op-4", updatedAt: "2027-01-01", target: { ...target, sshPort: 2022 } });
    await expect(invoke(ch.hostStatus, request)).resolves.toEqual({ spaceConfigured: true, binding, runtime, operation: op });
    expect(deps.getRuntimeState).toHaveBeenCalledWith(host, binding);
    const moved = { ...host, address: "new.example" };
    deps.getHost.mockReturnValue(moved);
    await expect(invoke(ch.hostStatus, request)).resolves.toMatchObject({ binding: undefined, operation: undefined });
    expect(deps.getRuntimeState).toHaveBeenLastCalledWith(moved, undefined);
    for (const channel of [ch.hostUpgrade, ch.hostDeployCore, ch.hostRevokeThisDevice, ch.hostDecommission]) {
      await expect(invoke(channel, request)).rejects.toThrow("No valid Uplink binding");
    }
  });

  it("deploys Core only on a trusted, bound remote in the active Space with validated options", async () => {
    const { invoke, bind, store, orchestrator, event, deps } = await setup();
    const input = { ...request, roots: ["/work"], enableHooks: false };
    await expect(invoke(ch.hostDeployCore, input, { ...event })).rejects.toThrow(/Untrusted/);
    await expect(invoke(ch.hostDeployCore, input)).rejects.toThrow(/binding/);
    const saved = await bind();
    for (const fields of [{ roots: ["/"] }, { roots: ["~/../etc"] }, { roots: ["a"] }, { roots: ["/abc\n"] },
      { roots: [] }, { roots: Array(65).fill("/a") }, { enableHooks: 1 }, { command: "bad" }, { token: "secret" }]) {
      await expect(invoke(ch.hostDeployCore, { ...request, ...fields })).rejects.toThrow("Invalid Core deployment request");
    }
    deps.isLocalHost.mockReturnValueOnce(true);
    await expect(invoke(ch.hostDeployCore, input)).rejects.toThrow(/remote host/);
    await store.saveSpace({ ...space, spaceId: "other" });
    await expect(invoke(ch.hostDeployCore, input)).rejects.toThrow(/Space mismatch/);
    expect(orchestrator.deployRemoteCore).not.toHaveBeenCalled();
    await store.saveSpace(space);
    const deploy = invoke(ch.hostDeployCore, input);
    await expect(invoke(ch.hostUpgrade, request)).rejects.toThrow(/in progress/);
    await expect(deploy).resolves.toMatchObject({ ok: true, hooksInstalled: false, socketReady: true });
    expect(orchestrator.deployRemoteCore).toHaveBeenCalledExactlyOnceWith(host, saved, { roots: ["/work"], enableHooks: false });
  });

  it("enables only a known remote host with an enabled Space and upgrades only a verified binding", async () => {
    const { invoke, deps, store, orchestrator } = await setup();
    await expect(invoke(ch.hostEnable, { hostId: "missing" })).rejects.toThrow("Unknown hostId");
    await expect(invoke(ch.hostEnable, request)).rejects.toThrow("not configured");
    await store.saveSpace({ ...space, enabled: false });
    await expect(invoke(ch.hostEnable, request)).rejects.toThrow("not configured");
    await store.saveSpace(space);
    deps.isLocalHost.mockReturnValueOnce(true);
    await expect(invoke(ch.hostEnable, request)).rejects.toThrow("remote host");
    expect(orchestrator.enableHost).not.toHaveBeenCalled();
    await invoke(ch.hostEnable, request);
    expect(orchestrator.enableHost).toHaveBeenCalledExactlyOnceWith(host);
    await expect(invoke(ch.hostUpgrade, request)).rejects.toThrow("No valid Uplink binding");
    const enrolled = await store.saveBinding(binding);
    await invoke(ch.hostUpgrade, request);
    expect(orchestrator.upgradeHost).toHaveBeenCalledExactlyOnceWith(host, enrolled);
  });

  it("persists only declared policies without changing the binding revision", async () => {
    const { invoke, bind, registry, reopen, orchestrator } = await setup();
    await bind();
    const handle = registry.createHandle(host.id, "terminal");
    for (const routePolicy of ["direct", "ssh", "uplink", null, ["auto"], 0]) {
      await expect(invoke(ch.hostSetPolicy, { ...request, routePolicy })).rejects.toThrow("routePolicy");
    }
    await expect(invoke(ch.hostSetPolicy, { ...request, routePolicy: "auto", bindingId: "forged" })).rejects.toThrow();
    expect(await reopen().getBinding(host.id)).toEqual(binding);
    await invoke(ch.hostSetPolicy, { ...request, routePolicy: "auto" });
    expect(orchestrator.onRoutePolicyChanged).not.toHaveBeenCalled();
    for (const routePolicy of ["uplink-only", "ssh-only", "auto"]) {
      await invoke(ch.hostSetPolicy, { ...request, routePolicy });
      expect(await reopen().getBinding(host.id)).toEqual({ ...binding, routePolicy });
      expect(orchestrator.onRoutePolicyChanged).toHaveBeenLastCalledWith({ ...binding, routePolicy });
      expect(registry.isHandleCurrent(handle)).toBe(true);
    }
    expect(orchestrator.onRoutePolicyChanged).toHaveBeenCalledTimes(3);
  });
});

describe("C2 target edits and C4 removal scope", () => {
  it.each([{ address: "new.example" }, { sshPort: 2222 }, { username: "bob" }])(
    "invalidates the old revision exactly once on target edits %j", async (edit) => {
      const { registry, store, bind, reopen } = await setup();
      await bind();
      const old = registry.createHandle(host.id, "forward");
      const invalidated = vi.fn();
      registry.onInvalidated(invalidated);
      const callbacks = [vi.fn(), vi.fn()];
      await handleHostEditedForUplink(host, { ...host, ...edit }, store, registry, callbacks);
      expect(await reopen().getBinding(host.id)).toBeUndefined();
      expect(registry.isHandleCurrent(old)).toBe(false);
      expect(invalidated).toHaveBeenCalledExactlyOnceWith(host.id, old.bindingRevision + 1);
      for (const callback of callbacks) expect(callback).toHaveBeenCalledExactlyOnceWith(host.id, old.bindingRevision);
    },
  );

  it("leaves a rename alone and invalidates direct-only resources on edit and removal", async () => {
    const { registry, store } = await setup();
    const handle = registry.createHandle(host.id, "editor");
    const cleanup = vi.fn();
    const renamed = { ...host, name: "renamed" };
    await handleHostEditedForUplink(host, renamed, store, registry, [cleanup]);
    expect(cleanup).not.toHaveBeenCalled();
    expect(registry.isHandleCurrent(handle)).toBe(true);
    const moved = { ...host, username: "bob" };
    await handleHostEditedForUplink(host, moved, store, registry, [cleanup]);
    expect(registry.getRevision(host.id)).toBe(handle.bindingRevision + 1);
    expect(registry.isHandleCurrent(handle)).toBe(false);
    const current = registry.createHandle(host.id, "editor");
    await handleHostRemovedLocallyForUplink(moved, store, registry);
    expect(registry.isHandleCurrent(current)).toBe(false);
  });

  it("action 1 removes only the local binding and invalidates resources without any remote operation", async () => {
    const { store, registry, bind, orchestrator, reopen } = await setup();
    await bind();
    const old = registry.createHandle(host.id, "preview");
    await handleHostRemovedLocallyForUplink(host, store, registry);
    expect(registry.getRevision(host.id)).toBe(old.bindingRevision + 1);
    expect(registry.isHandleCurrent(old)).toBe(false);
    expect(await reopen().read()).toMatchObject({ bindings: [], pendingOps: [], space });
    expect(orchestrator.decommissionHost).not.toHaveBeenCalled();
    expect(orchestrator.revokeThisDevice).not.toHaveBeenCalled();
  });

  it("does not invalidate a replacement host when old edit or removal events arrive late", async () => {
    const { store, registry, bind, reopen } = await setup();
    await bind();
    const moved = { ...host, address: "new.example" };
    const replacement = await store.saveBinding({
      ...binding, bindingId: "replacement", boundTarget: { ...target, address: moved.address },
    });
    const current = registry.createHandle(host.id, "editor");
    const invalidate = vi.fn();
    await handleHostEditedForUplink(host, moved, store, registry, [invalidate]);
    await handleHostRemovedLocallyForUplink(host, store, registry);
    expect(invalidate).not.toHaveBeenCalled();
    expect(registry.isHandleCurrent(current)).toBe(true);
    expect(await reopen().getBinding(host.id)).toEqual(replacement);
  });

  it("action 2 revokes only the main profile's key over SSH and never decommissions the host", async () => {
    const { bind, invoke, orchestrator, reopen } = await setup();
    await bind();
    await expect(invoke(ch.hostRevokeThisDevice, { ...request, clientPubKey: "another-mac" })).rejects.toThrow();
    orchestrator.revokeThisDevice.mockImplementationOnce(async () => {
      expect(await reopen().listPendingOps()).toMatchObject([{
        opType: "revoke-remote-client", targetId: binding.uplinkHostId, clientPubKey: "this-mac-pub",
        bindingRevision: binding.bindingRevision,
      }]);
    });
    await invoke(ch.hostRevokeThisDevice, request);
    expect(orchestrator.revokeThisDevice).toHaveBeenCalledExactlyOnceWith(host, binding, "this-mac-pub");
    expect(orchestrator.decommissionHost).not.toHaveBeenCalled();
    expect(await reopen().read()).toMatchObject({ bindings: [], pendingOps: [], space });
  });

  it("action 4 journals the exact target on disk before remote teardown and before local unbind", async () => {
    const { deps, bind, invoke, store, orchestrator, reopen } = await setup();
    await bind();
    const pending = {
      opType: "decommission-host", relayUrl: space.relayUrl, spaceId: space.spaceId,
      localHostId: host.id, targetId: binding.uplinkHostId, bindingRevision: binding.bindingRevision,
      status: "in-progress", retryCount: 0,
    };
    const checkpoints: unknown[] = [];
    orchestrator.decommissionHost.mockImplementationOnce(async () => { checkpoints.push(await reopen().read()); });
    const remove = store.removeBinding.bind(store);
    const unbind = vi.spyOn(store, "removeBinding").mockImplementationOnce(async (...args) => {
      checkpoints.push(await reopen().read());
      return remove(...args);
    });
    await invoke(ch.hostDecommission, request);
    expect(deps.confirmDecommission).toHaveBeenCalledExactlyOnceWith(host, binding);
    expect(checkpoints).toHaveLength(2);
    for (const checkpoint of checkpoints) {
      expect(checkpoint).toMatchObject({ bindings: [binding], pendingOps: [pending] });
    }
    expect(orchestrator.decommissionHost).toHaveBeenCalledExactlyOnceWith(host, binding);
    expect(orchestrator.decommissionHost).toHaveBeenCalledBefore(unbind);
    expect(unbind).toHaveBeenCalledWith(host.id, binding.bindingRevision);
    expect(await reopen().read()).toMatchObject({ bindings: [], pendingOps: [], space });
  });

  it("action 4 does nothing on cancellation or journal failure", async () => {
    const { bind, deps, invoke, store, orchestrator, reopen } = await setup();
    await bind();
    deps.confirmDecommission.mockResolvedValueOnce(false);
    await expect(invoke(ch.hostDecommission, request)).rejects.toThrow("cancelled");
    vi.spyOn(store, "enqueuePendingOp").mockRejectedValueOnce(new Error("disk full"));
    await expect(invoke(ch.hostDecommission, request)).rejects.toThrow("disk full");
    expect(orchestrator.decommissionHost).not.toHaveBeenCalled();
    expect(await reopen().read()).toMatchObject({ bindings: [binding], pendingOps: [] });
  });

  it("never applies a previous confirmation to a replacement binding", async () => {
    const { bind, deps, invoke, store, orchestrator, reopen } = await setup();
    await bind();
    deps.confirmDecommission.mockImplementationOnce(async () => {
      await store.saveBinding({ ...binding, bindingId: "replacement" });
      return true;
    });
    await expect(invoke(ch.hostDecommission, request)).rejects.toThrow("binding changed");
    expect(orchestrator.decommissionHost).not.toHaveBeenCalled();
    expect(await reopen().read()).toMatchObject({ bindings: [{ bindingId: "replacement" }], pendingOps: [] });
  });

  it("rejects a Space switch during confirmation and a concurrent policy edit", async () => {
    const { bind, deps, invoke, store, orchestrator, reopen } = await setup();
    await bind();
    deps.confirmDecommission.mockImplementationOnce(async () => {
      await expect(invoke(ch.hostSetPolicy, { ...request, routePolicy: "ssh-only" })).rejects.toThrow("in progress");
      await store.saveSpace({ ...space, spaceId: "another" });
      return true;
    });
    await expect(invoke(ch.hostDecommission, request)).rejects.toThrow("Space changed");
    expect(orchestrator.decommissionHost).not.toHaveBeenCalled();
    expect(await reopen().read()).toMatchObject({ bindings: [binding], pendingOps: [] });
  });

  it("keeps a newly enrolled binding if the old remote action completes late", async () => {
    const { bind, invoke, store, orchestrator, reopen } = await setup();
    await bind();
    orchestrator.decommissionHost.mockImplementationOnce(async () => {
      await store.saveBinding({ ...binding, bindingId: "replacement" });
    });
    await expect(invoke(ch.hostDecommission, request)).rejects.toThrow("decommission-host failed");
    const state = await reopen().read();
    expect(state.bindings[0].bindingId).toBe("replacement");
    expect(state.bindings[0].bindingRevision).toBeGreaterThan(binding.bindingRevision);
    expect(state.pendingOps[0].bindingRevision).toBe(binding.bindingRevision);
  });

  it("retains a failed operation without private errors and settles it on a manual retry", async () => {
    const { bind, invoke, orchestrator, reopen } = await setup();
    await bind();
    orchestrator.decommissionHost.mockRejectedValueOnce(new Error("sensitive details"));
    await expect(invoke(ch.hostDecommission, request)).rejects.toThrow("decommission-host failed");
    const state = await reopen().read();
    expect(state).toMatchObject({
      bindings: [binding], pendingOps: [{ status: "failed", retryCount: 1, bindingRevision: binding.bindingRevision }],
    });
    expect(JSON.stringify(state)).not.toContain("sensitive details");
    await invoke(ch.hostDecommission, request);
    expect(await reopen().read()).toMatchObject({ bindings: [], pendingOps: [] });
  });
});
