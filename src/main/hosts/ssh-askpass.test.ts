import { execFile } from "node:child_process";
import { once } from "node:events";
import { existsSync, writeFileSync } from "node:fs";
import { mkdtemp, readFile, readlink, rm, stat, writeFile } from "node:fs/promises";
import { connect, Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { duplexPair, PassThrough } from "node:stream";
import { promisify } from "node:util";
import { runInNewContext } from "node:vm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { askpassDisposerForEnvironment, SshAskpassService } from "./ssh-askpass";

const host = { authKind: "private-key", authRef: "keychain://test" } as const;
const secret = "test 'passphrase' $word 中文";
const keychain = { getSecret: vi.fn(async () => secret) };
let directory: string;
let service: SshAskpassService;
const cleanup: (() => Promise<void>)[] = [];

// Some macOS CI sandboxes deny bind(2) even for a private Unix socket. Probe
// independently of the service so a failure in the service never selects the mock.
const listeners = new Map<string, Server>();
let restricted = false;
async function checkSocketSupport() {
  const dir = await mkdtemp(join(tmpdir(), "ap-"));
  const probe = new Server();
  try {
    probe.listen(join(dir, "sock"));
    await once(probe, "listening");
    probe.close();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EPERM") throw error;
    console.warn("Unix listen denied, exercising askpass over in-memory duplex pairs");
    restricted = true;
    vi.spyOn(Server.prototype, "listen").mockImplementation(function (this: Server, path: string) {
      writeFileSync(path, "", { flag: "wx" });
      listeners.set(path, this);
      Object.defineProperty(this, "listening", { get: () => listeners.has(path) });
      this.close = () => { listeners.delete(path); return this; };
      queueMicrotask(() => this.emit("listening"));
      return this;
    } as Server["listen"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function dial(path: string): Socket {
  if (!restricted) return connect(path);
  const server = listeners.get(path);
  if (!server) throw new Error("Socket closed");
  const [client, peer] = duplexPair();
  for (const stream of [client, peer]) Object.assign(stream, { setTimeout: () => stream });
  queueMicrotask(() => server.emit("connection", peer));
  return client as Socket;
}

function readSocket(path: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = dial(path);
    const chunks: Buffer[] = [];
    socket.on("data", (chunk) => chunks.push(chunk));
    socket.on("error", reject);
    socket.on("end", () => resolve(Buffer.concat(chunks).toString()));
  });
}

describe.skipIf(process.platform === "win32")("SSH askpass", () => {
  beforeAll(checkSocketSupport);
  afterAll(() => { vi.restoreAllMocks(); });
  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), "ask-"));
    service = new SshAskpassService(keychain, join(directory, "bin", "moshi-ssh-askpass"));
    keychain.getSecret.mockClear();
  });
  afterEach(async () => {
    await Promise.all(cleanup.splice(0).map((dispose) => dispose()));
    await rm(directory, { recursive: true, force: true });
  });

  it("supports four ProxyJump reads without secrets in env and refuses the fifth", async () => {
    const { env, dispose } = await service.acquireForHost(host);
    cleanup.push(dispose);
    const path = env.MOSHI_EPHEMERAL_ASKPASS_SOCK;
    expect((await stat(dirname(path))).mode & 0o777).toBe(0o700);
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    expect(env.SSH_ASKPASS_REQUIRE).toBe("force");
    expect(env).not.toHaveProperty("MOSHI_HUB_ASKPASS_SECRET");
    expect(JSON.stringify(env)).not.toContain(secret);
    for (let i = 0; i < 4; i++) expect(await readSocket(path)).toBe(secret);
    await expect(readSocket(path)).rejects.toThrow();
    await dispose();
    expect(existsSync(dirname(path))).toBe(false);
    expect(existsSync(env.SSH_ASKPASS)).toBe(false);
  });

  it("uses a development helper outside the short socket directory for long user paths", async () => {
    const runtime = join(directory, "a".repeat(110));
    const dev = new SshAskpassService(keychain, join(runtime, "helper"));
    const { env, dispose } = await dev.acquireForHost({ ...host, authKind: "password" }, { maxReads: 2 });
    cleanup.push(dispose);
    expect(env.SSH_ASKPASS.startsWith(runtime)).toBe(true);
    expect(Buffer.byteLength(env.MOSHI_EPHEMERAL_ASKPASS_SOCK)).toBeLessThan(104);
    for (let i = 0; i < 2; i++) {
      if (restricted) {
        await promisify(execFile)("/bin/sh", ["-n", env.SSH_ASKPASS]);
        const script = await readFile(env.SSH_ASKPASS, "utf8");
        const stdout = new PassThrough();
        const output: Buffer[] = [];
        // Copy on write as the OS would. The server zeroes its buffer on disposal.
        stdout.on("data", (buffer) => output.push(Buffer.from(buffer)));
        runInNewContext(script.split(" -e '")[1].slice(0, -2), {
          process: { env, stdout }, require: () => ({ connect: dial }),
        });
        await vi.waitFor(() => expect(Buffer.concat(output).toString()).toBe(secret + "\n"));
      } else {
        const result = await promisify(execFile)(env.SSH_ASKPASS, ["Password:"], { env, timeout: 3_000 });
        expect(result.stdout).toBe(secret + "\n");
      }
    }
    await expect(readSocket(env.MOSHI_EPHEMERAL_ASKPASS_SOCK)).rejects.toThrow();
  });

  it("uses the daemon's dedicated argv[0] without overwriting the binary", async () => {
    const daemon = join(directory, "moshi-daemon");
    await writeFile(daemon, '#!/bin/sh\nprintf "%s" "${0##*/}"\n', { mode: 0o700 });
    const { env, dispose } = await new SshAskpassService(keychain, daemon).acquireForHost(host);
    cleanup.push(dispose);
    expect(basename(env.SSH_ASKPASS)).toBe("moshi-ephemeral-askpass");
    expect(await readlink(env.SSH_ASKPASS)).toBe(daemon);
    expect((await promisify(execFile)(env.SSH_ASKPASS, ["prompt"], { env })).stdout).toBe("moshi-ephemeral-askpass");
    await dispose();
    expect(existsSync(daemon)).toBe(true);
  });

  it("isolates simultaneous acquisitions and cleans up on dispose, expiry and legacy release", async () => {
    const first = await service.acquireForHost(host);
    const legacy = await service.environmentForHost(host);
    const second = await service.acquireForHost(host, { ttlMs: 60 });
    const legacyDispose = askpassDisposerForEnvironment(legacy)!;
    cleanup.push(first.dispose, legacyDispose, second.dispose);
    const paths = [first.env, legacy, second.env].map((env) => env.MOSHI_EPHEMERAL_ASKPASS_SOCK);
    expect(new Set(paths).size).toBe(3);
    await Promise.all([first.dispose(), first.dispose()]);
    await expect(readSocket(paths[0])).rejects.toThrow();
    expect(await readSocket(paths[1])).toBe(secret);
    await legacyDispose();
    expect(existsSync(paths[1])).toBe(false);
    await vi.waitFor(() => expect(existsSync(dirname(paths[2]))).toBe(false));
  });

  it("does not open a socket for agents or allow missing credentials or invalid limits", async () => {
    const agent = await service.acquireForHost({ authKind: "ssh-agent" });
    expect(agent.env).toEqual({});
    await agent.dispose();
    await expect(service.acquireForHost(host, { maxReads: 0 })).rejects.toThrow(RangeError);
    await expect(service.acquireForHost(host, { ttlMs: Infinity })).rejects.toThrow(RangeError);
    expect(keychain.getSecret).not.toHaveBeenCalled();
    keychain.getSecret.mockResolvedValueOnce("");
    await expect(service.acquireForHost(host)).rejects.toThrow(/missing/u);
  });
});
