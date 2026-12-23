import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HostRecord } from "../../shared/contracts";
import { HostBindingRegistry } from "../hosts/host-binding";
import type { RemoteCommandRunner, RemoteProcessSpawner } from "../providers/ccmux/ssh-runner";
import { EmbeddedCodeServerManager } from "./EmbeddedCodeServerManager";
import type { SshPortForwardManager } from "./SshPortForwardManager";

const io = vi.hoisted(() => ({
  spawn: vi.fn(),
  access: vi.fn(),
  mkdir: vi.fn(),
  writeFile: vi.fn(),
  get: vi.fn(),
  allocate: vi.fn(),
}));

vi.mock("node:child_process", () => ({ spawn: io.spawn }));
vi.mock("node:fs/promises", () => ({
  access: io.access, mkdir: io.mkdir, writeFile: io.writeFile,
}));
vi.mock("node:http", () => ({ default: { get: io.get } }));
vi.mock("./SshPortForwardManager", () => ({ allocateLocalLoopbackPort: io.allocate }));

const host: HostRecord = {
  id: "dev-box", displayName: "Dev Box", address: "dev.example.test", username: "dev",
  sshPort: 22, authKind: "ssh-agent", preferredTransport: "ssh", createdAt: "", updatedAt: "",
};
const local = { host: undefined, hostId: "local", isLocal: true };
const remote = { host, hostId: host.id, isLocal: false, folderPath: "/repo/my files" };

function childProcess() {
  return Object.assign(new EventEmitter(), {
    exitCode: null as number | null,
    kill: vi.fn(),
    stdout: { resume: vi.fn() },
    stderr: { resume: vi.fn() },
  });
}

function probeRequest() {
  return Object.assign(new EventEmitter(), { destroy: vi.fn() });
}

function setup(acceptServerLicenseTerms?: boolean) {
  const bindingRegistry = new HostBindingRegistry();
  const run = vi.fn<RemoteCommandRunner["run"]>();
  const spawnStream = vi.fn<RemoteProcessSpawner["spawnStream"]>();
  const handle = bindingRegistry.createHandle(host.id, "forward-1", "lease-1");
  const acquireForward = vi.fn().mockResolvedValue({ localPort: 17400, handle });
  const release = vi.fn();
  const manager = new EmbeddedCodeServerManager({
    dataDirectory: "/app-data",
    acceptServerLicenseTerms,
    runner: { run },
    spawner: { spawnStream },
    bindingRegistry,
    tunnels: { acquireForward, release } as unknown as SshPortForwardManager,
  });
  return { manager, run, spawnStream, acquireForward, release, handle, bindingRegistry };
}

