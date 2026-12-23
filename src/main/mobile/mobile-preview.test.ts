import { afterEach, describe, expect, it, vi } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { Duplex, duplexPair, PassThrough } from "node:stream";
import { createServer } from "node:http";
import { connect, type Socket } from "node:net";
import { MobilePreview, previewConnection } from "./mobile-preview";
import type { HostRecord } from "../../shared/contracts";

import type { UplinkLease } from "../../shared/uplink/contracts";
import { SshAskpassService } from "../hosts/ssh-askpass";

vi.mock("node:child_process", { spy: true });
vi.mock("node:net", { spy: true });

const host = { id: "local", address: "127.0.0.1" } as HostRecord;
const services: MobilePreview[] = [];
afterEach(() => { services.splice(0).forEach((s) => s.stop()); });
function fixture(resolve = async () => ({ host })) {
  const received: Buffer[] = [];
  const socket = new Duplex({ read() {}, write(chunk, _, done) { received.push(Buffer.from(chunk)); done(); } });
  const service = new MobilePreview(resolve, Date.now, () => socket);
  services.push(service); return { service, socket, received };
}

describe("paired mobile preview", () => {
  it("binds a validated LAN destination to the lease and allows web ports", async () => {
    const service = new MobilePreview(async () => ({ host }));
    services.push(service);
    for (const [port, requested, target] of [[80, "build.lan", "build.lan"], [443, "0.0.0.0", "127.0.0.1"]] as const) {
      vi.mocked(connect).mockReturnValueOnce(new PassThrough() as unknown as Socket);
      const lease = await service.open("a", { hostID: host.id, port, targetHost: requested });
      expect(lease).toMatchObject({ targetHost: target, port });
      await service.connection("a", { ...lease, targetHost: "other.internal" });
      expect(connect).toHaveBeenLastCalledWith({ host: target, port });
    }
    for (const port of [0, 22, 1023, 48847, 65536]) {
      await expect(service.open("a", { hostID: host.id, port })).rejects.toThrow("端口");
    }
    for (const targetHost of ["", "-bad", "host\n", "host/path", "foo:80", "[foo]", "h".repeat(254), null]) {
      await expect(service.open("a", { hostID: host.id, port: 80, targetHost })).rejects.toThrow("目标主机");
    }
  });

  it("enforces owner, ordered input, idempotent retry, and output acknowledgement", async () => {
    const { service, socket, received } = fixture();
    const lease = await service.open("a", { hostID: "local", port: 3000 });
    await expect(service.connection("b", lease)).rejects.toThrow();
    const channel = await service.connection("a", lease);
    const input = { ...channel, data: Buffer.from("GET /").toString("base64"), sequence: 1 };
    await service.write("a", input); await service.write("a", input);
    expect(Buffer.concat(received).toString()).toBe("GET /");
    await expect(service.write("a", { ...input, sequence: 3 })).rejects.toThrow();
    await expect(service.write("a", { ...input, data: "YmFk" })).rejects.toThrow();
    socket.push(Buffer.from("one")); socket.push(Buffer.from("two"));
    await new Promise((resolve) => setImmediate(resolve));
    const first = await service.poll("a", { ...channel, cursor: 0 });
    expect(Buffer.from(first.data, "base64").toString()).toBe("onetwo");
    expect(await service.poll("a", { ...channel, cursor: 0 })).toEqual(first);
    socket.push(null);
    await new Promise((resolve) => setImmediate(resolve));
    expect((await service.poll("a", { ...channel, cursor: first.cursor })).closed).toBe(true);
    await expect(service.poll("a", { ...channel, cursor: 0 })).rejects.toThrow();
    service.revoke("a");
    await expect(service.write("a", { ...input, sequence: 2 })).rejects.toThrow();
  });
  it("reserves quota before async resolution and cannot reopen after revocation", async () => {
    let release!: () => void;
    const wait = new Promise<void>((resolve) => { release = resolve; });
    const { service } = fixture(async () => { await wait; return { host }; });
    const pending = [1, 2, 3].map(() => service.open("a", { hostID: "local", port: 3000 }));
    await expect(service.open("a", { hostID: "local", port: 3000 })).rejects.toThrow();
    service.revoke("a"); release();
    expect((await Promise.allSettled(pending)).every((x) => x.status === "rejected")).toBe(true);
  });
  it("closes a blocked poll and all sockets on revocation", async () => {
    const { service, socket } = fixture();
    const lease = await service.open("a", { hostID: "local", port: 3000 });
    const channel = await service.connection("a", lease);
    const pending = service.poll("a", { ...channel, cursor: 0 });
    await expect(service.poll("a", { ...channel, cursor: 0 })).rejects.toThrow();
    service.revoke("a");
    expect((await pending).closed).toBe(true); expect(socket.destroyed).toBe(true);
  });
  it("releases ended sockets from the live connection limit while retaining their unread output", async () => {
    const sockets: Duplex[] = [];
    const service = new MobilePreview(async () => ({ host }), Date.now, () => {
      const socket = new Duplex({ read() {}, write(_chunk, _encoding, done) { done(); } });
      sockets.push(socket);
      return socket;
    });
    services.push(service);
    const lease = await service.open("a", { hostID: "local", port: 3000 });
    const channels = [];
    for (let index = 0; index < 16; index += 1) {
      channels.push(await service.connection("a", lease));
      sockets[index].push(Buffer.from(`response-${index}`));
      sockets[index].push(null);
    }
    await new Promise((resolve) => setImmediate(resolve));
    const next = await service.connection("a", lease);
    expect(next.channelID).toBeTruthy();
    await expect(service.poll("a", { ...channels[0], cursor: 0 })).rejects.toThrow("预览连接已关闭");
    const retained = await service.poll("a", { ...channels[15], cursor: 0 });
    expect(Buffer.from(retained.data, "base64").toString()).toBe("response-15");
    expect(retained.closed).toBe(true);
  });
  it.each(["127.0.0.1", "::1"])("transports a loopback HTTP response over %s", async (loopback) => {
    const server = createServer((request, response) => { response.end(`path=${request.url}; body=中文`); });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, loopback, resolve);
    }).catch((error) => {
      if (error.code !== "EPERM") throw error;
      // Restricted CI can forbid even loopback bind. Exercise the same client,
      // host selection, Node HTTP parser and response over paired byte streams.
      console.warn(`Loopback listen denied for ${loopback}, using an in-memory HTTP connection`);
      vi.mocked(connect).mockImplementationOnce(() => {
        const [client, peer] = duplexPair();
        server.emit("connection", peer);
        return client as Socket;
      });
    });
    const service = new MobilePreview(async () => ({ host })); services.push(service);
    try {
      const address = server.address();
      if (typeof address === "string") throw Error("missing port");
      const port = address?.port ?? 3000;
      const lease = await service.open("a", { hostID: "local", port, ipv6: loopback === "::1" });
      const channel = await service.connection("a", lease);
      expect(connect).toHaveBeenLastCalledWith({ host: loopback, port });
      await service.write("a", { ...channel, sequence: 1, data: Buffer.from("GET /test HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n").toString("base64") });
      let cursor = 0, body = "";
      for (;;) {
        const result = await service.poll("a", { ...channel, cursor });
        body += Buffer.from(result.data, "base64").toString(); cursor = result.cursor;
        if (result.closed) break;
      }
      expect(body).toContain("path=/test; body=中文");
    } finally { service.stop(); await new Promise<void>((resolve) => server.close(() => resolve())); }
  });
});

