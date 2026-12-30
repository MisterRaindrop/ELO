import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HostRecord } from "../../shared/contracts";
import type { HostBinding, PendingUplinkOp, UplinkSpaceConfig } from "../../shared/uplink/contracts";
import { KeychainSshRunner } from "../providers/ccmux/keychain-ssh-runner";
import { HostBindingRegistry } from "./host-binding";
import { HostUplinkStore } from "./host-uplink-store";
import {
  credentialState, reserveTerminalConnection, UplinkOrchestrator, type UplinkHelper,
  type UplinkInspection, type UplinkOnboarding, type UplinkOrchestratorOptions,
} from "./uplink-orchestrator";

const target = { address: "box.test", username: "dev", sshPort: 2222 };
const host: HostRecord = {
  ...target, id: "box", displayName: "Box", authKind: "password", authRef: "saved",
  preferredTransport: "mosh", createdAt: "", updatedAt: "",
};
const relay = { relayUrl: "https://relay.test", spaceId: "team" };
const space: UplinkSpaceConfig = { ...relay, enabled: true, clientId: "mac", bypassSystemProxy: false };
const identity = { uplinkHostId: "host_0123456789abcdef", noisePubKey: "pub", sshLoopbackPort: 22 };
const binding: HostBinding = {
  ...relay, ...identity, bindingId: "binding", bindingRevision: 3, localHostId: host.id,
  boundTarget: target, enrolledAt: "", routePolicy: "auto",
};
const sha256 = "a".repeat(64);
const denied = { exitCode: 255, stderr: "dev@box.test: Permission denied (publickey,password)." };
const unreachable = { exitCode: 255, stderr: "Connection timed out" };

let dir: string;
let store: HostUplinkStore;
let now: number;
const instances: UplinkOrchestrator[] = [];
function reopen() { return new HostUplinkStore(dir, new HostBindingRegistry()); }

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "uplink-orchestrator-"));
  store = reopen();
  await store.saveSpace(space);
  now = Date.parse("2026-12-16T00:00:00Z");
});