function reply(stdout: string) {
  return { stdout, stderr: "", exitCode: 0 };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

const engines = [
  ["code-serve-web", "/usr/local/bin/code", "serve-web"],
  ["openvscode-server", "/usr/local/bin/openvscode-server", "--telemetry-level"],
] as const;

beforeEach(() => {
  vi.resetAllMocks();
  vi.useFakeTimers();
  io.allocate.mockResolvedValue(17300);
  io.mkdir.mockResolvedValue(undefined);
  io.writeFile.mockResolvedValue(undefined);
  io.get.mockImplementation((_options, onResponse) => {
    const request = probeRequest();
    queueMicrotask(() => onResponse({ resume: vi.fn() }));
    return request;
  });
});

afterEach(() => vi.useRealTimers());

describe("local embedded code server", () => {
  it.each([
    ["/usr/local/bin/code-server", "token-authenticated backend"],
    ["/usr/local/bin/code", "Review and accept the Microsoft VS Code Server license terms"],
  ])("rejects %s by default before allocating a port or spawning", async (command, message) => {
    const { manager } = setup();
    io.access.mockImplementation(async (path: string) => {
      if (path !== command) throw new Error("ENOENT");
    });
    await expect(manager.ensure(local)).rejects.toThrow(message);
    expect(io.allocate).not.toHaveBeenCalled();
    expect(io.spawn).not.toHaveBeenCalled();
  });

  it.each(engines)("launches %s, writes settings and reuses the server across folders", async (engine, command, flag) => {
    const { manager } = setup(engine === "code-serve-web");
    const child = childProcess();
    io.access.mockImplementation(async (path: string) => {
      if (path !== command) throw new Error("ENOENT");
    });
    io.spawn.mockReturnValue(child);
    io.writeFile.mockRejectedValueOnce(new Error("Readonly settings file"));
    const first = manager.ensure({ ...local, folderPath: "/repo/my files", theme: "light" });
    const second = manager.ensure({ ...local, folderPath: "/other" });
    const [a, b] = await Promise.all([first, second]);

    expect(a).toMatchObject({ engine, isRemote: false, localPort: 17300, baseUrl: "http://127.0.0.1:17300/" });
    expect(b.baseUrl).toBe(a.baseUrl);
    expect(new URL(a.url).searchParams.get("folder")).toBe("/repo/my files");
    expect(new URL(b.url).searchParams.get("folder")).toBe("/other");
    const args = io.spawn.mock.calls[0][1];
    expect(io.spawn).toHaveBeenCalledExactlyOnceWith(command, expect.arrayContaining([flag]), expect.objectContaining({
      env: expect.objectContaining({ VSCODE_CLI_DATA_DIR: "/app-data/surface-code-cli/local-v2" }),
    }));
    const token = new URL(a.url).searchParams.get("tkn");
    expect(token).toMatch(/^[a-f0-9]{32}$/u);
    expect(args).toEqual(expect.arrayContaining(["--connection-token", token, "--port", "17300"]));
    expect(args.includes("--accept-server-license-terms")).toBe(engine === "code-serve-web");
    if (engine === "code-serve-web") expect(args).toEqual(expect.arrayContaining(["--default-folder", "/repo/my files"]));

    expect(io.writeFile).toHaveBeenCalledWith("/app-data/surface-code-data/local-v2/data/User/settings.json",
      expect.stringContaining('"workbench.colorTheme": "Default Light Modern"'), "utf8");
    expect(child.stdout.resume).toHaveBeenCalledOnce();
    expect(child.stderr.resume).toHaveBeenCalledOnce();
    expect(new URL((await manager.ensure({ ...local, folderPath: "relative" })).url).search).not.toContain("folder=");
    expect(io.spawn).toHaveBeenCalledOnce();
    manager.stop(local.hostId);
    manager.stop(local.hostId);
    expect(child.kill).toHaveBeenCalledExactlyOnceWith("SIGTERM");
  });

  it("clears failed detection and reports a settings directory error before spawning", async () => {
    const { manager } = setup();
    io.access.mockRejectedValue(new Error("ENOENT"));
    await expect(manager.ensure(local)).rejects.toThrow("未在本机找到");
    expect(io.allocate).not.toHaveBeenCalled();

    io.access.mockResolvedValue(undefined);
    io.mkdir.mockRejectedValueOnce(new Error("EACCES"));
    await expect(manager.ensure(local)).rejects.toThrow("EACCES");
    expect(io.spawn).not.toHaveBeenCalled();
    io.spawn.mockReturnValue(childProcess());
    await expect(manager.ensure(local)).resolves.toMatchObject({ engine: "openvscode-server" });
    expect(io.writeFile).toHaveBeenCalledWith(expect.any(String),
      expect.stringContaining('"workbench.colorTheme": "Default Dark Modern"'), "utf8");
    manager.dispose();
  });

  it("retries HTTP after a timed-out request, then evicts an exited server", async () => {
    const { manager } = setup();
    const child = childProcess();
    const replacement = childProcess();
    const request = probeRequest();
    const ready = { resume: vi.fn() };
    io.get.mockReturnValueOnce(request).mockImplementationOnce((_options, onResponse) => {
      queueMicrotask(() => onResponse(ready));
      return probeRequest();
    });
    io.spawn.mockReturnValueOnce(child).mockReturnValueOnce(replacement);
    const starting = manager.ensure(local);
    await vi.advanceTimersByTimeAsync(0);
    request.emit("timeout");
    expect(request.destroy).toHaveBeenCalledOnce();
    request.emit("error", new Error("ECONNRESET"));
    await vi.advanceTimersByTimeAsync(219);
    expect(io.get).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    await expect(starting).resolves.toMatchObject({ localPort: 17300 });
    expect(ready.resume).toHaveBeenCalledOnce();
    expect(child.listenerCount("error")).toBe(0);
    expect(vi.getTimerCount()).toBe(1); // Only the idle deadline remains.

    child.exitCode = 1;
    child.emit("exit", 1);
    expect(vi.getTimerCount()).toBe(0);
    io.allocate.mockResolvedValueOnce(17301);
    await expect(manager.ensure(local)).resolves.toMatchObject({ localPort: 17301 });
    manager.dispose();
    expect(child.kill).not.toHaveBeenCalled();
    expect(replacement.kill).toHaveBeenCalledExactlyOnceWith("SIGTERM");
  });

  it("terminates a child after the HTTP readiness deadline and allows a new attempt", async () => {
    const { manager } = setup();
    const child = childProcess();
    io.spawn.mockReturnValueOnce(child).mockReturnValueOnce(childProcess());
    const defaultProbe = io.get.getMockImplementation()!;
    io.get.mockImplementation(() => {
      const request = probeRequest();
      queueMicrotask(() => request.emit("error", new Error("ECONNREFUSED")));
      return request;
    });
    const rejected = expect(manager.ensure(local)).rejects.toThrow("Timed out waiting for embedded VS Code server on 127.0.0.1:17300");
    await vi.advanceTimersByTimeAsync(16_100);
    await rejected;
    expect(child.kill).toHaveBeenCalledExactlyOnceWith("SIGTERM");
    expect(child.listenerCount("exit")).toBe(0);
    expect(child.listenerCount("error")).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    io.get.mockImplementation(defaultProbe);
    await expect(manager.ensure(local)).resolves.toMatchObject({ localPort: 17300 });
    manager.dispose();
  });

  it("stops a shared HTTP startup immediately and can restart the same host", async () => {
    const { manager } = setup();
    const child = childProcess();
    const replacement = childProcess();
    const request = probeRequest();
    io.access.mockResolvedValue(undefined);
    io.spawn.mockReturnValueOnce(child).mockReturnValueOnce(replacement);
    io.get.mockReturnValueOnce(request);

    const stopped = expect(manager.ensure(local)).rejects.toThrow("startup stopped for local");
    const joined = expect(manager.ensure(local)).rejects.toThrow("startup stopped for local");
    await vi.advanceTimersByTimeAsync(0);
    expect(io.get).toHaveBeenCalledOnce();

    manager.stop(local.hostId);
    expect(request.destroy).toHaveBeenCalledOnce();
    expect(child.kill).toHaveBeenCalledExactlyOnceWith("SIGTERM");
    expect(manager["servers"].size).toBe(0);
    request.emit("error", new Error("ECONNRESET"));
    expect(vi.getTimerCount()).toBe(0);

    io.allocate.mockResolvedValueOnce(17301);
    const restarted = manager.ensure(local);
    await Promise.all([stopped, joined]);
    await expect(restarted).resolves.toMatchObject({ localPort: 17301 });
    expect(io.spawn).toHaveBeenCalledTimes(2);
    manager.dispose();
    expect(replacement.kill).toHaveBeenCalledExactlyOnceWith("SIGTERM");
  });

  it("does not publish a server stopped just after an HTTP response", async () => {
    const { manager } = setup();
    const child = childProcess();
    io.access.mockResolvedValue(undefined);
    io.spawn.mockReturnValue(child);
    io.get.mockImplementationOnce(() => probeRequest());
    const rejected = expect(manager.ensure(local)).rejects.toThrow("startup stopped for local");
    await vi.advanceTimersByTimeAsync(0);
    expect(io.get).toHaveBeenCalledOnce();

    io.get.mock.calls[0][1]({ resume: vi.fn() });
    manager.stop(local.hostId);
    await rejected;
    await vi.advanceTimersByTimeAsync(0);
    expect(child.kill).toHaveBeenCalledExactlyOnceWith("SIGTERM");
    expect(manager["servers"].size).toBe(0);
  });
});

describe("remote embedded code server", () => {
  it("releases only the old lease when A's tunnel resolves after B's editor is ready", async () => {
    const { manager, run, spawnStream, acquireForward, release, handle, bindingRegistry } = setup();
    const a = childProcess();
    const b = childProcess();
    for (const child of [a, b]) {
      run.mockResolvedValueOnce(reply("openvscode-server\t/bin/code")).mockResolvedValueOnce(reply("18421"));
      spawnStream.mockResolvedValueOnce(child as unknown as ChildProcessWithoutNullStreams);
    }
    const late = deferred<{ localPort: number; handle: typeof handle }>();
    acquireForward.mockReturnValueOnce(late.promise);
    const rejected = expect(manager.ensure(remote)).rejects.toThrow("startup stopped");
    await vi.advanceTimersByTimeAsync(0);
    expect(acquireForward).toHaveBeenCalledOnce();
    bindingRegistry.bumpRevision(host.id);
    const current = bindingRegistry.createHandle(host.id, "forward-2", "lease-2");
    acquireForward.mockResolvedValueOnce({ localPort: 32124, handle: current });
    const next = { ...remote, host: { ...host, address: "b.example" } };
    const result = await manager.ensure(next);
    expect(result.localPort).toBe(32124);
    await rejected;
    late.resolve({ localPort: 32123, handle });
    await vi.advanceTimersByTimeAsync(0);
    expect(release).toHaveBeenCalledExactlyOnceWith(host.id, 18421, handle);
    expect(a.kill).toHaveBeenCalledExactlyOnceWith("SIGTERM");
    expect(b.kill).not.toHaveBeenCalled();
    expect(await manager.ensure(next)).toEqual(result);
    expect(io.get).toHaveBeenCalledOnce();
    manager.invalidateHost(host.id);
    expect(release).toHaveBeenLastCalledWith(host.id, 18421, current);
    expect(b.kill).toHaveBeenCalledExactlyOnceWith("SIGTERM");
    manager.dispose();
  });

  it("evicts a running editor on a registry bump even when the SSH target stays the same", async () => {
    const { manager, run, spawnStream, acquireForward, bindingRegistry } = setup();
    const a = childProcess();
    const b = childProcess();
    for (const child of [a, b]) {
      run.mockResolvedValueOnce(reply("openvscode-server\t/bin/code")).mockResolvedValueOnce(reply("18421"));
      spawnStream.mockResolvedValueOnce(child as unknown as ChildProcessWithoutNullStreams);
    }
    const first = await manager.ensure(remote);
    bindingRegistry.bumpRevision(host.id);
    expect(a.kill).toHaveBeenCalledExactlyOnceWith("SIGTERM");
    acquireForward.mockResolvedValueOnce({
      localPort: 32124, handle: bindingRegistry.createHandle(host.id, "forward-2", "lease-2"),
    });
    const second = await manager.ensure(remote);
    expect(second.url).not.toEqual(first.url);
    manager.stop(host.id, first.handle);
    expect(b.kill).not.toHaveBeenCalled();
    manager.dispose();
  });

  it.each([
    ["code-server", "token-authenticated backend"],
    ["code-serve-web", "Review and accept the Microsoft VS Code Server license terms"],
  ])("rejects %s by default before allocating a remote port, spawning or tunneling", async (engine, message) => {
    const { manager, run, spawnStream, acquireForward } = setup();
    run.mockResolvedValueOnce(reply(`${engine}\t/usr/bin/code`));
    await expect(manager.ensure(remote)).rejects.toThrow(message);
    expect(run).toHaveBeenCalledOnce();
    expect(spawnStream).not.toHaveBeenCalled();
    expect(acquireForward).not.toHaveBeenCalled();
  });

  it.each(engines)("launches %s behind one tunnel and releases it exactly once", async (engine, command, flag) => {
    const { manager, run, spawnStream, acquireForward, release, handle } = setup(engine === "code-serve-web");
    const child = childProcess();
    run.mockResolvedValueOnce(reply(`${engine}\t${command}\n`)).mockResolvedValueOnce(reply(" 18421\n"));
    spawnStream.mockResolvedValue(child as unknown as ChildProcessWithoutNullStreams);
    const result = await manager.ensure(remote);
    expect(result).toMatchObject({ engine, hostId: host.id, isRemote: true, remotePort: 18421, localPort: 17400 });
    expect(run).toHaveBeenNthCalledWith(1, host, ["sh", "-lc", expect.stringContaining("command -v")], {
      timeoutMs: 12_000, signal: expect.any(AbortSignal),
    });
    expect(run).toHaveBeenNthCalledWith(2, host, ["sh", "-lc", expect.stringContaining("getsockname")], {
      timeoutMs: 8_000, signal: expect.any(AbortSignal),
    });
    expect(spawnStream).toHaveBeenCalledExactlyOnceWith(host, expect.arrayContaining([command, flag]));
    expect(acquireForward).toHaveBeenCalledExactlyOnceWith(host, 18421, expect.any(AbortSignal));
    expect(io.get).toHaveBeenCalledExactlyOnceWith({ host: "127.0.0.1", port: 17400, path: "/", timeout: 1000 }, expect.any(Function));
    const token = new URL(result.url).searchParams.get("tkn");
    const args = spawnStream.mock.calls[0][1];
    expect(token).toMatch(/^[a-f0-9]{32}$/u);
    expect(args).toEqual(expect.arrayContaining(["--connection-token", token, "--port", "18421"]));
    expect(args.includes("--accept-server-license-terms")).toBe(engine === "code-serve-web");
    if (engine === "code-serve-web") expect(args).toEqual(expect.arrayContaining(["--default-folder", remote.folderPath]));

    await expect(manager.ensure(remote)).resolves.toEqual(result);
    manager.dispose();
    expect(child.kill).toHaveBeenCalledExactlyOnceWith("SIGTERM");
    child.emit("exit", null);
    manager.stop(host.id);
    expect(release).toHaveBeenCalledExactlyOnceWith(host.id, 18421, handle);
  });

  it("rejects unsupported engines and malformed ports before opening a tunnel", async () => {
    const { manager, run, spawnStream, acquireForward } = setup();
    run.mockResolvedValueOnce(reply("NONE\n"));
    await expect(manager.ensure(remote)).rejects.toThrow("Dev Box");
    for (const port of ["65536", "0", "123.5", "no port"]) {
      run.mockResolvedValueOnce(reply("openvscode-server\t/bin/openvscode-server")).mockResolvedValueOnce(reply(port));
      await expect(manager.ensure(remote)).rejects.toThrow("无法在远端主机分配临时端口");
    }
    expect(spawnStream).not.toHaveBeenCalled();
    expect(acquireForward).not.toHaveBeenCalled();
  });

  it.each(["tunnel", "exit", "error"] as const)("cleans up after a remote startup %s failure", async (failure) => {
    const { manager, run, spawnStream, acquireForward, release, handle } = setup();
    const child = childProcess();
    run.mockResolvedValueOnce(reply("openvscode-server\t/bin/openvscode-server")).mockResolvedValueOnce(reply("18421"));
    spawnStream.mockResolvedValue(child as unknown as ChildProcessWithoutNullStreams);
    io.get.mockReturnValue(probeRequest());
    if (failure === "tunnel") acquireForward.mockRejectedValueOnce(new Error("SSH refused"));
    const rejected = expect(manager.ensure(remote)).rejects.toThrow({
      tunnel: "SSH refused", exit: "exited early (code null)", error: "spawn failed",
    }[failure]);
    await vi.advanceTimersByTimeAsync(0);
    if (failure === "exit") {
      child.emit("exit", null);
    } else if (failure === "error") {
      child.emit("error", new Error("spawn failed"));
    }
    await rejected;
    expect(child.kill).toHaveBeenCalledExactlyOnceWith("SIGTERM");
    if (failure === "tunnel") expect(release).not.toHaveBeenCalled();
    else expect(release).toHaveBeenCalledExactlyOnceWith(host.id, 18421, handle);
    expect(child.listenerCount("exit")).toBe(0);
    expect(child.listenerCount("error")).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    manager.dispose();
    expect(release).toHaveBeenCalledTimes(failure === "tunnel" ? 0 : 1);
  });

  it.each([
    ["stop", "tunnel"],
    ["stop", "HTTP"],
    ["dispose", "tunnel"],
    ["dispose", "HTTP"],
  ] as const)("handles %s while waiting for %s readiness", async (action, stage) => {
    const { manager, run, spawnStream, acquireForward, release, handle } = setup();
    const child = childProcess();
    const request = probeRequest();
    const tunnel = deferred<{ localPort: number; handle: typeof handle }>();
    run.mockResolvedValueOnce(reply("openvscode-server\t/bin/openvscode-server")).mockResolvedValueOnce(reply("18421"));
    spawnStream.mockResolvedValue(child as unknown as ChildProcessWithoutNullStreams);
    io.get.mockReturnValue(request);
    if (stage === "tunnel") acquireForward.mockReturnValueOnce(tunnel.promise);

    const message = action === "stop" ? "startup stopped for dev-box" : "manager is disposed";
    const rejected = expect(manager.ensure(remote)).rejects.toThrow(message);
    await vi.advanceTimersByTimeAsync(0);
    expect(acquireForward).toHaveBeenCalledOnce();
    expect(io.get).toHaveBeenCalledTimes(stage === "HTTP" ? 1 : 0);

    if (action === "stop") manager.stop(host.id);
    else manager.dispose();
    expect(child.kill).toHaveBeenCalledExactlyOnceWith("SIGTERM");
    expect(acquireForward.mock.calls[0][2].aborted).toBe(true);
    expect(manager["servers"].size).toBe(0);
    expect(request.destroy).toHaveBeenCalledTimes(stage === "HTTP" ? 1 : 0);
    expect(vi.getTimerCount()).toBe(0);
    await rejected;

    if (stage === "tunnel") {
      expect(release).not.toHaveBeenCalled();
      tunnel.resolve({ localPort: 17400, handle });
      await vi.advanceTimersByTimeAsync(0);
      expect(io.get).not.toHaveBeenCalled();
    }
    expect(release).toHaveBeenCalledExactlyOnceWith(host.id, 18421, handle);
    expect(child.kill).toHaveBeenCalledOnce();
    expect(manager["servers"].size).toBe(0);
    expect(manager["pending"].size).toBe(0);
    if (action === "dispose") await expect(manager.ensure(remote)).rejects.toThrow(message);
  });

  it("kills a remote child returned after stop without opening a tunnel", async () => {
    const { manager, run, spawnStream, acquireForward, release } = setup();
    const child = childProcess();
    const spawn = deferred<ChildProcessWithoutNullStreams>();
    run.mockResolvedValueOnce(reply("openvscode-server\t/bin/openvscode-server")).mockResolvedValueOnce(reply("18421"));
    spawnStream.mockReturnValueOnce(spawn.promise);
    const rejected = expect(manager.ensure(remote)).rejects.toThrow("startup stopped for dev-box");
    await vi.advanceTimersByTimeAsync(0);
    expect(spawnStream).toHaveBeenCalledOnce();

    manager.stop(host.id);
    await rejected;
    spawn.resolve(child as unknown as ChildProcessWithoutNullStreams);
    await vi.advanceTimersByTimeAsync(0);
    expect(child.kill).toHaveBeenCalledExactlyOnceWith("SIGTERM");
    child.emit("error", new Error("late spawn error"));
    expect(acquireForward).not.toHaveBeenCalled();
    expect(release).not.toHaveBeenCalled();
    expect(manager["servers"].size).toBe(0);
  });

  it("aborts remote detection and skips port selection after its late result", async () => {
    const { manager, run, spawnStream } = setup();
    const detection = deferred<ReturnType<typeof reply>>();
    run.mockReturnValueOnce(detection.promise);
    const rejected = expect(manager.ensure(remote)).rejects.toThrow("manager is disposed");
    await vi.advanceTimersByTimeAsync(0);
    expect(run).toHaveBeenCalledOnce();

    manager.dispose();
    expect(run.mock.calls[0][2]?.signal?.aborted).toBe(true);
    await rejected;
    detection.resolve(reply("openvscode-server\t/bin/openvscode-server"));
    await vi.advanceTimersByTimeAsync(0);
    expect(run).toHaveBeenCalledOnce();
    expect(spawnStream).not.toHaveBeenCalled();
    expect(manager["servers"].size).toBe(0);
  });
});

it("counts active surfaces per host and restarts a cold server with fresh credentials", async () => {
  const { manager } = setup();
  const first = childProcess();
  const next = childProcess();
  io.access.mockResolvedValue(undefined);
  io.spawn.mockReturnValueOnce(first).mockReturnValueOnce(next);
  const initial = await manager.ensure({ ...local, folderPath: "/work" });
  const a = manager.bindSurface(initial.url)!;
  const b = manager.bindSurface(initial.url)!;
  expect(manager.bindSurface("https://example.test/")).toBeUndefined();
  a.show();
  b.show();
  a.hide();
  a.hide();
  vi.advanceTimersByTime(600_000);
  expect(first.kill).not.toHaveBeenCalled();
  b.hide();
  vi.advanceTimersByTime(599_999);
  a.show();
  vi.advanceTimersByTime(1);
  expect(first.kill).not.toHaveBeenCalled();
  a.hide();
  vi.advanceTimersByTime(600_000);
  expect(first.kill).toHaveBeenCalledExactlyOnceWith("SIGTERM");
  a.show();
  const restored = await a.restore();
  expect(restored).not.toBe(initial.url);
  expect(new URL(restored).searchParams.get("folder")).toBe("/work");
  first.emit("exit", 0);
  vi.advanceTimersByTime(600_000);
  expect(next.kill).not.toHaveBeenCalled();
  manager.dispose();
  expect(next.kill).toHaveBeenCalledOnce();
});