const remote = { id: "remote", username: "dev", address: "example.com", sshPort: 2222 } as HostRecord;
const uplink: UplinkLease = {
  leaseId: "lease", profile: "dev", localHostId: remote.id, bindingId: "binding", bindingRevision: 1,
  route: "uplink", generation: 1, disableMosh: true, sshEnvOverrides: { SHELL: "/bin/sh" },
  controlPath: "/tmp/0123456789ab",
  sshPrefixArgs: [
    "-o", "ProxyCommand='/bin/elo-uplink' proxy --socket '/run/sock' --host 'host_0123456789abcdef' --deadline-ms 45000",
    "-o", "StrictHostKeyChecking=yes", "-o", "ControlPath=/tmp/0123456789ab", "-o", "ConnectTimeout=45",
  ],
};

function fakeSsh() {
  const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), kill: vi.fn() });
  vi.mocked(spawn).mockReturnValueOnce(child as unknown as ChildProcess);
  return child;
}

describe("preview SSH", () => {
  const request = { hostID: remote.id, port: 3000 };
  it("forwards the lease's IPv6 destination through the selected uplink", async () => {
    fakeSsh();
    const service = new MobilePreview(async () => ({ host: remote }), Date.now, previewConnection, async () => uplink);
    services.push(service);
    const lease = await service.open("a", { ...request, targetHost: "[fd00::42]" });
    expect(lease.targetHost).toBe("fd00::42");
    await service.connection("a", lease);
    const [, args] = vi.mocked(spawn).mock.calls.at(-1)!;
    expect(args.slice(0, 8)).toEqual(uplink.sshPrefixArgs);
    expect(args.slice(-4)).toEqual(["-W", "[fd00::42]:3000", "--", "dev@example.com"]);
  });

  it("prepends the lease options and reuses its master for SSH -W", async () => {
    const child = fakeSsh();
    const dispose = vi.fn(async () => {});
    const resolve = async () => ({ host: remote, env: { DISPLAY: "test" }, dispose });
    const service = new MobilePreview(resolve, Date.now, previewConnection, async () => uplink);
    services.push(service);
    const lease = await service.open("a", { ...request, ipv6: true });
    expect(dispose).toHaveBeenCalledTimes(1);
    await service.connection("a", lease);
    const [command, args, options] = vi.mocked(spawn).mock.calls.at(-1)!;
    expect(command).toBe("/usr/bin/ssh");
    expect(args.slice(0, 8)).toEqual(uplink.sshPrefixArgs);
    expect(args).toContain("ControlMaster=auto");
    expect(args).toContain("Compression=yes");
    expect(args.indexOf("StrictHostKeyChecking=accept-new")).toBeGreaterThan(7);
    expect(args.slice(-4)).toEqual(["-W", "[::1]:3000", "--", "dev@example.com"]);
    expect(options.env).toMatchObject({ SHELL: "/bin/sh", DISPLAY: "test" });
    expect(dispose).toHaveBeenCalledTimes(1);
    child.emit("exit", 0);
    await vi.waitFor(() => expect(dispose).toHaveBeenCalledTimes(2));
    service.stop();
    expect(dispose).toHaveBeenCalledTimes(2);
  });

  it("keeps direct SSH exactly as before, including resolver-provided direct leases", () => {
    for (const lease of [undefined, { ...uplink, route: "direct" as const }]) {
      fakeSsh();
      const socket = previewConnection(remote, 3000, { SHELL: "/bin/test" }, false, lease);
      const [, args, options] = vi.mocked(spawn).mock.calls.at(-1)!;
      expect(args).toEqual([
        "-T", "-o", "ConnectTimeout=10", "-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=2",
        "-o", "StrictHostKeyChecking=accept-new", "-p", "2222", "-W", "127.0.0.1:3000", "--", "dev@example.com",
      ]);
      expect(options.env?.SHELL).toBe("/bin/test");
      socket.on("error", (error) => expect(error.name).toBe("AbortError"));
      socket.destroy();
    }
  });

  it("recovers the disposer from mobile-bootstrap's legacy environment object", async () => {
    const askpass = new SshAskpassService({ getSecret: async () => null }, "/unused");
    const dispose = vi.fn(async () => {});
    vi.spyOn(askpass, "acquireForHost").mockImplementation(async () => ({ env: { DISPLAY: "test" }, dispose }));
    const { service } = fixture(async () => ({ host, environment: await askpass.environmentForHost(host) }));
    const lease = await service.open("a", request);
    expect(dispose).toHaveBeenCalledTimes(1);
    const channel = await service.connection("a", lease);
    expect(dispose).toHaveBeenCalledTimes(1);
    service.close("a", channel);
    expect(dispose).toHaveBeenCalledTimes(2);
  });

  it.each(["end", "close", "error", "revoke"])("releases only once on %s, even before the final poll", async (event) => {
    const dispose = vi.fn(async () => {});
    const { service, socket } = fixture(async () => ({ host, env: {}, dispose }));
    const lease = await service.open("a", request);
    await service.connection("a", lease);
    if (event === "revoke") service.revoke("a");
    else socket.emit(event);
    socket.emit("close");
    service.stop();
    expect(dispose).toHaveBeenCalledTimes(2);
  });

  it("releases on failed dial, resolver failure and revocation during a pending route lookup", async () => {
    const dispose = vi.fn(async () => {});
    let release!: () => void;
    const wait = new Promise<void>((resolve) => { release = resolve; });
    const route = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("route failed"))
      .mockImplementationOnce(async () => { await wait; return uplink; });
    const dial = vi.fn(() => { throw new Error("dial failed"); });
    const service = new MobilePreview(async () => ({ host: remote, dispose }), Date.now, dial, route);
    services.push(service);
    const lease = await service.open("a", request);
    await expect(service.connection("a", lease)).rejects.toThrow("dial failed");
    await expect(service.connection("a", lease)).rejects.toThrow("route failed");
    const pending = service.connection("a", lease);
    await vi.waitFor(() => expect(route).toHaveBeenCalledTimes(3));
    service.revoke("a");
    release();
    await expect(pending).rejects.toThrow("预览已关闭");
    expect(dispose).toHaveBeenCalledTimes(4);
    expect(dial).toHaveBeenCalledTimes(1);
  });

  it("prevents an existing preview from following a different binding or target", async () => {
    const dispose = vi.fn(async () => {});
    const dial = vi.fn(() => new PassThrough());
    const route = vi.fn().mockResolvedValueOnce(uplink).mockResolvedValueOnce({ ...uplink, bindingRevision: 2 });
    let current = remote;
    const service = new MobilePreview(async () => ({ host: current, dispose }), Date.now, dial, route);
    services.push(service);
    const lease = await service.open("a", request);
    await service.connection("a", lease);
    await expect(service.connection("a", lease)).rejects.toThrow("主机已变更");
    current = { ...remote, address: "changed.example" };
    await expect(service.connection("a", lease)).rejects.toThrow("主机已变更");
    expect(dial).toHaveBeenCalledTimes(1);
    expect(dispose).toHaveBeenCalledTimes(3);
    service.stop();
    expect(dispose).toHaveBeenCalledTimes(4);
  });
});