afterEach(async () => {
  for (const instance of instances.splice(0)) instance.dispose();
  vi.useRealTimers();
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((complete) => { resolve = complete; });
  return { promise, resolve };
}

function fixture(overrides: Partial<UplinkOrchestratorOptions> = {}) {
  let epoch = 1, serial = 0;
  const helper = {
    health: vi.fn<UplinkHelper["health"]>(async () => ({ healthy: true, profile: "dev", helperEpoch: epoch })),
    restart: vi.fn(async () => { epoch++; }),
    setProxyConfig: vi.fn<UplinkHelper["setProxyConfig"]>(async () => {}),
    resolveLease: vi.fn<UplinkHelper["resolveLease"]>(async (b) => ({
      profile: "dev", generation: epoch, leaseId: String(++serial),
      localHostId: b.localHostId, bindingId: b.bindingId, bindingRevision: b.bindingRevision,
    })),
  };
  const closeDirectMaster = vi.fn(async () => {});
  const probe = vi.fn<NonNullable<UplinkOrchestratorOptions["runProbe"]>>(async () => unreachable);
  const config = vi.fn(async () => ({ exitCode: 0, stdout: "hostname box.test" }));
  const resolveProxy = vi.fn(async () => "PROXY office:8888; DIRECT");
  const options: UplinkOrchestratorOptions = {
    profile: "dev", helper, store, closeDirectMaster, healthIntervalMs: 0, now: () => now,
    resolvePaths: () => ({ binaryPath: "/a b/elo'u%plink", socketPath: "/tmp/so ck", controlDir: "/tmp/master" }),
    resolveProxy, runProbe: (args, signal) => args.includes("-G") ? config() : probe(args, signal),
    ...overrides,
  };
  const orchestrator = new UplinkOrchestrator(options);
  instances.push(orchestrator);
  return { helper, orchestrator, probe, config, resolveProxy, closeDirectMaster };
}

function installation() {
  const remote: UplinkInspection = {
    fingerprintConfirmed: true, homeFreeKiB: 10_000, homeExecutable: true, caAvailable: true,
    proxyEnv: ["HTTPS_PROXY"], persistence: "unknown", running: false,
  };
  const probe = vi.fn(async (capability: string) => capability !== "previewForward");
  const close = vi.fn(async () => {});
  const ssh = {
    inspect: vi.fn(async () => ({ ...remote })),
    resolveArtifact: vi.fn(async () => ({ version: "1.1.0", sha256, path: "/local/elo-uplink", bytes: 1024 })),
    stageAtomic: vi.fn(async () => { remote.version = "1.1.0"; return { sha256 }; }),
    persistIdentity: vi.fn(async () => {
      Object.assign(remote, relay, { noisePubKey: identity.noisePubKey });
      return { noisePubKey: identity.noisePubKey };
    }),
    issueJoinToken: vi.fn(async () => "temporary-ticket"),
    issueUpJoinToken: vi.fn(async () => ({ joinToken: "up", spaceId: "team", expiresAt: 42 })),
    register: vi.fn<UplinkOnboarding["register"]>(async () => { Object.assign(remote, identity); return identity; }),
    clientPublicKey: vi.fn(async () => "this-mac"),
    authorize: vi.fn<UplinkOnboarding["authorize"]>(async () => {}),
    startService: vi.fn<UplinkOnboarding["startService"]>(async () => {
      remote.persistence = "systemd-no-linger";
      remote.running = true;
      return remote.persistence;
    }),
    waitForActive: vi.fn(async () => {}),
    openVerification: vi.fn<UplinkOnboarding["openVerification"]>(async () => ({ sshLogin: true, probe, close })),
  } satisfies UplinkOnboarding;
  return { remote, ssh, probe, close };
}

describe("up verification", () => {
  const address = identity.uplinkHostId + ".uplink.elo.invalid";
  const linux = { ...host, address, sshPort: identity.sshLoopbackPort };
  const synthetic: HostBinding = {
    ...binding, boundTarget: { ...target, address, sshPort: linux.sshPort }, routePolicy: "uplink-only",
  };

  function directAdapter() {
    let current = linux;
    const key = "ssh-ed25519 " + Buffer.concat([
      Buffer.from("0000000b7373682d6564323535313900000020", "hex"), Buffer.alloc(32, 9),
    ]).toString("base64");
    return {
      getHost: async () => current,
      saveHost: vi.fn(async (next: HostRecord) => current = next),
      hostKeys: async () => [key], isLocalHost: (h: HostRecord) => h.address === "localhost",
      knownHostsPath: join(dir, "known_hosts"), invalidateHost: vi.fn(),
      closeHost: vi.fn(async () => {}), hostsChanged: vi.fn(async () => {}),
    };
  }

  it("attaches a LAN address and invalidates the old lease without changing the Uplink identity or port", async () => {
    const adapter = directAdapter();
    const { orchestrator, probe } = fixture({ directAddress: adapter });
    const old = await store.saveBinding(synthetic);
    const lease = await orchestrator.resolveTerminalRoute(linux);
    const handle = store.registry.createHandle(linux.id, "terminal", lease!.leaseId);
    const attached = await orchestrator.attachDirectAddress({ localHostId: linux.id, address: "dev.lan", sshPort: 2233 });
    expect(attached).toMatchObject({ ...identity, bindingId: old.bindingId, routePolicy: "auto",
      boundTarget: { address: "dev.lan", username: linux.username, sshPort: 2233 } });
    expect(attached.bindingRevision).toBeGreaterThan(old.bindingRevision);
    expect(store.registry.isHandleCurrent(handle)).toBe(false);
    await expect(reserveTerminalConnection(lease!, new AbortController().signal)).rejects.toThrow("invalidated");
    expect(adapter.invalidateHost).toHaveBeenCalledExactlyOnceWith(linux.id, old.bindingRevision);
    expect(adapter.closeHost).toHaveBeenCalledExactlyOnceWith(linux);
    expect(adapter.hostsChanged).toHaveBeenCalledOnce();
    expect(await readFile(adapter.knownHostsPath, "utf8")).toContain("[dev.lan]:2233 " + (await adapter.hostKeys())[0]);
    const saved = await adapter.getHost();
    expect(await reopen().resolveValidBinding(saved)).toEqual({ valid: true, binding: attached });
    probe.mockResolvedValueOnce({ exitCode: 0, stderr: "" });
    expect((await orchestrator.resolveRoute(saved))?.route).toBe("direct");
    now += 12_001;
    expect((await orchestrator.resolveRoute(saved))?.route).toBe("uplink");
    await expect(orchestrator.attachDirectAddress({ localHostId: linux.id, address: "elsewhere" })).rejects.toThrow(/synthetic/);
  });

  it("rejects synthetic, local, unsafe and conflicting direct targets and rolls back a failed binding write", async () => {
    const adapter = directAdapter();
    const { orchestrator } = fixture({ directAddress: adapter });
    const old = await store.saveBinding(synthetic);
    const attach = (address: string) => orchestrator.attachDirectAddress({ localHostId: linux.id, address });
    for (const address of ["localhost", linux.address, "x,y", "-o", "host *"]) await expect(attach(address)).rejects.toThrow();
    const existing = "lan.test ssh-ed25519 unrelated\n";
    await writeFile(adapter.knownHostsPath, existing);
    await expect(attach("lan.test")).rejects.toThrow(/Conflicting/);
    expect(await readFile(adapter.knownHostsPath, "utf8")).toBe(existing);
    expect(adapter.saveHost).not.toHaveBeenCalled();
    vi.spyOn(store, "saveBinding").mockRejectedValueOnce(new Error("Failed"));
    await expect(attach("192.168.1.4")).rejects.toThrow("Failed");
    expect(await adapter.getHost()).toEqual(linux);
    expect(await readFile(adapter.knownHostsPath, "utf8")).toBe(existing);
    expect(await store.getBinding(linux.id)).toEqual(old);
    expect(adapter.invalidateHost).not.toHaveBeenCalled();
  });

  it("advances only after control and cold login, then commits the actual capability report", async () => {
    const { ssh, probe, close } = installation();
    const { orchestrator } = fixture({ onboarding: ssh });
    const saved = await store.saveBinding(synthetic);
    const progress: string[] = [];
    ssh.waitForActive.mockImplementationOnce(async () => {
      expect((await store.getOperation("up"))?.stage).toBe("service-started");
      expect(progress).toEqual([]);
    });
    ssh.openVerification.mockImplementationOnce(async (context) => {
      expect(context.binding).toEqual(saved);
      expect((await store.getOperation("up"))?.stage).toBe("control-online");
      expect(progress).toEqual(["relay-online"]);
      return { sshLogin: true, probe, probePersistence: async () => "launchd" as const, close };
    });
    probe.mockImplementationOnce(async () => {
      expect(progress).toEqual(["relay-online", "ssh-ready"]);
      return true;
    });
    const stages: string[] = [];
    const save = store.saveOperation.bind(store);
    vi.spyOn(store, "saveOperation").mockImplementation(async (op, next) => {
      stages.push(op.stage);
      await save(op, next);
    });
    const report = await orchestrator.verifyUpHost(linux, saved, space, "up", async (stage) => {
      progress.push(stage);
    }, new AbortController().signal);
    expect(stages).toEqual(["service-started", "control-online", "ssh-verified", "committed"]);
    expect(report).toMatchObject({ controlOnline: true, sshLogin: true, previewForward: false, persistence: "launchd" });
    expect(report.warnings).toEqual([expect.stringContaining("AllowTcpForwarding")]);
    expect((await store.getBinding(host.id))?.capabilities).toEqual(report);
    expect(ssh.inspect).not.toHaveBeenCalled();
    expect(ssh.issueJoinToken).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledOnce();
  });

  it("never claims ssh-ready or ssh-verified on denied login, and never falls back to direct", async () => {
    const { ssh, probe, close } = installation();
    ssh.openVerification.mockResolvedValueOnce({ sshLogin: false, probe, close });
    const { orchestrator, probe: direct } = fixture({ onboarding: ssh });
    await expect(orchestrator.resolveRoute(linux)).rejects.toThrow(/uplink-only/);
    await store.saveBinding({ ...synthetic, routePolicy: "auto" });
    await expect(orchestrator.resolveRoute(linux)).rejects.toThrow(/uplink-only/);
    expect(direct).not.toHaveBeenCalled();
    const progress = vi.fn();
    const saved = await store.saveBinding(synthetic);
    const report = await orchestrator.verifyUpHost(linux, saved, space, "up", progress, new AbortController().signal);
    expect(progress).toHaveBeenCalledExactlyOnceWith("relay-online");
    expect(report.sshLogin).toBe(false);
    expect(probe).not.toHaveBeenCalled();
    expect((await store.getOperation("up"))?.stage).toBe("control-online");
  });

  it("will not recreate a removed binding if verification finishes late", async () => {
    const { ssh, probe } = installation();
    const { orchestrator } = fixture({ onboarding: ssh });
    const saved = await store.saveBinding(synthetic);
    probe.mockImplementationOnce(async () => {
      await store.removeBinding(host.id);
      return true;
    });
    await expect(orchestrator.verifyUpHost(linux, saved, space, "up", vi.fn(), new AbortController().signal))
      .rejects.toThrow(/Stale/);
    expect(await store.listBindings()).toEqual([]);
  });
});

describe("C3 onboarding", () => {
  const stages = [
    "preflight", "staged", "identity-persisted", "registered", "authorized",
    "service-started", "control-online", "ssh-verified", "committed",
  ] as const;
  it.each(stages)("reopens the real store after losing the %s acknowledgement", async (stop) => {
    const { ssh, probe, close } = installation();
    const save = store.saveOperation.bind(store);
    const written: string[] = [];
    vi.spyOn(store, "saveOperation").mockImplementation(async (op, b) => {
      await save(op, b);
      written.push(op.stage);
      if (op.stage === stop) throw new Error("interrupted");
    });
    const first = fixture({ onboarding: ssh }).orchestrator;
    await expect(first.enableHost(host)).rejects.toThrow("interrupted");
    first.dispose();
    expect(written).toEqual(stages.slice(0, stages.indexOf(stop) + 1));
    store = reopen();
    const before = await store.read();
    expect(before.bindings).toHaveLength(stop === "committed" ? 1 : 0);
    expect(before.operations[0].stage).toBe(stop);
    const second = fixture({ onboarding: ssh }).orchestrator;
    const result = await second.enableHost(host);
    expect(result.operationId).toBe(before.operations[0].operationId);
    const after = await reopen().read();
    expect(after.operations).toEqual([expect.objectContaining({ stage: "committed", operationId: result.operationId })]);
    expect(after.bindings).toEqual([result.binding]);
    expect(result.binding).toMatchObject({ ...identity, routePolicy: "auto", boundTarget: target });
    expect(result.capabilities).toMatchObject({
      checkedAt: new Date(now).toISOString(), sshLogin: true, controlOnline: true, remoteExec: true,
      interactiveTerminal: true, daemonSocketForward: true, previewForward: false,
      autopilotReverseForward: true, persistence: "systemd-no-linger",
    });
    expect(result.capabilities.warnings.join(" ")).toMatch(/AllowTcpForwarding.*no-linger/);
    expect(ssh.inspect).toHaveBeenCalledTimes(stop === "preflight" ? 1 : 2);
    for (const call of [ssh.stageAtomic, ssh.persistIdentity, ssh.register, ssh.authorize, ssh.startService]) {
      expect(call).toHaveBeenCalledOnce();
    }
    expect(ssh.persistIdentity).toHaveBeenCalledBefore(ssh.issueJoinToken);
    expect(ssh.waitForActive).toHaveBeenCalledBefore(ssh.openVerification);
    expect(probe).toHaveBeenCalledTimes(stop === "ssh-verified" ? 10 : 5);
    expect(close).toHaveBeenCalledTimes(stop === "ssh-verified" ? 2 : 1);
    expect(JSON.stringify(after)).not.toContain("temporary-ticket");
  });

  it.each([undefined, 2])("repairs a stopped committed service and persists fresh capabilities (roster %s)", async (rosterVersion) => {
    const { ssh, remote, probe } = installation();
    const { orchestrator } = fixture({ onboarding: ssh });
    const first = await orchestrator.enableHost(host);
    expect(first.capabilities.previewForward).toBe(false);
    expect((await orchestrator.enableHost(host)).operationId).toBe(first.operationId);
    remote.running = false;
    remote.rosterVersion = rosterVersion;
    now += 60_000;
    ssh.startService.mockImplementationOnce(async () => {
      remote.running = true;
      return "launchd";
    });
    probe.mockResolvedValue(true);
    const checkpoints = vi.spyOn(store, "saveOperation");
    const repaired = await orchestrator.enableHost(host);
    expect(repaired.operationId).not.toBe(first.operationId);
    expect(checkpoints.mock.calls.map(([op]) => op.stage)).toEqual(["preflight", ...stages.slice(4)]);
    expect(ssh.startService).toHaveBeenCalledTimes(2);
    expect(ssh.waitForActive).toHaveBeenCalledTimes(2);
    expect(ssh.openVerification).toHaveBeenCalledTimes(2);
    expect(ssh.register).toHaveBeenCalledOnce();
    expect(ssh.authorize).toHaveBeenCalledTimes(rosterVersion === undefined ? 2 : 1);
    expect(probe).toHaveBeenCalledTimes(10);
    expect(repaired.capabilities).toMatchObject({
      persistence: "launchd", warnings: [], previewForward: true, checkedAt: new Date(now).toISOString(),
    });
    expect(await reopen().getBinding(host.id)).toEqual({ ...first.binding, capabilities: repaired.capabilities });
    expect((await reopen().read()).operations.map((op) => [op.operationId, op.stage])).toEqual([
      [first.operationId, "committed"], [repaired.operationId, "committed"],
    ]);
  });

  it("treats a newly installed launchd service as persistent and keeps unrelated warnings", async () => {
    const { ssh } = installation();
    ssh.startService.mockResolvedValueOnce("launchd");
    const { capabilities } = await fixture({ onboarding: ssh }).orchestrator.enableHost(host);
    expect(ssh.startService).toHaveBeenCalledOnce();
    expect(capabilities.persistence).toBe("launchd");
    expect(capabilities.warnings.join(" ")).not.toContain("Service persistence");
    expect(capabilities.warnings).toEqual([expect.stringContaining("AllowTcpForwarding")]);
    expect((await reopen().getBinding(host.id))?.capabilities).toEqual(capabilities);
  });

  it("authorizes only this Mac on a ready same-Space instance and single-flights concurrent clicks", async () => {
    const { ssh, remote } = installation();
    Object.assign(remote, relay, identity, { running: true, persistence: "systemd-linger", version: "2.0.0" });
    const { orchestrator } = fixture({ onboarding: ssh });
    const save = vi.spyOn(store, "saveOperation");
    const [one, two] = await Promise.all([orchestrator.enableHost(host), orchestrator.enableHost(host)]);
    expect(one).toEqual(two);
    expect(save.mock.calls.map(([op]) => op.stage)).toEqual(["preflight", ...stages.slice(4)]);
    expect(ssh.authorize).toHaveBeenCalledExactlyOnceWith(expect.anything(), identity, "this-mac");
    for (const call of [ssh.resolveArtifact, ssh.stageAtomic, ssh.persistIdentity, ssh.issueJoinToken, ssh.register, ssh.startService]) {
      expect(call).not.toHaveBeenCalled();
    }
    expect(one.capabilities.persistence).toBe("systemd-linger");
  });

  it("renews only an expired ticket for the same persisted key and never downgrades", async () => {
    const { ssh, remote } = installation();
    remote.version = "1.10.0";
    ssh.register.mockRejectedValueOnce(new Error("JoinTokenExpired"));
    ssh.issueJoinToken.mockResolvedValueOnce("expired");
    await fixture({ onboarding: ssh }).orchestrator.enableHost(host);
    expect(ssh.stageAtomic).not.toHaveBeenCalled();
    expect(ssh.persistIdentity).toHaveBeenCalledOnce();
    expect(ssh.register.mock.calls.map(([, input]) => input)).toEqual(["expired", "temporary-ticket"].map((joinToken) =>
      ({ joinToken, noisePubKey: "pub", clientPub: "this-mac" })));
  });

  it("reconciles lost registration replies via inspect, without a new token or key", async () => {
    const { ssh, remote } = installation();
    ssh.register.mockImplementationOnce(async () => { Object.assign(remote, identity); throw new Error("lost reply"); });
    await expect(fixture({ onboarding: ssh }).orchestrator.enableHost(host)).rejects.toThrow("lost reply");
    expect((await store.read()).operations[0].stage).toBe("identity-persisted");
    await fixture({ onboarding: ssh, store: reopen() }).orchestrator.enableHost(host);
    expect(ssh.register).toHaveBeenCalledOnce();
    expect(ssh.issueJoinToken).toHaveBeenCalledOnce();
  });

  it("rejects another Space, unconfirmed fingerprints and a corrupted artifact before identity creation", async () => {
    const { ssh, remote } = installation();
    const { orchestrator } = fixture({ onboarding: ssh });
    remote.spaceId = "other";
    await expect(orchestrator.enableHost(host)).rejects.toThrow(/Space/);
    delete remote.spaceId;
    remote.fingerprintConfirmed = false;
    await expect(orchestrator.enableHost(host)).rejects.toThrow(/fingerprint/);
    remote.fingerprintConfirmed = true;
    ssh.stageAtomic.mockResolvedValueOnce({ sha256: "bad" });
    await expect(orchestrator.enableHost(host)).rejects.toThrow(/SHA-256/);
    expect(ssh.persistIdentity).not.toHaveBeenCalled();
    expect(ssh.issueJoinToken).not.toHaveBeenCalled();
  });

  it("does not commit a disconnected verification or authorize a changed identity on resume", async () => {
    const { ssh, remote, probe, close } = installation();
    probe.mockRejectedValueOnce(new Error("lost connection"));
    const { orchestrator } = fixture({ onboarding: ssh });
    await expect(orchestrator.enableHost(host)).rejects.toThrow(/lost connection/);
    expect(close).toHaveBeenCalledOnce();
    expect(await store.listBindings()).toEqual([]);
    remote.noisePubKey = "replacement";
    await expect(orchestrator.enableHost(host)).rejects.toThrow(/identity changed/);
    expect(ssh.register).toHaveBeenCalledOnce();
  });
});

describe("C6 routing", () => {
  beforeEach(async () => { await store.saveBinding(binding); });

  it("single-flights fresh credential-free probes and treats only target authentication as reachability", async () => {
    const { orchestrator, probe, config, helper } = fixture();
    const started = deferred<void>(), reply = deferred<typeof denied>();
    probe.mockImplementationOnce(async () => { started.resolve(); return reply.promise; });
    const requests = Array.from({ length: 12 }, () => orchestrator.resolveRoute(host));
    await started.promise;
    expect(orchestrator.getState(host.id).routeStatus).toBe("probing-direct");
    reply.resolve(denied);
    const results = await Promise.all(requests);
    expect(results.every((r) => r?.route === "direct")).toBe(true);
    expect(new Set(results.map((r) => r?.leaseId)).size).toBe(12);
    expect(config).toHaveBeenCalledOnce();
    expect(probe).toHaveBeenCalledOnce();
    const args = probe.mock.calls[0][0];
    expect(args).toEqual(expect.arrayContaining([
      "BatchMode=yes", "ControlMaster=no", "ControlPath=none", "PreferredAuthentications=none",
      "StrictHostKeyChecking=yes", "ConnectTimeout=3", "IdentityAgent=none", "2222", "box.test",
    ]));
    expect(args).not.toContain("-O");
    expect(args).not.toContain("-i");
    expect(args).not.toContain(host.authRef);
    expect(helper.resolveLease).not.toHaveBeenCalled();
    expect(orchestrator.getState(host.id).routeStatus).toBe("direct-ready");
    now += 12_001;
    probe.mockResolvedValueOnce({ exitCode: 255, stderr: "Permission denied" });
    expect((await orchestrator.resolveRoute(host))?.route).toBe("direct");
    now += 12_001;
    probe.mockResolvedValueOnce({ exitCode: 255, stderr: "ssh: connect to host box.test port 2222: Permission denied" });
    expect((await orchestrator.resolveRoute(host))?.route).toBe("uplink");
  });

  it("allows five seconds for ProxyJump and distinguishes a denied hop", async () => {
    const { orchestrator, probe, config } = fixture();
    config.mockResolvedValue({ exitCode: 0, stdout: "hostname box.test\nproxyjump bastion" });
    probe.mockResolvedValueOnce(denied);
    expect((await orchestrator.resolveRoute(host))?.route).toBe("direct");
    expect(probe.mock.calls[0][0]).toContain("ConnectTimeout=5");
    now += 12_001;
    probe.mockResolvedValueOnce({ exitCode: 255, stderr: "dev@bastion: Permission denied (publickey)." });
    expect((await orchestrator.resolveRoute(host))?.route).toBe("uplink");
    expect(orchestrator.getState(host.id).lastError).toMatch(/interactive/);
  });

  it("never retires a healthy master on failure, holds for 60s and requires two independent consecutive successes", async () => {
    const { orchestrator, probe, closeDirectMaster } = fixture();
    probe.mockResolvedValueOnce(denied);
    const resolve = () => orchestrator.resolveRoute(host);
    expect((await resolve())?.route).toBe("direct");
    now += 12_001;
    const pinned = await resolve();
    expect(pinned?.route).toBe("uplink");
    expect(closeDirectMaster).not.toHaveBeenCalled();
    probe.mockResolvedValue(denied);
    now += 59_999;
    expect((await resolve())?.route).toBe("uplink");
    expect(probe).toHaveBeenCalledTimes(2);
    now += 1;
    const together = await Promise.all([resolve(), resolve(), resolve()]);
    expect(together.every((lease) => lease?.route === "uplink")).toBe(true);
    expect(probe).toHaveBeenCalledTimes(3);
    now += 5_000;
    probe.mockResolvedValueOnce(unreachable);
    expect((await resolve())?.route).toBe("uplink");
    expect(probe).toHaveBeenCalledTimes(4);
    now += 119_999;
    expect((await resolve())?.route).toBe("uplink");
    expect(probe).toHaveBeenCalledTimes(4);
    now++;
    expect((await resolve())?.route).toBe("uplink");
    now += 5_000;
    expect((await resolve())?.route).toBe("uplink");
    const direct = await resolve();
    expect(direct?.route).toBe("direct");
    expect(pinned?.route).toBe("uplink");
    expect(direct?.bindingRevision).toBe(pinned?.bindingRevision);
    expect(closeDirectMaster).not.toHaveBeenCalled();
    for (const reason of ["io-failure", "heartbeat-timeout", "drained"] as const) {
      await orchestrator.onDirectMasterEnded(host, reason);
    }
    expect(closeDirectMaster).toHaveBeenCalledTimes(3);
  });

  it.each(["read", "mutation", "forward"])("switches a failed direct %s to the bound route and retires only its master", async (kind) => {
    const ssh = join(dir, "ssh");
    const log = join(dir, "argv");
    await writeFile(ssh, `#!/bin/sh
printf '%s\\n' "$*" >> "${log}"
case "$*" in
  *"-O exit"*) exit 0 ;;
  *ProxyCommand*) printf recovered; exit 0 ;;
  *"-O forward"*) echo "mux_client_request_forward: read from master failed: Broken pipe" >&2; exit 255 ;;
  *true*) exit 0 ;;
  *) echo "Connection reset by peer" >&2; exit 255 ;;
esac
`, { mode: 0o700 });
    let runner: KeychainSshRunner;
    const close = vi.fn((target: HostRecord) => runner.closeDirectMaster(target));
    const { orchestrator, probe } = fixture({
      now: Date.now, closeDirectMaster: close,
      resolvePaths: () => ({ binaryPath: "/test/helper", socketPath: "/test/socket", controlDir: "/tmp/test-elo-route" }),
    });
    probe.mockResolvedValue(denied);
    runner = new KeychainSshRunner({ acquireForHost: async () => ({ env: {}, dispose: async () => {} }) },
      ssh, join(dir, "direct-%C"), orchestrator.resolveRoute, orchestrator);
    const direct = (await orchestrator.resolveRoute(host))!;
    expect(direct.route).toBe("direct");
    if (kind === "forward") {
      const handle = await runner.acquireUnixForward(host, join(dir, "local.sock"), "/d.sock");
      expect(handle?.bindingId).toBe(binding.bindingId);
    } else if (kind === "read") {
      await expect(runner.run(host, ["tmux", "list-panes"], { retryableRead: true })).resolves.toMatchObject({ stdout: "recovered" });
    } else {
      await expect(runner.run(host, ["git", "commit"])).rejects.toMatchObject({ exitCode: 255 });
      expect((await orchestrator.resolveRoute(host))?.route).toBe("uplink");
    }
    expect(orchestrator.getState(host.id).activeRoute).toBe("uplink");
    expect(orchestrator.routeSignal(direct)?.aborted).toBe(true);
    expect(probe).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalledOnce();
    await close.mock.results[0].value;
    const calls = (await readFile(log, "utf8")).trim().split("\n");
    const match = kind === "forward" ? "-O forward" : kind === "read" ? "list-panes" : "commit";
    const attempts = calls.filter((line) => line.includes(match));
    expect(attempts).toHaveLength(kind === "mutation" ? 1 : 2);
    expect(attempts[0]).not.toContain("ProxyCommand");
    if (kind !== "mutation") expect(attempts[1]).toContain("ProxyCommand");
    expect(calls.filter((line) => line.includes("-O exit"))).toEqual([expect.stringContaining("direct-%C")]);
    await runner.closeAll();
  });

  it("serves sequential foreground requests during a blackholed recovery probe and caps backoff", async () => {
    const { orchestrator, probe } = fixture();
    const resolve = () => orchestrator.resolveRoute(host);
    await resolve();
    const blackhole = deferred<typeof unreachable>();
    probe.mockImplementationOnce(() => blackhole.promise);
    now += 60_000;
    for (let i = 0; i < 5; i++) expect((await resolve())?.route).toBe("uplink");
    expect(probe).toHaveBeenCalledTimes(2);
    blackhole.resolve(unreachable);
    await resolve();
    for (const delay of [120_000, 300_000, 300_000]) {
      const before = probe.mock.calls.length;
      now += delay - 1;
      await resolve();
      expect(probe).toHaveBeenCalledTimes(before);
      now++;
      await resolve();
      expect(probe).toHaveBeenCalledTimes(before + 1);
    }
    await orchestrator.onNetworkChanged();
    await resolve();
    expect(probe).toHaveBeenCalledTimes(6);
  });

  it("caches successful handshakes until a VPN change and ignores failure from a retired binding", async () => {
    const { orchestrator, probe, closeDirectMaster } = fixture();
    probe.mockResolvedValue(denied);
    const lease = (await orchestrator.resolveRoute(host))!;
    for (let i = 0; i < 4; i++) expect((await orchestrator.resolveRoute(host))?.route).toBe("direct");
    expect(probe).toHaveBeenCalledOnce();
    await orchestrator.onNetworkChanged();
    probe.mockResolvedValueOnce(unreachable);
    expect((await orchestrator.resolveRoute(host))?.route).toBe("uplink");
    expect(probe).toHaveBeenCalledTimes(2);
    expect(orchestrator.routeSignal(lease)?.aborted).toBe(true);
    await orchestrator.onDirectMasterEnded(host, "io-failure", lease);
    expect(closeDirectMaster).not.toHaveBeenCalled();
    await store.removeBinding(host.id);
    await store.saveBinding({ ...binding, bindingId: "new" });
    expect((await orchestrator.resolveRoute(host))?.route).toBe("direct");
    await orchestrator.onDirectMasterEnded(host, "heartbeat-timeout", lease);
    expect(closeDirectMaster).not.toHaveBeenCalled();
    expect(orchestrator.getState(host.id).activeRoute).toBe("direct");
  });

  it("breaks residency immediately when the Uplink itself goes down", async () => {
    const { orchestrator, probe } = fixture();
    await orchestrator.resolveRoute(host);
    orchestrator.onUplinkDisconnected(host.id);
    expect(orchestrator.getState(host.id).routeStatus).toBe("offline");
    probe.mockResolvedValue(denied);
    expect((await orchestrator.resolveRoute(host))?.route).toBe("direct");
    expect(probe).toHaveBeenCalledTimes(3); // initial failure, two independent recovery probes
  });

  it("moves incompatible forwards on policy edits without retiring the terminal binding", async () => {
    const { orchestrator, probe, closeDirectMaster } = fixture();
    probe.mockResolvedValue(denied);
    const direct = (await orchestrator.resolveRoute(host))!;
    expect(direct.route).toBe("direct");
    const terminal = store.registry.createHandle(host.id, "pty");
    const setPolicy = async (routePolicy: HostBinding["routePolicy"]) => {
      const saved = await store.saveBinding({ ...binding, routePolicy });
      orchestrator.onRoutePolicyChanged(saved);
      expect(saved.bindingRevision).toBe(binding.bindingRevision);
      expect(store.registry.isHandleCurrent(terminal)).toBe(true);
    };
    await setPolicy("uplink-only");
    expect(orchestrator.routeSignal(direct)?.aborted).toBe(true);
    expect(orchestrator.getState(host.id)).toMatchObject({
      activeRoute: "none", routePolicy: "uplink-only", routeStatus: "connecting-uplink",
    });
    const uplink = (await orchestrator.resolveRoute(host))!;
    expect(uplink.route).toBe("uplink");
    await setPolicy("auto");
    await setPolicy("uplink-only");
    expect(orchestrator.routeSignal(uplink)?.aborted).toBe(false);
    expect(orchestrator.getState(host.id)).toMatchObject({ activeRoute: "uplink", routeStatus: "uplink-ready" });
    await setPolicy("ssh-only");
    expect(orchestrator.routeSignal(uplink)?.aborted).toBe(true);
    expect((await orchestrator.resolveRoute(host))?.route).toBe("direct");
    expect(orchestrator.getState(host.id)).toMatchObject({ activeRoute: "direct", routePolicy: "ssh-only" });
    expect(probe).toHaveBeenCalledOnce();
    expect(closeDirectMaster).not.toHaveBeenCalled();
  });

  it("cancels a pending direct probe immediately on policy change, even when the probe ignores abort", async () => {
    const { orchestrator, probe } = fixture();
    const started = deferred<void>(), reply = deferred<typeof denied>();
    probe.mockImplementationOnce(() => { started.resolve(); return reply.promise; });
    const stale = expect(orchestrator.resolveRoute(host)).rejects.toThrow("policy changed");
    await started.promise;
    orchestrator.onRoutePolicyChanged(await store.saveBinding({ ...binding, routePolicy: "uplink-only" }));
    await stale;
    expect((await orchestrator.resolveRoute(host))?.route).toBe("uplink");
    reply.resolve(denied);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(orchestrator.getState(host.id)).toMatchObject({ routePolicy: "uplink-only", activeRoute: "uplink" });
  });

  it("will not issue a direct lease if the policy changed while probing", async () => {
    const { orchestrator, probe } = fixture();
    const started = deferred<void>(), reply = deferred<typeof denied>();
    probe.mockImplementationOnce(() => { started.resolve(); return reply.promise; });
    const route = orchestrator.resolveRoute(host);
    await started.promise;
    await store.saveBinding({ ...binding, routePolicy: "uplink-only" });
    reply.resolve(denied);
    await expect(route).rejects.toThrow(/Stale/);
    expect((await orchestrator.resolveRoute(host))?.route).toBe("uplink");
    expect(probe).toHaveBeenCalledOnce();
  });

  it("returns all cold permits on epoch cancellation even when the old RPCs never settle", async () => {
    const { orchestrator, helper } = fixture();
    const full = deferred<void>();
    const resolve = helper.resolveLease.getMockImplementation()!;
    helper.resolveLease.mockImplementation(() => {
      if (helper.resolveLease.mock.calls.length === 4) full.resolve();
      return new Promise<never>(() => {});
    });
    const requests = Promise.allSettled(Array.from({ length: 6 }, () => orchestrator.resolveRoute(host)));
    await full.promise;
    await orchestrator.onNetworkChanged();
    expect((await requests).every((r) => r.status === "rejected")).toBe(true);
    helper.resolveLease.mockImplementation(resolve);
    expect((await orchestrator.resolveRoute(host))?.route).toBe("uplink");
  });

  it("aborts stale probes even if the child ignores cancellation, re-evaluates PAC and honors bypass on wake", async () => {
    const { orchestrator, probe, helper, resolveProxy } = fixture();
    const old = deferred<typeof denied>(), started = deferred<AbortSignal>();
    probe.mockImplementationOnce(async (_, s) => { started.resolve(s); return old.promise; });
    const resolution = orchestrator.resolveRoute(host);
    const signal = await started.promise;
    const rejected = expect(resolution).rejects.toThrow("Network changed");
    await orchestrator.onNetworkChanged();
    expect(signal.aborted).toBe(true);
    await rejected;
    expect(orchestrator.networkEpoch).toBe(1);
    expect(resolveProxy).toHaveBeenCalledWith(space.relayUrl);
    expect(helper.setProxyConfig.mock.calls[0][0]).toEqual({
      proxyCandidates: ["PROXY office:8888", "DIRECT"], bypassSystemProxy: false,
    });
    expect((await orchestrator.resolveRoute(host))?.route).toBe("uplink");
    old.resolve(denied);
    await Promise.resolve();
    expect(orchestrator.getState(host.id).routeStatus).toBe("uplink-ready");
    await store.saveSpace({ ...space, bypassSystemProxy: true });
    await orchestrator.onWake();
    expect(orchestrator.networkEpoch).toBe(2);
    expect(helper.setProxyConfig.mock.calls[1][0]).toEqual({ proxyCandidates: ["DIRECT"], bypassSystemProxy: true });
    expect(resolveProxy).toHaveBeenCalledOnce();
  });

  it("pins identity and generation, quotes paths and spends one shared cold deadline including terminal waits", async () => {
    const { orchestrator, probe } = fixture({ coldTimeoutMs: 90_000 });
    probe.mockImplementationOnce(async () => { now += 2_500; return unreachable; });
    const start = now;
    const lease = (await orchestrator.resolveRoute(host))!;
    expect(lease).toMatchObject({
      ...{ bindingRevision: binding.bindingRevision, bindingId: binding.bindingId }, generation: 1, route: "uplink",
      disableMosh: true, sshEnvOverrides: { SHELL: "/bin/sh" }, connectDeadlineMs: start + 45_000,
    });
    expect(lease.controlPath).toMatch(/^\/tmp\/master\/[a-f0-9]{12}$/u);
    expect(lease.sshPrefixArgs).toEqual([
      "-o", `ProxyCommand='/a b/elo'"'"'u%%plink' proxy --socket '/tmp/so ck' --host '${identity.uplinkHostId}' --deadline-ms 42500`,
      "-o", "StrictHostKeyChecking=yes", "-o", `ControlPath=${lease.controlPath}`, "-o", "ConnectTimeout=43",
    ]);
    for (const value of [lease, lease.sshEnvOverrides, lease.sshPrefixArgs]) expect(Object.isFrozen(value)).toBe(true);
    const terminal = (await orchestrator.resolveTerminalRoute(host))!;
    expect(terminal.sshPrefixArgs[5]).toBe("ControlPath=none");
    now += 5_000;
    const reserved = await reserveTerminalConnection(terminal, new AbortController().signal);
    expect(reserved.lease.sshPrefixArgs[1]).toContain("--deadline-ms 40000");
    expect(reserved.lease.sshPrefixArgs[7]).toBe("ConnectTimeout=40");
    reserved.release();
    now += 41_000;
    await expect(reserveTerminalConnection(terminal, new AbortController().signal)).rejects.toThrow(/deadline/);
  });

  it("limits cold starts to four per host without blocking another host", async () => {
    const { orchestrator, helper } = fixture();
    const other = { ...host, id: "other" };
    await store.saveBinding({ ...binding, localHostId: other.id, bindingId: "other-binding" });
    const resolve = helper.resolveLease.getMockImplementation()!;
    const release = deferred<void>(), full = deferred<void>();
    let count = 0, peak = 0;
    helper.resolveLease.mockImplementation(async (...args) => {
      if (args[0].localHostId === host.id) {
        peak = Math.max(peak, ++count);
        if (count === 4) full.resolve();
        await release.promise;
        count--;
      }
      return resolve(...args);
    });
    const batch = Promise.all(Array.from({ length: 9 }, () => orchestrator.resolveRoute(host)));
    await full.promise;
    expect((await orchestrator.resolveRoute(other))?.localHostId).toBe(other.id);
    release.resolve();
    const leases = await batch;
    expect(peak).toBe(4);
    expect(new Set(leases.map((l) => l?.leaseId)).size).toBe(9);
  });

  it("does not probe unbound, ssh-only or uplink-only hosts or fall through an invalid binding", async () => {
    const { orchestrator, probe } = fixture();
    expect(await orchestrator.resolveRoute({ ...host, id: "unbound" })).toBeUndefined();
    await store.saveBinding({ ...binding, routePolicy: "ssh-only" });
    expect((await orchestrator.resolveRoute(host))?.route).toBe("direct");
    await store.saveBinding({ ...binding, routePolicy: "uplink-only" });
    expect((await orchestrator.resolveRoute(host))?.route).toBe("uplink");
    for (const change of [{ username: "other" }, { address: "other" }, { sshPort: 22 }]) {
      await expect(orchestrator.resolveRoute({ ...host, ...change })).rejects.toThrow(/target changed/);
      expect(orchestrator.getState(host.id).routeStatus).toBe("blocked");
    }
    expect(probe).not.toHaveBeenCalled();
  });

  it("refuses stale helper identities and cancels a lease in flight on rebinding", async () => {
    const { orchestrator, helper } = fixture();
    const original = helper.resolveLease.getMockImplementation()!;
    helper.resolveLease.mockImplementationOnce(async (...args) => ({ ...await original(...args), bindingId: "foreign" }));
    await expect(orchestrator.resolveRoute(host)).rejects.toThrow(/Stale/);
    const started = deferred<void>(), release = deferred<void>();
    helper.resolveLease.mockImplementationOnce(async (...args) => { started.resolve(); await release.promise; return original(...args); });
    const pending = orchestrator.resolveRoute(host);
    await started.promise;
    expect(orchestrator.getState(host.id).routeStatus).toBe("connecting-uplink");
    const rejected = expect(pending).rejects.toThrow(/invalidated/);
    await store.saveBinding({ ...binding, bindingId: "new" });
    await rejected;
    release.resolve();
    expect((await orchestrator.resolveRoute(host))?.bindingId).toBe("new");
  });
});

describe("helper, Keychain and pending work", () => {
  beforeEach(async () => { await store.saveBinding({ ...binding, routePolicy: "uplink-only" }); });

  it("restarts after consecutive RPC hangs, handshakes again and invalidates only the old generation", async () => {
    vi.useFakeTimers();
    const { orchestrator, helper } = fixture({ healthIntervalMs: 100, healthTimeoutMs: 20 });
    await orchestrator.checkHelperHealth();
    const first = (await orchestrator.resolveRoute(host))!;
    expect(orchestrator.helperEpoch).toBe(1);
    const hang = () => new Promise<never>(() => {});
    helper.health.mockImplementationOnce(hang);
    await vi.advanceTimersByTimeAsync(125);
    expect(helper.restart).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(80); // successful probe resets the counter
    helper.health.mockImplementationOnce(hang).mockImplementationOnce(hang);
    await vi.advanceTimersByTimeAsync(120);
    expect(helper.restart).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(100);
    await orchestrator.checkHelperHealth();
    expect(helper.restart).toHaveBeenCalledOnce();
    expect(orchestrator.helperEpoch).toBe(2);
    expect(helper.setProxyConfig).toHaveBeenCalledOnce();
    await expect(reserveTerminalConnection(first, new AbortController().signal)).rejects.toThrow(/disconnected/);
    const second = (await orchestrator.resolveRoute(host))!;
    expect(second.generation).toBe(2);
    expect(second.controlPath).not.toBe(first.controlPath);
    orchestrator.dispose();
    const count = helper.health.mock.calls.length;
    await vi.advanceTimersByTimeAsync(500);
    expect(helper.health).toHaveBeenCalledTimes(count);
  });

  it.each([
    ["CredentialMissing", "missing"], ["InteractionRequired", "interaction-required"],
  ])("keeps %s separate from temporary lock and never rebuilds credentials", async (code, state) => {
    const { orchestrator, helper } = fixture();
    helper.resolveLease.mockRejectedValueOnce({ code });
    const run = vi.fn(async () => 1);
    await expect(orchestrator.runBackground("job", host, run)).rejects.toEqual({ code });
    expect(orchestrator.getState(host.id)).toMatchObject({ credentialState: state, routeStatus: "blocked" });
    expect(helper.restart).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
    expect(credentialState({ code: -25308 })).toBe("locked");
    expect(credentialState({ code: -25300 })).toBe("missing");
  });

  it("queues a locked job once before dispatch, never replays a command with unknown outcome", async () => {
    const { orchestrator, helper } = fixture();
    helper.resolveLease.mockRejectedValueOnce(new Error("CredentialLocked"));
    const run = vi.fn(async () => { throw new Error("OutcomeUnknown"); });
    const job = orchestrator.runBackground("job", host, run);
    expect(orchestrator.runBackground("job", host, run)).toBe(job);
    await vi.waitFor(() => expect(orchestrator.getState(host.id).credentialState).toBe("locked"));
    expect(run).not.toHaveBeenCalled();
    expect(helper.resolveLease).toHaveBeenCalledOnce();
    const result = expect(job).rejects.toThrow("OutcomeUnknown");
    await orchestrator.onCredentialsAvailable();
    await result;
    await orchestrator.onCredentialsAvailable();
    expect(run).toHaveBeenCalledOnce();
  });

  it("never dispatches a paused command to a replacement binding", async () => {
    const { orchestrator, helper } = fixture();
    helper.resolveLease.mockRejectedValueOnce(new Error("CredentialLocked"));
    const run = vi.fn(async () => "done");
    const job = orchestrator.runBackground("scheduled", host, run);
    await vi.waitFor(() => expect(orchestrator.getState(host.id).credentialState).toBe("locked"));
    await store.saveBinding({ ...binding, bindingId: "replacement" });
    const result = expect(job).rejects.toThrow(/changed while paused/);
    await orchestrator.onCredentialsAvailable();
    await result;
    expect(run).not.toHaveBeenCalled();
  });

  const revoke: PendingUplinkOp = {
    ...relay, opId: "revoke-1", opType: "revoke-remote-client", localHostId: host.id, targetId: identity.uplinkHostId,
    bindingRevision: binding.bindingRevision, status: "pending", retryCount: 0, createdAt: "", updatedAt: "",
  };

  it("persists offline revocation after deletion, pauses on lock, then retries once on unlock", async () => {
    await store.enqueuePendingOp(revoke);
    await store.removeBinding(host.id);
    const apply = vi.fn(async () => {}).mockRejectedValueOnce(new Error("offline"))
      .mockRejectedValueOnce(new Error("CredentialLocked"));
    const { orchestrator } = fixture({ executePendingOp: apply });
    await Promise.all([orchestrator.processPendingOps(), orchestrator.processPendingOps()]);
    expect(apply).toHaveBeenCalledOnce();
    expect((await reopen().listPendingOps())[0]).toMatchObject({ status: "failed", retryCount: 1 });
    await orchestrator.processPendingOps();
    await orchestrator.processPendingOps();
    expect(apply).toHaveBeenCalledTimes(2);
    expect((await reopen().listPendingOps())[0]).toMatchObject({ status: "pending", retryCount: 1 });
    await orchestrator.onCredentialsAvailable();
    expect(apply).toHaveBeenCalledTimes(3);
    expect(await reopen().listPendingOps()).toEqual([]);
  });

  it("skips stale revisions and reconciles unknown outcomes without issuing duplicate mutations", async () => {
    await store.enqueuePendingOp(revoke);
    await store.saveBinding({ ...binding, bindingId: "changed" });
    await store.enqueuePendingOp({
      ...revoke, opId: "lost", opType: "revoke-client", targetId: "mac", localHostId: undefined, bindingRevision: undefined,
    });
    const apply = vi.fn(async () => { throw new Error("OutcomeUnknown"); });
    const reconcile = vi.fn<NonNullable<UplinkOrchestratorOptions["reconcilePendingOp"]>>()
      .mockResolvedValueOnce("unknown").mockResolvedValueOnce("completed");
    const { orchestrator } = fixture({ executePendingOp: apply, reconcilePendingOp: reconcile });
    await orchestrator.processPendingOps();
    await orchestrator.processPendingOps();
    await orchestrator.processPendingOps();
    expect(apply).toHaveBeenCalledOnce();
    expect(reconcile).toHaveBeenCalledTimes(2);
    expect(await store.listPendingOps()).toEqual([revoke]);
  });
});
