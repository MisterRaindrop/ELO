import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { Agent, createServer, request as httpRequest, type IncomingMessage, type OutgoingHttpHeaders, type ServerResponse } from "node:http";
import type { Socket } from "node:net";
import { createHash, randomBytes, randomUUID, X509Certificate } from "node:crypto";
import { once } from "node:events";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { deflateSync, gunzipSync, inflateRawSync } from "node:zlib";
import { Agent as HttpsAgent, createServer as createHttpsServer, request } from "node:https";
import { MobileServer, registerRemoteChatCommands, type MobilePushEvent, type MobileTerminal, type MobileServerOptions } from "./mobile-server";
import type { MobilePermissions } from "./mobile-persistence";
import { MuxStreamSocket } from "./relay/mux-stream-socket";
import { muxPair } from "./relay/mux-test-support";
import { mirrorScrollback, TerminalMirrors } from "../terminal/terminal-mirror";
import { TerminalSessionEndedError } from "../terminal/TerminalSessionEndedError";
import { MobileSimulator } from "./mobile-simulator";
import { candidate, description, socketpairSimulator } from "./mobile-simulator-rtc.test-support";
import { relayTurnProvider } from "./mobile-simulator-turn";
import { MobileNotifications, type PushRegistration } from "./mobile-notifications";
import { mobileReadCommands, mobileSnapshot, publicResult } from "./protocol";
import { DeliveryUnknownError } from "../structured-chat/connection";
import { RemoteChatRouter } from "../structured-chat/remote-chat-router";
import { StructuredChatStore } from "../structured-chat/structured-chat-store";
import { MobileSessionChat } from "./mobile-session-chat";
import { MobileBots } from "./mobile-bots";
import { LocalCommandRunner } from "../remote/local-runner";
import { setAgentSandboxSettingsStore } from "../sessions/agent-launch";
import { CloudProjectStore } from "../sessions/CloudProjectStore";
import { ManualSessionStore } from "../sessions/ManualSessionStore";
import { SessionBackends } from "../sessions/SessionBackends";
import type { SessionBackend } from "../sessions/session-backend";
import type { AppSnapshot, CreateSessionInput, CreateTmuxInput, HostRecord } from "../../shared/contracts";
import type { CreateStructuredChatResult } from "../../shared/structured-chat";
import { dailyChatChannels, type DailyChatSnapshotRequest } from "../../shared/daily-chat";
import { DailyChatService } from "../daily-chat/daily-chat-service";
import { DailyChatStore } from "../daily-chat/daily-chat-store";

function trackEvents(response: IncomingMessage) {
  let data = "";
  response.setEncoding("utf8");
  response.on("data", (chunk: string) => { data += chunk; });
  response.on("error", () => undefined);
  const closed = new Promise<void>((resolve) => response.once("close", resolve));
  return { response, closed, get frames() { return data.split("\n").slice(0, -1).map((line) => JSON.parse(line)); } };
}

function terminalStreamPath(connectionID: string, cursor: number, resync = false): string {
  return "/v1/terminal/stream?" + new URLSearchParams({ connectionID, cursor: String(cursor), ...(resync ? { resync: "1" } : {}) });
}

const workspaceWriteCommands = [
  "remote-file:write", "remote-mcp:toggle", "mobile:checkpoint-create", "mobile:checkpoint-diff", "mobile:checkpoint-restore",
  "mobile:session-start", "mobile:session-handoff", "mobile:issue-thread-launch", "mobile:session-resume", "mobile:session-fork",
  "mobile:notes-save", "mobile:notes-delete", "mobile:cli-update",
  "remote-git:commit", "remote-git:push", "remote-git:create-pr", "remote-git:checkout", "remote-git:stage",
  "remote-git:discard", "remote-git:pr-merge", "remote-git:worktree-create", "remote-git:worktree-remove",
];

function trackTerminalFrames(response: IncomingMessage) {
  const frames: { type: number; flags: number; cursor: bigint; length: number; payload: Buffer }[] = [];
  let pending: Buffer = Buffer.alloc(0);
  response.on("data", (chunk: Buffer) => {
    pending = Buffer.concat([pending, chunk]);
    while (pending.length >= 14) {
      const length = pending.readUInt32BE(10);
      if (pending.length < 14 + length) break;
      const flags = pending.readUInt8(1);
      const wirePayload = pending.subarray(14, 14 + length);
      frames.push({ type: pending.readUInt8(0), flags, cursor: pending.readBigUInt64BE(2), length,
        payload: flags & 0x02 ? inflateRawSync(wirePayload) : wirePayload });
      pending = pending.subarray(14 + length);
    }
  });
  response.on("error", () => undefined);
  const closed = new Promise<void>((resolve) => response.once("close", resolve));
  return { response, frames, closed };
}

async function worktreeRepo(home: string) {
  const repo = join(home, "project");
  await mkdir(join(repo, "src"), { recursive: true });
  await writeFile(join(repo, "src", "file"), "initial");
  const git = (...args: string[]) => execFileSync("git", ["-C", repo, "-c", "user.name=Test", "-c", "user.email=test@example.test",
    "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args], { encoding: "utf8" }).trim();
  git("init", "-b", "main");
  git("add", "src");
  git("commit", "-m", "Initial");
  git("branch", "stable");
  git("commit", "--allow-empty", "-m", "Next");
  return { repo, git };
}

describe("remote-chat mobile bridge", () => {
  const commands: MobileServerOptions["commands"] = new Map();
  const run = (method: string, input: unknown = {}) => commands.get("remote-chat:" + method)!(input);
  const remote = { id: "box", address: "box.local", username: "dev", sshPort: 22 } as HostRecord;
  const local = { ...remote, id: "local", address: "127.0.0.1" };
  const row = { id: "a", hostId: "local", title: "work", cwd: "/project", agent: "codex" as const, status: "idle",
    archived: false, pinned: false, createdAt: "2026-10-01T00:00:00.000Z" };
  const methods = ["list", "models", "snapshot", "create", "send", "answer", "stop", "options", "rename", "archive", "delete", "recover"];
  const call = vi.fn(async (_: string, method: string, params: unknown) => {
    if (method === "list") return { chats: [row] };
    if (method === "models") return { agents: [{ id: "codex", label: "Codex" }] };
    if (method === "snapshot") return { unchanged: true, chatId: row.id, version: 4 };
    if (method === "send") return { chat: row, queued: true };
    if (method === "answer") return { ok: true, alreadyResolved: true };
    if (method === "delete") return { ok: true, chatId: row.id };
    if (method === "archive" || method === "rename") return { chat: { ...row, ...params as object } };
    return { chat: row };
  });
  const localModels = vi.fn(async () => ({ agents: [] }));
  const renamed = vi.fn();
  let directory: string, server: MobileServer, router: RemoteChatRouter;
  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), "elo-mobile-chat-"));
    commands.clear();
    call.mockClear();
    localModels.mockClear();
    renamed.mockClear();
    router = new RemoteChatRouter({
      store: new StructuredChatStore({ dataDirectory: directory }),
      commands: new LocalCommandRunner({ env: { ...process.env, HOME: directory, MOSHI_HOME: join(directory, ".moshi") } }),
      host: async (id) => id === local.id ? local : remote, isLocal: (host) => host.id === local.id,
      records: { run: vi.fn() }, localEnvironment: async () => ({}), findExecutable: async () => undefined,
      transport: { probeHost: async () => ({ available: true }), subscribe: () => () => {}, close: vi.fn(), invalidate: vi.fn(), call },
    });
    await router.observeHosts([{ host: remote, runtimeState: "online", sessions: [] }]);
    registerRemoteChatCommands(commands, router, {
      localHostId: () => local.id, models: localModels, renamed,
    });
    server = new MobileServer({ dataDirectory: directory, name: "test", version: "test", commands, snapshot: () => ({}),
      terminal: { open: vi.fn(), ready: vi.fn(), write: vi.fn(), resize: vi.fn(), close: vi.fn(),
        onData: () => () => {}, onExit: () => () => {} } });
    await server.start();
  });
  afterEach(async () => {
    await server.stop();
    await router.closeAll(1);
    await rm(directory, { recursive: true, force: true });
  });

  it("advertises the v1 chat API, keeping maintenance operations private and only three reads replay-free", () => {
    const diagnostics = commands.get("mobile:diagnostics")!({}) as { capabilities: string[] };
    const names = methods.map((method) => "remote-chat:" + method);
    expect(diagnostics.capabilities.filter((name) => name.startsWith("remote-chat:")).sort()).toEqual(names.sort());
    expect(names.filter((name) => mobileReadCommands.has(name))).toEqual(["remote-chat:list", "remote-chat:models", "remote-chat:snapshot"]);
    expect(commands.has("remote-chat:import")).toBe(false);
    expect(commands.has("remote-chat:runtime-settings")).toBe(false);
  });

  it("passes explicit model refreshes to the Mac catalog and leaves ordinary reads cached", async () => {
    await run("models");
    await run("models", { hostId: local.id, refresh: true });
    expect(localModels.mock.calls).toEqual([[local.id, false], [local.id, true]]);
  });

  it("dispatches every host method with the canonical host and preserves conditional and delivery receipts", async () => {
    const target = { hostId: remote.id };
    const ref = { ...target, chatId: row.id };
    await expect(run("list", target)).resolves.toMatchObject({ chats: [{ ...target, id: row.id }] });
    await expect(run("models", { ...target, refresh: true })).resolves.toEqual({ agents: [{ id: "codex", label: "Codex" }] });
    expect(call).toHaveBeenLastCalledWith(remote.id, "models", { refresh: true });
    await expect(run("create", { ...target, agent: "codex", directory: "/work" })).resolves.toMatchObject({ chat: target });
    await expect(run("snapshot", { ...ref, afterVersion: 4 })).resolves.toEqual({ unchanged: true, chatId: row.id, version: 4 });
    await expect(run("send", { ...ref, text: "next", clientMessageId: "request" })).resolves.toMatchObject({ chat: target, queued: true });
    expect(call).toHaveBeenLastCalledWith(remote.id, "send", { chatId: row.id, text: "next", clientMessageId: "request" });
    await expect(run("answer", { ...ref, promptId: "p", answer: { optionIds: ["yes"] } }))
      .resolves.toEqual({ ok: true, alreadyResolved: true });
    await run("stop", ref);
    await run("options", { ...ref, model: "test", permission: "read-only" });
    await run("recover", { ...ref, action: "cancel" });
    await run("rename", { ...ref, title: "Custom" });
    expect(renamed).toHaveBeenCalledWith(row.id, "Custom");
    await run("archive", { ...ref, archived: true });
    expect(await run("list", target)).toEqual({ chats: [] });
    expect(await run("delete", ref)).toEqual({ ok: true, chatId: row.id });
    expect(call.mock.calls.map(([, method]) => method)).toEqual(expect.arrayContaining(methods));
  });

  it("rejects wrong owners and malformed operations before dispatch", async () => {
    call.mockClear();
    await expect(run("send", { hostId: local.id, chatId: row.id, text: "wrong" })).rejects.toThrow("主机");
    await expect(run("answer", { chatId: row.id, promptId: "p" })).rejects.toThrow("格式");
    await expect(run("snapshot", { chatId: row.id, limit: -1 })).rejects.toThrow("格式");
    expect(call).not.toHaveBeenCalled();
  });

  it("reports queued and uncertain local sends without repeating the delivery", async () => {
    const { chat } = await run("create", { hostId: local.id, cwd: directory, agent: "codex" }) as { chat: typeof row };
    expect(chat.cwd).toBe(directory);
    const input = { chatId: chat.id, text: "test", clientMessageId: "user-message" };
    const send = vi.spyOn(router, "send").mockResolvedValueOnce().mockRejectedValueOnce(new DeliveryUnknownError());
    vi.spyOn(router, "localDeliveryState")
      .mockReturnValueOnce({ queuedId: undefined, deliveryPending: false })
      .mockReturnValueOnce({ queuedId: "new", deliveryPending: false });
    expect(await run("send", input)).toMatchObject({ queued: true, chat: { id: chat.id } });
    expect(await run("send", { ...input, clientMessageId: "second" })).toMatchObject({ deliveryPending: true, chat: { id: chat.id } });
    expect(send).toHaveBeenCalledTimes(2);
    expect(send).toHaveBeenNthCalledWith(1, input);
  });

  it("creates a real chat worktree from the short baseRef sent by iOS 0.11.1", async () => {
    const { repo, git } = await worktreeRepo(await realpath(directory));
    git("checkout", "-q", "--detach", "stable");
    const base = git("rev-parse", "main");
    const { chat, worktree } = await run("create", {
      hostId: local.id, directory: repo, agent: "codex", checkout: "worktree", baseRef: "main",
    }) as CreateStructuredChatResult;
    expect(worktree).toMatchObject({ repo, path: chat.cwd, base });
    expect(git("-C", chat.cwd, "rev-parse", "HEAD")).toBe(base);
    expect(git("rev-parse", "HEAD")).toBe(git("rev-parse", "stable"));
  });

  it("adapts local results and snapshots to the same envelope without contacting the remote", async () => {
    call.mockClear();
    const { chat } = await run("create", { hostId: local.id, directory, agent: "codex", accountId: "system" }) as { chat: typeof row };
    expect(chat).toMatchObject({ hostId: local.id, archived: false, pinned: false });
    expect(chat).not.toHaveProperty("accountId");
    const ref = { hostId: local.id, chatId: chat.id };
    const page = await run("snapshot", ref) as { version: number };
    expect(page).toMatchObject({ unchanged: false, chatId: chat.id, snapshot: { agent: "codex" } });
    expect(await run("snapshot", { ...ref, afterVersion: page.version })).toEqual({ unchanged: true, chatId: chat.id, version: page.version });
    expect(await run("rename", { ...ref, title: "renamed" })).toMatchObject({ chat: { title: "renamed" } });
    await run("archive", { ...ref, archived: true });
    expect(await run("list", { hostId: local.id })).toEqual({ chats: [] });
    expect(await run("list", { hostId: local.id, includeArchived: true })).toMatchObject({ chats: [{ id: chat.id, archived: true }] });
    await run("delete", ref);
    expect(call).not.toHaveBeenCalled();
  });
});

describe("authenticated native mobile service", () => {
  const terminalInput = { hostID: "h", sessionID: "s", columns: 80, rows: 24 };
  let directory: string; let server: MobileServer; let token: string;
  let output: Parameters<MobileTerminal["onData"]>[0];
  let terminal: MobileTerminal;
  let exited: (event: { connectionId: string; exitCode: number }) => void;
  let terminalDiscussion: ReturnType<typeof vi.fn<NonNullable<MobileServerOptions["terminalDiscussion"]>>>;
  let commands: Map<string, (value: unknown) => unknown>;
  let serverOptions: MobileServerOptions;
  let files: NonNullable<MobileServerOptions["files"]>;
  let clock = 1_800_000_000_000;
  function rawCall(path: string, body?: unknown, authorization = token, headers: OutgoingHttpHeaders = {}, url = server.url) {
    return new Promise<{ status: number; headers: IncomingMessage["headers"]; rawHeaders: string[]; data: Buffer }>((resolve, reject) => {
      const req = request(url + path, { method: body === undefined ? "GET" : "POST", ca: url === server.url ? serverOptions.certificate : serverOptions.lanCertificate,
        headers: { ...(body === undefined ? {} : { "Content-Type": "application/json" }), ...(authorization ? { Authorization: `Bearer ${authorization}` } : {}), ...headers } }, (response) => {
        const data: Buffer[] = []; response.on("data", (chunk) => data.push(chunk));
        response.on("end", () => resolve({ status: response.statusCode!, headers: response.headers, rawHeaders: response.rawHeaders, data: Buffer.concat(data) }));
      });
      req.on("error", reject); req.end(body === undefined ? undefined : JSON.stringify(body));
    });
  }
  async function call(path: string, body?: unknown, authorization = token, origin?: string): Promise<{ status: number; body: any }> {
    const response = await rawCall(path, body, authorization, origin ? { Origin: origin } : {});
    return { status: response.status, body: JSON.parse(response.data.toString()) };
  }
  async function pair(permissions?: MobilePermissions): Promise<string> {
    const link = new URL(server.createPairing(permissions));
    const response = await call("/v1/pair", { code: link.searchParams.get("code"), name: "test iPhone" }, "");
    expect(response.status).toBe(200); return response.body.token;
  }
  async function binary(path: string, data?: Buffer): Promise<{ status: number; data: Buffer }> {
    return new Promise((resolve, reject) => {
      const req = request(server.url + path, { method: data ? "POST" : "GET", ca: serverOptions.certificate, headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/octet-stream" } }, (response) => {
        const chunks: Buffer[] = []; response.on("data", (chunk) => chunks.push(chunk)); response.on("end", () => resolve({ status: response.statusCode!, data: Buffer.concat(chunks) }));
      }); req.on("error", reject); req.end(data);
    });
  }
  function openEvents(authorization = token, url = server.url): Promise<ReturnType<typeof trackEvents>> {
    return new Promise((resolve, reject) => {
      const req = request(url + "/v1/events", { agent: false, ca: url === server.url ? serverOptions.certificate : serverOptions.lanCertificate,
        headers: { Authorization: `Bearer ${authorization}`, "Accept-Encoding": "gzip" } },
      (response) => resolve(trackEvents(response)));
      req.once("error", reject);
      req.end();
    });
  }
  function openTerminalFrames(path: string, authorization = token, url = server.url): Promise<ReturnType<typeof trackTerminalFrames>> {
    return new Promise((resolve, reject) => {
      const req = request(url + path, { agent: false, ca: url === server.url ? serverOptions.certificate : serverOptions.lanCertificate,
        headers: { Authorization: `Bearer ${authorization}`, "Accept-Encoding": "gzip" } },
      (response) => resolve(trackTerminalFrames(response)));
      req.once("error", reject);
      req.end();
    });
  }
  async function createCertificate(basename: string) {
    const key = join(directory, `${basename}-key.pem`);
    const cert = join(directory, `${basename}-cert.pem`);
    execFileSync("/usr/bin/openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-sha256", "-keyout", key, "-out", cert, "-days", "1", "-config", join(directory, "cert.conf")], { stdio: "ignore" });
    return { certificate: await readFile(cert, "utf8"), privateKey: await readFile(key, "utf8") };
  }
  beforeEach(async () => {
    clock = 1_800_000_000_000;
    directory = await mkdtemp(join(tmpdir(), "moshi-mobile-test-"));
    await writeFile(join(directory, "cert.conf"), "[req]\ndistinguished_name=dn\nx509_extensions=v3\nprompt=no\n[dn]\nCN=Moshi Test\n[v3]\nsubjectAltName=IP:127.0.0.1\nkeyUsage=digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\nbasicConstraints=CA:FALSE\n");
    const certificate = await createCertificate("test");
    let next = 0;
    terminal = { open: vi.fn(async () => ({ connectionId: `pty-${++next}`, transport: "ssh" })), ready: vi.fn(), write: vi.fn(), resize: vi.fn(), close: vi.fn(), onData: (listener) => { output = listener; return () => undefined; }, onExit: (listener) => { exited = listener; return () => undefined; } };
    terminalDiscussion = vi.fn(async () => ({ id: "phone-discussion" }));
    commands = new Map([["host:save", vi.fn(async () => ({}))], ["task:create", vi.fn(async (input) => ({ ...input as object, authRef: "never-send", privateKeyPath: "/secret/path" }))], ["clipboard:write-text", vi.fn()]]);
    files = {
      upload: vi.fn(async (_hostId, _directory, path) => ({ name: "test", size: (await readFile(path)).length })),
      download: vi.fn(async (_hostId, _remotePath, path) => { await writeFile(path, Buffer.from([0, 1, 2, 255])); return { name: "test.bin" }; }),
    };
    serverOptions = { dataDirectory: directory, address: "127.0.0.1", port: 0, ...certificate, name: "test Mac", version: "test", snapshot: () => ({ hosts: [{ id: "h", name: "临时 Mac", address: "127.0.0.1", username: "test", port: 22, online: true, preferredTransport: "mosh" }], tasks: [{ id: "t", title: "跨语言测试", stageID: "todo", sessionID: "s", assistant: "", updatedAt: clock / 1000, note: "", needsAttention: false }], stages: [{ id: "todo", title: "待办" }], sessions: [{ id: "s", hostID: "h", name: "test", kind: "tmux", directory: "/tmp" }], bots: [], messages: [] }), commands, terminal, terminalDiscussion, files, now: () => clock };
    server = new MobileServer(serverOptions);
    await server.start(); token = await pair();
  });
  afterEach(async () => { await server?.stop(); await rm(directory, { recursive: true, force: true }); });

  it("skips workspace construction for result-only and matching device-bound delta reads", async () => {
    const command = "mobile:bot-snapshot";
    commands.set(command, () => ({ unchanged: true }));
    const snapshot = vi.spyOn(serverOptions, "snapshot");
    let version = "one";
    serverOptions.workspaceSourceVersion = () => version;
    const request = (input: object, who = token) => call("/v1/command", { command, ...input }, who);
    expect((await request({ responseMode: "result-only" })).body).toEqual({ result: { unchanged: true } });
    expect(snapshot).not.toHaveBeenCalled();
    const first = (await request({ responseMode: "delta" })).body;
    expect(first).toMatchObject({ workspace: expect.any(Object), sync: { revision: 1 } });
    const delta = { responseMode: "delta", knownWorkspaceRevision: first.workspaceRevision };
    expect((await request(delta)).body).toEqual({
      result: { unchanged: true }, workspaceRevision: first.workspaceRevision, workspaceUnchanged: true,
    });
    expect(snapshot).toHaveBeenCalledTimes(1);
    expect((await request(delta, await pair())).body.workspaceRevision).not.toBe(first.workspaceRevision);
    version = "two";
    expect((await request(delta)).body.workspace).toBeDefined();
    expect((await request({})).body).toMatchObject({ workspace: expect.any(Object), sync: { revision: 4 } });
  });

  it("compresses UTF-8 JSON only for explicit gzip acceptance and sends one header of each name", async () => {
    const result = { text: "多字节".repeat(400) };
    commands.set("mobile:bot-snapshot", () => result);
    const input = { command: "mobile:bot-snapshot" };
    const compressed = await rawCall("/v1/command", input, token, { "Accept-Encoding": "br, GZiP; q=0.5" });
    expect(compressed).toMatchObject({ status: 200, headers: {
      "content-encoding": "gzip", "content-length": String(compressed.data.length), vary: "Accept-Encoding",
    } });
    const inflated = gunzipSync(compressed.data);
    expect(compressed.data.length).toBeLessThan(inflated.length);
    expect(JSON.parse(inflated.toString())).toMatchObject({ result });
    const names = compressed.rawHeaders.filter((_, i) => i % 2 === 0).map((name) => name.toLowerCase());
    expect(new Set(names).size).toBe(names.length);
    for (const encoding of [undefined, "identity", "gzip;q=0", "GZIP; Q=0.000, *", "br, x-gzip", "*"]) {
      const response = await rawCall("/v1/command", input, token, encoding ? { "Accept-Encoding": encoding } : {});
      expect(response.headers["content-encoding"]).toBeUndefined();
      expect(response.headers["content-length"]).toBe(String(response.data.length));
      expect(JSON.parse(response.data.toString())).toMatchObject({ result });
    }
    const small = await rawCall("/v1/health", undefined, token, { "Accept-Encoding": "gzip" });
    expect(small.headers["content-encoding"]).toBeUndefined();
    expect(small.headers["content-length"]).toBe(String(small.data.length));
  });

  it("validates the exact workspace JSON and answers weak or listed matches with an empty 304", async () => {
    serverOptions.snapshot = () => ({ text: "内容".repeat(400) });
    const headers = { "Accept-Encoding": "gzip" };
    const initial = await rawCall("/v1/snapshot", undefined, token, headers);
    expect(initial.status).toBe(200);
    expect(initial.headers["content-encoding"]).toBe("gzip");
    const json = gunzipSync(initial.data);
    const etag = `"${createHash("sha256").update(json).digest("hex").slice(0, 24)}"`;
    expect(initial.headers.etag).toBe(etag);
    for (const value of [etag, `"other", W/${etag}, "unused"`]) {
      const unchanged = await rawCall("/v1/snapshot", undefined, token, { ...headers, "If-None-Match": value });
      expect(unchanged).toMatchObject({ status: 304, headers: { etag, "cache-control": "no-store", vary: "Accept-Encoding" } });
      expect(unchanged.data).toHaveLength(0);
      expect(unchanged.headers["content-type"]).toBeUndefined();
      expect(unchanged.headers["content-encoding"]).toBeUndefined();
      expect(Number(unchanged.headers["content-length"] ?? 0)).toBe(0);
    }
    const next = await call("/v1/snapshot");
    expect(next.body.sync.revision).toBe(JSON.parse(json.toString()).sync.revision + 1);
  });

  it("invalidates snapshot validators when workspace data, metadata or the sync revision changes", async () => {
    let response = await rawCall("/v1/snapshot");
    for (const change of [
      () => { serverOptions.snapshot = () => ({ tasks: ["new"] }); },
      () => { commands.set("mobile:bot-snapshot", () => ({})); },
      () => { serverOptions.name = "renamed Mac"; },
      () => { serverOptions.version = "updated"; },
      () => call("/v1/command", { command: "mobile:bot-snapshot" }),
    ]) {
      await change();
      const etag = response.headers.etag!;
      response = await rawCall("/v1/snapshot", undefined, token, { "If-None-Match": etag });
      expect(response.status).toBe(200);
      expect(response.headers.etag).not.toBe(etag);
    }
  });

  it("reuses unchanged workspace bytes and serializes a changed projection once, including on a validator miss", async () => {
    const task = { title: "first", note: "内容".repeat(500), sessionID: undefined };
    const workspace = { tasks: [task], sessions: [] };
    serverOptions.snapshot = () => ({ ...workspace });
    const stringify = vi.spyOn(JSON, "stringify");
    const encodings = () => stringify.mock.calls.filter(([value]) => value && typeof value === "object" && "workspace" in value);
    try {
      const initial = await rawCall("/v1/snapshot");
      const validators = { "If-None-Match": initial.headers.etag };
      expect(encodings()).toHaveLength(1);
      expect((await rawCall("/v1/snapshot", undefined, token, validators)).status).toBe(304);
      expect(encodings()).toHaveLength(1);
      task.title = "edited in place";
      const changed = await rawCall("/v1/snapshot", undefined, token, validators);
      expect(changed.status).toBe(200);
      expect(encodings()).toHaveLength(2);
      expect(changed.headers.etag).toBe(`"${createHash("sha256").update(changed.data).digest("hex").slice(0, 24)}"`);
      expect(JSON.parse(changed.data.toString())).toMatchObject({ workspace: { tasks: [{ title: task.title }] }, sync: { revision: 2 } });
      const stale = await rawCall("/v1/snapshot", undefined, token, validators);
      expect(JSON.parse(stale.data.toString()).sync.revision).toBe(3);
      expect(encodings()).toHaveLength(2);
      serverOptions.snapshot = () => ({ sessions: [], tasks: [task] });
      const reordered = await rawCall("/v1/snapshot", undefined, token, { "If-None-Match": stale.headers.etag });
      expect(reordered.status).toBe(200);
      expect(Object.keys(JSON.parse(reordered.data.toString()).workspace)).toEqual(["sessions", "tasks"]);
      expect(encodings()).toHaveLength(3);
    } finally { stringify.mockRestore(); }
  });

  it("returns a conditional Bot snapshot through a no-argument registry handler", async () => {
    const snapshotVersion = "a".repeat(24);
    const snapshot = { snapshotVersion, bots: [{ name: "Moshi" }] };
    commands.set("mobile:bot-snapshot", () => snapshot);
    const request = { command: "mobile:bot-snapshot" };
    expect((await call("/v1/command", request)).body.result).toEqual(snapshot);
    expect((await call("/v1/command", { ...request, input: { sinceVersion: snapshotVersion } })).body.result)
      .toEqual({ unchanged: true, snapshotVersion });
  });

  it("preserves phone snapshot options across a registry that only forwards desktop fields", async () => {
    const store = new DailyChatStore(directory);
    const chatId = randomUUID(), turnId = randomUUID();
    const at = new Date(clock).toISOString();
    const photo = { name: "photo.png", data: "AA==", mimeType: "image/png" };
    await store.createRecord({
      id: chatId, driver: "api", binding: { kind: "api", provider: "openai", model: "test", endpointFingerprint: "test", endpointHost: "example.com" },
      draftId: "draft", title: "Photo", pinned: false, createdAt: at, updatedAt: at, lastReplySeq: 0, readReplySeq: 0,
    }, { kind: "user", state: "accepted", turnId, clientMessageId: "first", attempt: 1, at, text: "Photo", images: [photo] });
    const service = new DailyChatService({
      store, models: vi.fn(), createAdapter: vi.fn(),
      promoteDeps: { isLocalHost: vi.fn(), prepareTargetDirectory: vi.fn(), startWorkspaceChat: vi.fn(), startTerminalSession: vi.fn() },
    });
    commands.set(dailyChatChannels.snapshot, (value) => {
      const { chatId, includeImages } = value as DailyChatSnapshotRequest;
      return service.snapshot({ chatId, includeImages });
    });
    try {
      const snapshot = (fields: Partial<DailyChatSnapshotRequest> = {}) =>
        call("/v1/command", { command: dailyChatChannels.snapshot, input: { chatId, includeImages: true, ...fields } });
      const [filtered, full] = await Promise.all([snapshot({ excludeImageEventIds: [`user:${turnId}`] }), snapshot()]);
      expect(filtered.body.result).toMatchObject({ imagesByEvent: {}, snapshot: { events: [{ id: `user:${turnId}` }] } });
      expect(full.body.result.imagesByEvent).toEqual({ [`user:${turnId}`]: [photo] });
      const snapshotVersion = full.body.result.snapshotVersion;
      const [unchanged, desktop] = await Promise.all([snapshot({ sinceVersion: snapshotVersion }), service.snapshot({ chatId, includeImages: true })]);
      expect(unchanged.body.result).toEqual({ unchanged: true, chatId, snapshotVersion, lastReplySeq: 0 });
      expect(desktop.imagesByEvent).toEqual({ [`user:${turnId}`]: [photo] });
    } finally {
      await service.closeAll();
    }
  });
  it("advertises a configured Tailscale HTTPS name while binding the private address", async () => {
    await server.stop();
    server = new MobileServer({ ...serverOptions, publicHost: "temporary.tailnet.ts.net" });
    await server.start();
    const invitation = new URL(server.createPairing());
    expect(new URL(invitation.searchParams.get("url")!).hostname).toBe("temporary.tailnet.ts.net");
    expect(server.url).toMatch(/^https:\/\/temporary\.tailnet\.ts\.net:\d+$/u);
  });

  it("advertises both pinned TLS endpoints to a relay-paired phone and revokes its direct access", async () => {
    await server.stop();
    const lan = await createCertificate("lan");
    const relayFingerprint = "a".repeat(64);
    const notifications = new MobileNotifications(directory, () => ({}) as AppSnapshot, { send: vi.fn() }, () => clock);
    Object.assign(serverOptions, { lanAddress: "127.0.0.1", lanCertificate: lan.certificate, lanPrivateKey: lan.privateKey,
      relayFingerprint, notifications, onRelayAllowlistChanged: async () => undefined });
    server = new MobileServer(serverOptions);
    await server.start();
    const pairing = new URL(await server.createRelayPairing({ serverId: "test", url: "wss://relay.invalid/ws", publicKeyB64Url: "unused" }));
    const mux = muxPair();
    const deviceMux = muxPair();
    server.attachRelaySession(mux.server, { kind: "interactive", deviceId: "pairing", connectionId: "pairing-test" });
    const agent = new Agent();
    const relayAgent = new Agent();
    relayAgent.createConnection = () => new MuxStreamSocket(deviceMux.client.open(), "route-switch") as unknown as Socket;
    const lanAgent = new HttpsAgent({ keepAlive: true, ca: lan.certificate });
    agent.createConnection = () => new MuxStreamSocket(mux.client.open(), "pairing-test") as unknown as Socket;
    try {
      const payload = JSON.stringify({ code: pairing.searchParams.get("code"), name: "Relay phone" });
      const { deviceId, token: relayToken, relayAccessToken } = await new Promise<{ deviceId: string; token: string; relayAccessToken: string }>((resolve, reject) => {
        const req = httpRequest({ agent, path: "/v1/pair", method: "POST",
          headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) } }, (res) => {
          res.setEncoding("utf8");
          let data = "";
          res.on("data", (chunk: string) => { data += chunk; });
          res.once("error", reject);
          res.once("end", () => res.statusCode === 200 ? resolve(JSON.parse(data)) : reject(new Error(`Pairing returned ${res.statusCode}`)));
        });
        req.once("error", reject);
        req.end(payload);
      });
      const snapshot = await rawCall("/v1/snapshot", undefined, relayToken);
      expect(snapshot.status).toBe(200);
      expect(snapshot.headers.etag).toBe(`"${createHash("sha256").update(snapshot.data).digest("hex").slice(0, 24)}"`);
      const envelope = JSON.parse(snapshot.data.toString());
      expect(envelope.capabilities).toEqual(expect.arrayContaining(["mobile:direct-upgrade", "mobile:events"]));
      const fingerprint = (certificate: string) => createHash("sha256").update(new X509Certificate(certificate).raw).digest("hex");
      expect(envelope.directEndpoints).toEqual([
        { kind: "lan", url: expect.stringMatching(/^https:\/\/127\.0\.0\.1:\d+$/u), fingerprint: fingerprint(lan.certificate) },
        { kind: "tailscale", url: server.url, fingerprint: fingerprint(serverOptions.certificate!) },
      ]);
      const lanUrl = envelope.directEndpoints[0].url;
      const onLan = await rawCall("/v1/snapshot", undefined, relayToken, { "If-None-Match": snapshot.headers.etag }, lanUrl);
      expect(onLan.status).toBe(304);
      expect((await rawCall("/v1/snapshot", undefined, relayAccessToken, {}, lanUrl)).status).toBe(401);
      serverOptions.relayFingerprint = "b".repeat(64);
      expect((await rawCall("/v1/snapshot", undefined, relayToken, {}, lanUrl)).status).toBe(401);
      serverOptions.relayFingerprint = relayFingerprint;
      server.attachRelaySession(deviceMux.server, { kind: "interactive", deviceId, connectionId: "route-switch" });
      const opened = await rawCall("/v1/terminal/open", { ...terminalInput, requestId: "route-switch" }, relayToken, {}, lanUrl);
      expect(opened.status).toBe(200);
      const { connectionId } = JSON.parse(opened.data.toString());
      const path = terminalStreamPath(connectionId, 0);
      const viaRelay = await new Promise<ReturnType<typeof trackTerminalFrames>>((resolve, reject) => {
        const req = httpRequest({ agent: relayAgent, path, headers: { Authorization: `Bearer ${relayToken}` } },
          (res) => resolve(trackTerminalFrames(res)));
        req.once("error", reject);
        req.end();
      });
      expect(viaRelay.response.statusCode).toBe(200);
      expect(viaRelay.response.headers["transfer-encoding"]).toBe("chunked");
      await vi.waitFor(() => expect(viaRelay.frames).toMatchObject([{ type: 4, cursor: 0n }]));
      for (const url of [server.url, lanUrl]) {
        const direct = await openTerminalFrames(path, relayToken, url);
        expect(direct.response.statusCode).toBe(200);
        expect(direct.response.headers["transfer-encoding"]).toBe("chunked");
        await vi.waitFor(() => expect(direct.frames).toMatchObject([{ type: 4, cursor: 0n }]));
        direct.response.destroy();
        await direct.closed;
      }
      await viaRelay.closed;
      expect(terminal.open).toHaveBeenCalledTimes(1);
      const registration = await rawCall("/v1/notifications/register", {
        kind: "bot_needs_you", bundle: "com.misterraindrop.moshi.ios.dev", sandbox: true, token: "c".repeat(64),
      }, relayToken, {}, lanUrl);
      expect(registration.status).toBe(200);
      expect(JSON.parse(await readFile(join(directory, "mobile-push.json"), "utf8"))).toMatchObject([{ macFingerprint: relayFingerprint }]);
      const stream = await openEvents(relayToken, lanUrl);
      expect(stream.response.statusCode).toBe(200);
      const freeSocket = once(lanAgent, "free");
      await new Promise<void>((resolve, reject) => {
        const req = request(lanUrl + "/v1/snapshot", { agent: lanAgent, headers: { Authorization: `Bearer ${relayToken}` } }, (res) => {
          res.once("end", resolve);
          res.once("error", reject);
          res.resume();
        });
        req.once("error", reject);
        req.end();
      });
      const [socket] = await freeSocket;
      const idleClosed = once(socket, "close");
      expect(server.isDeviceAuthorized(deviceId)).toBe(true);
      await server.revokeDevice(deviceId);
      await Promise.all([stream.closed, idleClosed]);
      expect(server.isDeviceAuthorized(deviceId)).toBe(false);
      expect((await rawCall("/v1/snapshot", undefined, relayToken, {}, lanUrl)).status).toBe(401);
      expect((await call("/v1/snapshot", undefined, relayToken)).status).toBe(401);
      expect((await call("/v1/snapshot")).status).toBe(200);
      await server.stop();
      expect(server.directEndpoints()).toEqual([]);
      await expect(rawCall("/v1/health", undefined, "", {}, lanUrl)).rejects.toMatchObject({ code: "ECONNREFUSED" });
    } finally {
      lanAgent.destroy();
      relayAgent.destroy();
      deviceMux.client.close();
      agent.destroy();
      mux.client.close();
    }
  });

  it("keeps Tailscale available when the LAN listener cannot bind", async () => {
    const port = Number(new URL(server.url).port);
    await server.stop();
    server = new MobileServer({ ...serverOptions, port, lanAddress: "127.0.0.1", lanPort: port,
      lanCertificate: serverOptions.certificate, lanPrivateKey: serverOptions.privateKey });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      await server.start();
      expect(warn).toHaveBeenCalledWith("局域网手机端口不可用", expect.objectContaining({ code: "EADDRINUSE" }));
      expect((await call("/v1/snapshot")).body.directEndpoints).toEqual([
        { kind: "tailscale", url: server.url, fingerprint: expect.stringMatching(/^[a-f0-9]{64}$/u) },
      ]);
    } finally { warn.mockRestore(); }
  });

  it("flushes hello and broadcasts the latest NDJSON event per type or chat ID", async () => {
    let emit!: (event: MobilePushEvent) => void;
    const off = vi.fn();
    await server.stop();
    server = new MobileServer({ ...serverOptions, subscribeEvents: (listener) => { emit = listener; return off; } });
    await server.start();
    expect((await call("/v1/events", undefined, "")).status).toBe(401);
    const streams = await Promise.all([openEvents(), openEvents(await pair())]);
    const hello = { type: "hello", ts: clock };
    for (const { response } of streams) {
      expect(response.statusCode).toBe(200);
      expect(response.headers).toMatchObject({ "content-type": "application/x-ndjson; charset=utf-8", "cache-control": "no-store",
        "x-content-type-options": "nosniff" });
      expect(response.headers["content-encoding"]).toBeUndefined();
      expect(response.complete).toBe(false);
    }
    await vi.waitFor(() => { for (const stream of streams) expect(stream.frames).toEqual([hello]); });

    const latest: MobilePushEvent[] = [{ type: "workspace", revision: 2 }, { type: "bot", revision: 2 },
      { type: "daily-chat", chatId: "a", revision: 2 }, { type: "daily-chat", chatId: "b" }, { type: "daily-chat" }];
    for (const event of latest) { emit({ ...event, revision: 1 }); emit(event); }
    for (const stream of streams) expect(stream.frames).toEqual([hello]);
    await vi.waitFor(() => { for (const stream of streams) expect(stream.frames).toEqual([hello, ...latest]); });
    emit({ type: "workspace", revision: 3 });
    await vi.waitFor(() => {
      for (const stream of streams) expect(stream.frames).toEqual([hello, ...latest, { type: "workspace", revision: 3 }]);
    });

    await server.stop();
    await Promise.all(streams.map(({ closed }) => closed));
    expect(off).toHaveBeenCalledOnce();
  });

  it("evicts only the oldest stream for a device and closes its remaining streams on revocation", async () => {
    await server.stop();
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      await server.start();
      const deviceId = server.pairedDevices[0]!.id;
      const otherToken = await pair();
      const first = await openEvents();
      const other = await openEvents(otherToken);
      const second = await openEvents();
      const third = await openEvents();
      await first.closed;
      for (const stream of [other, second, third]) expect(stream.response.destroyed).toBe(false);
      await server.revokeDevice(deviceId);
      await Promise.all([second.closed, third.closed]);
      expect((await call("/v1/events")).status).toBe(401);
      expect(other.response.destroyed).toBe(false);
    } finally {
      await server.stop();
      vi.useRealTimers();
    }
  });

  it("sends 25-second keepalives and closes an expired stream at the next authorization check", async () => {
    await server.stop();
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      await server.start();
      const stream = await openEvents();
      const hello = { type: "hello", ts: clock };
      await vi.waitFor(() => expect(stream.frames).toEqual([hello]));
      clock += 25_000;
      vi.advanceTimersByTime(25_000);
      await vi.waitFor(() => expect(stream.frames).toEqual([hello, { type: "ping", ts: clock }]));
      clock = server.pairedDevices[0]!.expiresAt;
      expect(stream.response.destroyed).toBe(false);
      vi.advanceTimersByTime(1_000);
      await stream.closed;
      expect((await call("/v1/events")).status).toBe(401);
    } finally {
      await server.stop();
      vi.useRealTimers();
    }
  });
  it("includes an already-buffered terminal snapshot in opt-in opens and resumes after its cursor", async () => {
    vi.mocked(terminal.ready).mockImplementation((connectionId) => {
      output({ connectionId, data: "snapshot", reset: true });
      output({ connectionId, data: " initial delta" });
    });
    const opened = await call("/v1/terminal/open", { ...terminalInput, requestId: "opt-in", initialOutput: 1 });
    expect(opened.body).toMatchObject({ attachmentId: expect.any(String), generation: expect.any(String), resumed: false });
    expect(opened.body.initialOutput).toEqual({ cursor: 2, data: "\x18\x1bcsnapshot initial delta" });
    output({ connectionId: opened.body.connectionId, data: " later delta" });
    const next = await call("/v1/terminal/poll", { connectionID: opened.body.connectionId, cursor: 2, resync: 1 });
    expect(next.body).toEqual({ cursor: 3, data: " later delta" });

    const legacy = await call("/v1/terminal/open", { ...terminalInput, sessionID: "legacy-session", requestId: "legacy" });
    expect(legacy.body.initialOutput).toBeUndefined();
    expect((await call("/v1/terminal/poll", { connectionID: legacy.body.connectionId, cursor: 0 })).body.data)
      .toBe("\x18\x1bcsnapshot initial delta");
  });
  it("caps direct TLS initial output by its JSON-encoded size", async () => {
    const limit = 128 * 1024;
    const screen = "\x1b[31m😀\n".repeat(10_000) + "latest screen";
    expect(Buffer.byteLength(screen)).toBeLessThan(limit);
    expect(Buffer.byteLength(JSON.stringify(screen))).toBeGreaterThan(limit);
    vi.mocked(terminal.ready).mockImplementation((connectionId) => output({ connectionId, data: screen, reset: true }));

    const opened = await call("/v1/terminal/open", { ...terminalInput, requestId: "large-direct-output", initialOutput: 1 });
    expect(opened).toMatchObject({ status: 200, body: { initialOutput: { cursor: 1, truncated: true } } });
    const data = opened.body.initialOutput.data;
    expect(Buffer.byteLength(JSON.stringify(data))).toBeLessThanOrEqual(limit);
    expect(Buffer.byteLength(JSON.stringify(data))).toBeGreaterThan(48 * 1024);
    expect(screen.endsWith(data)).toBe(true);
    expect(data.endsWith("latest screen")).toBe(true);
  });
  it("keeps a daemon truncation flag even when the initial text fits, without marking later deltas", async () => {
    vi.mocked(terminal.ready).mockImplementation((connectionId) => {
      output({ connectionId, data: "tail", reset: true, scrollbackTruncated: true });
    });
    const opened = await call("/v1/terminal/open", { ...terminalInput, requestId: "short-tail", initialOutput: 1 });
    expect(opened.body.initialOutput).toEqual({ cursor: 1, data: "\x18\x1bctail", truncated: true });
    const connectionID = opened.body.connectionId;
    expect((await call("/v1/terminal/poll", { connectionID, cursor: 0 })).body.truncated).toBe(true);
    output({ connectionId: connectionID, data: "live" });
    expect((await call("/v1/terminal/poll", { connectionID, cursor: 1 })).body).toEqual({ cursor: 2, data: "live" });
  });
  it("shares the daemon screen, subscribes once and cuts replay at its actual marker", async () => {
    const openMirror = vi.spyOn(TerminalMirrors.prototype, "open");
    const unsubscribe = vi.fn();
    const onShellEvent = vi.fn(() => unsubscribe);
    const connectionId = "pty-1";
    const captureViewport = vi.fn(async (_layered: boolean, cut: () => void) => {
      output({ connectionId, data: "before" });
      cut();
      output({ connectionId, data: "after" });
      return { snapshot: {
        cols: 80, rows: 24, scrollbackLines: 0, cwd: null, rehydrateSequences: "", scrollbackAnsi: "", snapshotAnsi: "before",
        modes: { bracketedPaste: false, alternateScreen: false, mouseTracking: false, applicationCursor: false, kittyKeyboardFlags: 0 },
      } };
    });
    const authority = { onShellEvent, captureViewport, readScreenText: vi.fn(), getModes: vi.fn(), readHistoryPage: vi.fn() };
    terminal.authorityScreen = () => authority;
    vi.mocked(terminal.ready).mockImplementation(() => output({ connectionId, data: "start", reset: true }));
    try {
      const input = { ...terminalInput, attachmentId: "phone-view", requestId: "first" };
      await call("/v1/terminal/open", input);
      const resumed = await call("/v1/terminal/open", { ...input, requestId: "next" });
      expect(resumed.body.initialOutput).toMatchObject({ cursor: 2, reset: true, data: "before" });
      expect(captureViewport).toHaveBeenCalledWith(false, expect.any(Function), mirrorScrollback);
      expect((await call("/v1/terminal/poll", { connectionID: connectionId, cursor: 2 })).body).toEqual({ cursor: 3, data: "after" });
      expect(openMirror).not.toHaveBeenCalled();
      expect(onShellEvent).toHaveBeenCalledOnce();
      await call("/v1/terminal/close", { connectionID: connectionId });
      expect(unsubscribe).toHaveBeenCalledOnce();
    } finally { openMirror.mockRestore(); }
  });
  it("discards a late terminal after its host closed without invalidating a new attachment", async () => {
    let release!: () => void;
    vi.mocked(terminal.open).mockImplementationOnce(() => new Promise((resolve) => {
      release = () => resolve({ connectionId: "stale", transport: "ssh" });
    }));
    const open = () => call("/v1/terminal/open", { ...terminalInput, requestId: randomUUID() });
    const pending = open();
    await vi.waitFor(() => expect(terminal.open).toHaveBeenCalledOnce());
    server.closeHost(terminalInput.hostID);
    const fresh = await open();
    release();
    expect((await pending).status).toBe(401);
    expect(fresh.status).toBe(200);
    expect(terminal.close).toHaveBeenCalledExactlyOnceWith("stale");
    expect(terminal.ready).toHaveBeenCalledExactlyOnceWith(fresh.body.connectionId);
    expect((await open()).body.connectionId).toBe(fresh.body.connectionId);
    expect(terminal.open).toHaveBeenCalledTimes(2);
  });
  it("reuses one attachable stream across new request IDs and only resizes it when the grid changes", async () => {
    const input = { ...terminalInput, requestId: "original-attachment", attachmentId: "phone-view" };
    const opened = await call("/v1/terminal/open", input);
    expect(opened).toMatchObject({ status: 200, body: { connectionId: "pty-1", transport: "ssh", attachmentId: "phone-view", resumed: false } });
    expect(await call("/v1/terminal/open", input)).toEqual(opened);
    expect(await call("/v1/terminal/open", { ...input, columns: 100, rows: 30 })).toEqual(opened);
    expect((await call("/v1/terminal/open", { ...input, sessionID: "different-session" })).status).toBe(409);

    for (let index = 0; index < 6; index++) {
      const retry = await call("/v1/terminal/open", { ...terminalInput, requestId: `retry-${index}`, columns: 100, rows: 30,
        attachmentId: index === 0 ? input.attachmentId : undefined,
      });
      expect(retry).toMatchObject({ status: 200, body: { ...opened.body, initialOutput: { reset: true, truncated: false } } });
    }
    expect(terminal.open).toHaveBeenCalledTimes(1);
    expect(terminal.ready).toHaveBeenCalledTimes(1);
    expect(terminal.close).not.toHaveBeenCalled();
    expect(terminal.resize).toHaveBeenCalledExactlyOnceWith("pty-1", 100, 30);
  });
  it.each([
    { error: new Error("PTY temporarily unavailable"), status: 400, code: undefined },
    { error: new TerminalSessionEndedError(), status: 404, code: "terminal_session_missing" },
  ])("allows failed open receipts (HTTP $status) to be retried once the target is attachable", async ({ error, status, code }) => {
    const input = { ...terminalInput, requestId: "retry-missing-session" };
    vi.mocked(terminal.open).mockRejectedValueOnce(error);
    const failure = await call("/v1/terminal/open", input);
    expect(failure.status).toBe(status);
    expect(failure.body.code).toBe(code);
    const opened = await call("/v1/terminal/open", input);
    expect(opened).toMatchObject({ status: 200, body: { connectionId: "pty-1" } });
    expect(await call("/v1/terminal/open", input)).toEqual(opened);
    expect(terminal.open).toHaveBeenCalledTimes(2);
  });
  it("distinguishes an expired attachment from a missing workspace session on every terminal read route", async () => {
    const input = { ...terminalInput, requestId: "expired-attachment" };
    const { body: { connectionId } } = await call("/v1/terminal/open", input);
    await call("/v1/terminal/close", { connectionID: connectionId });
    const expired = { status: 404, body: { code: "terminal_attachment_expired" } };
    expect(await call("/v1/terminal/open", input)).toMatchObject(expired);
    expect(await call(terminalStreamPath(connectionId, 0))).toMatchObject(expired);
    expect(await call("/v1/terminal/poll", { connectionID: connectionId, cursor: 0 })).toMatchObject(expired);
    expect(await call("/v1/terminal/open", { ...input, requestId: "replacement-attachment" })).toMatchObject({
      status: 200, body: { connectionId: "pty-2" },
    });
  });
  it("coalesces concurrent attachable opens before their PTY is ready", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    vi.mocked(terminal.open).mockImplementation(async () => { await gate; return { connectionId: "one-pty", transport: "ssh" }; });
    const opens = Array.from({ length: 6 }, (_, index) => call("/v1/terminal/open", { ...terminalInput, requestId: `overlap-${index}` }));
    try {
      await vi.waitFor(() => expect(server["requests"].size).toBe(opens.length));
      expect(terminal.open).toHaveBeenCalledTimes(1);
    } finally { release(); }
    const results = await Promise.all(opens);
    for (const result of results) expect(result).toMatchObject({ status: 200, body: { connectionId: "one-pty", generation: results[0]!.body.generation } });
    expect(terminal.ready).toHaveBeenCalledTimes(1);
  });
  it("resumes with only the chunks after the saved cursor", async () => {
    vi.mocked(terminal.ready).mockImplementation((connectionId) => {
      output({ connectionId, data: "snapshot", reset: true });
      output({ connectionId, data: " already seen" });
    });
    const { body: opened } = await call("/v1/terminal/open", { ...terminalInput, requestId: "open-for-delta", initialOutput: 1 });
    const resume = { ...terminalInput, attachmentId: opened.attachmentId, generation: opened.generation };
    output({ connectionId: opened.connectionId, data: " unseen" });
    output({ connectionId: opened.connectionId, data: " output" });
    expect(await call("/v1/terminal/open", { ...resume, requestId: "resume-delta", lastCursor: opened.initialOutput.cursor })).toEqual({
      status: 200, body: { ...opened, resumed: true, initialOutput: { cursor: 4, data: " unseen output", reset: false, truncated: false } },
    });
    expect((await call("/v1/terminal/open", { ...resume, requestId: "resume-from-zero", lastCursor: 0 })).body.initialOutput)
      .toEqual({ cursor: 4, data: "\x18\x1bcsnapshot already seen unseen output", reset: false, truncated: false });
    expect((await call("/v1/terminal/open", { ...resume, requestId: "resume-current", lastCursor: 4 })).body.initialOutput)
      .toEqual({ cursor: 4, data: "", reset: false, truncated: false });
    expect(terminal.open).toHaveBeenCalledTimes(1);
  });
  it.each(["wrong generation", "missing cursor", "future cursor", "discarded cursor"])("returns the current screen for a %s", async (reason) => {
    vi.mocked(terminal.ready).mockImplementation((connectionId) => output({ connectionId, data: "old screen", reset: true }));
    const { body: opened } = await call("/v1/terminal/open", { ...terminalInput, requestId: "open-for-reset" });
    const dropped = reason === "discarded cursor";
    const redraw = "\x1b[2J\x1b[Hcurrent screen";
    output({ connectionId: opened.connectionId, data: dropped ? "\x1b[0m".repeat(500_001) + redraw : redraw });
    const result = await call("/v1/terminal/open", { ...terminalInput, requestId: "resume-for-reset",
      attachmentId: opened.attachmentId, generation: reason === "wrong generation" ? "wrong" : opened.generation,
      lastCursor: reason === "missing cursor" ? undefined : reason === "future cursor" ? 3 : 1,
    });
    expect(result).toMatchObject({ status: 200, body: { ...opened,
      initialOutput: { cursor: 2, data: expect.stringContaining("current screen"), reset: true, truncated: false },
    } });
    expect(result.body.initialOutput.data).not.toContain("old screen");
    expect(terminal.open).toHaveBeenCalledTimes(1);
    if (dropped) {
      output({ connectionId: opened.connectionId, data: " next" });
      expect((await call("/v1/terminal/open", { ...terminalInput, requestId: "resume-at-ring-boundary", generation: opened.generation, lastCursor: 2 })).body)
        .toMatchObject({ resumed: true, initialOutput: { cursor: 3, data: " next", reset: false, truncated: false } });
    }
  });
  it("keeps attachment IDs scoped to device, host and session and replaces exited streams", async () => {
    const snapshot = serverOptions.snapshot;
    serverOptions.snapshot = () => {
      const workspace = snapshot() as { sessions: Array<{ id: string; hostID: string; kind: string }> };
      return { ...workspace, sessions: [...workspace.sessions, { id: "s", hostID: "other-host", kind: "tmux" },
        { id: "other-session", hostID: "h", kind: "tmux" }] };
    };
    const input = { ...terminalInput, attachmentId: "shared-id" };
    const { body: first } = await call("/v1/terminal/open", { ...input, requestId: "scoped-open" });
    const another = await pair();
    for (const result of [
      await call("/v1/terminal/open", { ...input, requestId: "scoped-open" }, another),
      await call("/v1/terminal/open", { ...input, hostID: "other-host", requestId: "other-host" }),
      await call("/v1/terminal/open", { ...input, sessionID: "other-session", requestId: "other-session" }),
    ]) {
      expect(result).toMatchObject({ status: 200, body: { attachmentId: input.attachmentId, resumed: false } });
      expect(result.body.connectionId).not.toBe(first.connectionId);
      expect(result.body.generation).not.toBe(first.generation);
    }
    exited({ connectionId: first.connectionId, exitCode: 0 });
    const replacement = await call("/v1/terminal/open", { ...input, requestId: "after-exit", generation: first.generation, lastCursor: 0 });
    expect(replacement).toMatchObject({ status: 200, body: { connectionId: "pty-5", attachmentId: input.attachmentId, resumed: false } });
    expect(replacement.body.generation).not.toBe(first.generation);
  });
  it("retains detached streams for ten minutes and closes explicit detaches immediately", async () => {
    const { body: opened } = await call("/v1/terminal/open", { ...terminalInput, requestId: "retained-open" });
    const { connectionId, generation, attachmentId } = opened;
    clock += 599_999;
    server["cleanup"]();
    expect(terminal.close).not.toHaveBeenCalled();
    expect(await call("/v1/terminal/open", { ...terminalInput, requestId: "return-from-background", attachmentId, generation, lastCursor: 0 }))
      .toMatchObject({ status: 200, body: { connectionId, generation, resumed: true } });
    clock += 599_999;
    server["cleanup"]();
    expect(terminal.close).not.toHaveBeenCalled();
    clock += 1;
    server["cleanup"]();
    expect(terminal.close).toHaveBeenCalledExactlyOnceWith(connectionId);
    const replacement = await call("/v1/terminal/open", { ...terminalInput, requestId: "after-expiry", generation, lastCursor: 0 });
    expect(replacement).toMatchObject({ status: 200, body: { connectionId: "pty-2", resumed: false } });
    expect(replacement.body.generation).not.toBe(generation);
    expect((await call("/v1/terminal/close", { connectionID: replacement.body.connectionId })).status).toBe(200);
    expect(terminal.close).toHaveBeenLastCalledWith(replacement.body.connectionId);
  });
  it("numbers snapshots at capture time across reads, slow commands and duplicate receipts", async () => {
    const initial = (await call("/v1/snapshot")).body;
    expect(initial.sync.instanceID).toMatch(/^[a-f0-9-]{36}$/u);
    expect(initial.sync.revision).toBe(1);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const create = vi.fn(async () => { await gate; return { id: "created" }; });
    commands.set("task:create", create);
    const body = { command: "task:create", input: {}, requestId: "ordered-create" };
    const slow = call("/v1/command", body);
    try {
      await vi.waitFor(() => expect(create).toHaveBeenCalledTimes(1));
      const during = (await call("/v1/snapshot")).body;
      expect(during.sync).toEqual({ ...initial.sync, revision: 2 });
    } finally { release(); }
    const completed = await slow;
    expect(completed.status).toBe(200);
    expect(completed.body.sync).toEqual({ ...initial.sync, revision: 3 });
    expect((await call("/v1/command", body)).body.sync).toEqual({ ...initial.sync, revision: 4 });
    expect(create).toHaveBeenCalledTimes(1);
    clock -= 60_000;
    expect((await call("/v1/snapshot")).body.sync).toEqual({ ...initial.sync, revision: 5 });
  });
  it("deduplicates a retried command independently of JSON object key order", async () => {
    const requestId = randomUUID();
    const one = await call("/v1/command", { requestId, command: "task:create", input: { title: "same", note: "nested" } });
    const duplicate = await call("/v1/command", { input: { note: "nested", title: "same" }, command: "task:create", requestId });
    expect(duplicate.status).toBe(200);
    expect(duplicate.body.result).toEqual(one.body.result);
    expect((await call("/v1/command", { requestId, command: "task:create", input: { title: "changed" } })).status).toBe(409);
    expect(commands.get("task:create")).toHaveBeenCalledOnce();
  });
  it("fails closed when revocation cannot be saved and resumes only after retry", async () => {
    const path = join(directory, "devices.json");
    const backup = join(directory, "device-fixture.json");
    await rename(path, backup);
    await mkdir(path);
    await expect(server.revokeAll()).rejects.toThrow("无法保存手机授权撤销");
    expect(server.authorizationBlocked).toBe(true);
    expect((await call("/v1/snapshot")).status).toBe(503);
    expect(() => server.createPairing()).toThrow();
    await rm(path, { recursive: true });
    await rename(backup, path);
    await server.revokeAll();
    expect(server.authorizationBlocked).toBe(false);
    expect(await readFile(path, "utf8")).toBe("[]");
    expect((await call("/v1/snapshot")).status).toBe(401);
  });
  it.each(["truncated JSON", "invalid device ID"])("keeps HTTPS authorized with %s in relay-devices.json and recovers by revoking all", async (damage) => {
    const relayPath = join(directory, "relay-devices.json");
    const fingerprint = "a".repeat(64);
    await server.stop();
    await writeFile(relayPath, damage === "truncated JSON" ? "[{" : JSON.stringify([{
      id: "invalid device/id", name: "Invalid", hash: "b".repeat(64), identityScope: fingerprint,
      relayAccessHash: "c".repeat(64), expiresAt: clock + 60_000,
    }]));
    const disconnect = vi.fn();
    server = new MobileServer({ ...serverOptions, relayFingerprint: fingerprint, onRelayAllowlistChanged: async () => {}, onRelayDisconnectDevice: disconnect });
    await server.start();
    expect(server.authorizationBlocked).toBe(true);
    expect((await call("/v1/snapshot")).status).toBe(200);
    expect(server.relayAllowlist()).toEqual({ devices: [] });
    const endpoint = { serverId: "test", url: "wss://relay.invalid/ws", publicKeyB64Url: "unused" };
    await expect(server.createRelayPairing(endpoint)).rejects.toThrow("中继尚未连接");
    await server.revokeAll();
    expect(disconnect).toHaveBeenCalledExactlyOnceWith("revoked", undefined);
    expect(server.authorizationBlocked).toBe(false);
    expect(await readFile(relayPath, "utf8")).toBe("[]");
    expect(await readFile(join(directory, "devices.json"), "utf8")).toBe("[]");
    expect((await call("/v1/snapshot")).status).toBe(401);
    await expect(server.createRelayPairing(endpoint)).resolves.toMatch(/^moshi:\/\/pair\?/);
    await server.stop();
    expect(disconnect).toHaveBeenLastCalledWith("shutdown", undefined);
  });
  it("never pushes to a revoked device after a failed APNs write and restart", async () => {
    const sender = { send: vi.fn(async (_target: PushRegistration) => 200) };
    const snapshot = () => ({ hosts: [{ host: { id: "h" }, runtimeState: "online", sessions: [
      { id: "s", runtimeState: "working", displayName: "Test session" },
    ] }] }) as unknown as AppSnapshot;
    const createNotifications = () => new MobileNotifications(directory, snapshot, sender, () => clock, {
      isAuthorized: (id) => server.isDeviceAuthorized(id),
    });
    const push = createNotifications();
    const restart = createNotifications();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      await server.stop();
      server = new MobileServer({ ...serverOptions, notifications: push });
      await server.start();
      const revoked = server.pairedDevices[0]!.id;
      await pair();
      const healthy = server.pairedDevices.find(({ id }) => id !== revoked)!.id;
      const registration = { kind: "activity", bundle: "com.misterraindrop.moshi.ios.dev", sandbox: true, hostID: "h", sessionID: "s",
        macFingerprint: "a".repeat(64) };
      await push.register(revoked, { ...registration, token: "b".repeat(64) });
      await push.register(healthy, { ...registration, token: "c".repeat(64) });
      const destination = join(directory, "mobile-push.json");
      const previous = await readFile(destination, "utf8");
      await mkdir(`${destination}.tmp`);
      await server.revokeDevice(revoked);
      expect(warn).toHaveBeenCalledWith("手机访问已撤销，APNs 注册清理失败");
      expect(await readFile(destination, "utf8")).toBe(previous);
      expect(JSON.parse(previous).map((registration: PushRegistration) => registration.deviceID)).toContain(revoked);
      await server.stop();
      push.stop();
      await rm(`${destination}.tmp`, { recursive: true });
      server = new MobileServer({ ...serverOptions, notifications: restart });
      await server.start();
      await restart.start();
      await restart.tick();
      expect(sender.send.mock.calls.map(([target]) => target.deviceID)).toEqual([healthy]);
    } finally {
      push.stop();
      restart.stop();
      warn.mockRestore();
    }
  });
  it("identifies a replacement service independently of its reset counter", async () => {
    const initial = (await call("/v1/snapshot")).body.sync;
    await server.stop();
    server = new MobileServer(serverOptions); await server.start();
    const replacement = await call("/v1/snapshot");
    expect(replacement.status).toBe(200);
    expect(replacement.body.sync.revision).toBe(1);
    expect(replacement.body.sync.instanceID).not.toBe(initial.instanceID);
  });
  it("rejects unauthenticated reads and browser origins", async () => {
    expect((await call("/v1/snapshot", undefined, "")).status).toBe(401);
    expect((await call("/v1/snapshot", undefined, token, "https://example.com")).status).toBe(403);
    expect((await call("/v1/snapshot")).body.protocol).toBe(1);
  });
  it("advertises direct simulator support only when configured", async () => {
    expect((await call("/v1/snapshot")).body.capabilities).not.toContain("mobile:simulator-direct");
    expect((await call("/v1/snapshot")).body.capabilities).not.toContain("mobile:simulator-rtc");
    expect((await call("/v1/simulator/stream?simulatorID=test")).status).toBe(404);
    serverOptions.simulators = new MobileSimulator("", "", () => "local");
    expect((await call("/v1/snapshot")).body.capabilities).toContain("mobile:simulator-direct");
    expect((await call("/v1/snapshot")).body.capabilities).toContain("mobile:simulator-rtc");
  });

  it("pins the TURN issuer, limits credential lifetime and releases the relay slot", async () => {
    const certificate = serverOptions.certificate!;
    const fingerprint = createHash("sha256").update(new X509Certificate(certificate).raw).digest("hex");
    const calls: Array<{ path?: string; authorization?: string; body: string }> = [];
    let ttl = 300;
    const relay = createHttpsServer({ cert: certificate, key: serverOptions.privateKey }, async (req, res) => {
      let body = "";
      for await (const chunk of req) body += chunk;
      calls.push({ path: req.url, authorization: req.headers.authorization, body });
      if (req.method === "DELETE") { res.writeHead(204).end(); return; }
      if (ttl === 0) { res.writeHead(404).end(); return; }
      const expiresAt = Math.floor(Date.now() / 1000) + ttl;
      const ice = (label: string) => ({ urls: ["turn:relay.example:3478?transport=udp", "turns:relay.example:5349?transport=tcp"],
        username: expiresAt + ":" + label.repeat(64), credential: label.repeat(28), extra: "internal" });
      res.end(JSON.stringify({ mac: ice("a"), iphone: ice("b"), expiresAt }));
    });
    relay.listen(0, "127.0.0.1");
    await once(relay, "listening");
    try {
      const address = relay.address();
      if (!address || typeof address === "string") throw Error();
      const config = { url: "wss://127.0.0.1:" + address.port + "/ws", serverId: "mac", serverSecret: "test-credential", fingerprint };
      const provider = relayTurnProvider(config);
      const wrongPin = relayTurnProvider({ ...config, fingerprint: "0".repeat(64) });
      await expect(wrongPin.issue("session", "phone")).rejects.toThrow();
      expect(calls).toHaveLength(0);
      const turn = await provider.issue("session", "phone");
      expect(turn?.mac.credential).toBe("a".repeat(28));
      expect(turn?.iphone.credential).toBe("b".repeat(28));
      expect(turn?.iphone).not.toHaveProperty("extra");
      expect(calls[0]).toMatchObject({ path: "/v1/turn/credentials", authorization: "Bearer test-credential" });
      expect(JSON.parse(calls[0]!.body)).toEqual({ serverId: "mac", sessionId: "session", deviceAlias: expect.stringMatching(/^[0-9a-f]{64}$/u) });
      await provider.release("session");
      expect(calls[1]!.path).toBe("/v1/turn/sessions/session?serverId=mac");
      ttl = 900;
      await expect(provider.issue("session", "phone")).rejects.toThrow();
      ttl = 0;
      await expect(provider.issue("session", "phone")).resolves.toBeUndefined();
    } finally { relay.closeAllConnections(); relay.close(); }
  });

  describe.skipIf(process.platform === "win32")("private simulator RTC signalling", () => {
    const path = "/v1/simulator/rtc/";
    const deviceID = "win:101";
    const mac = { urls: ["turn:relay.example:3478"], username: "mac", credential: "mac-credential" };
    const iphone = { ...mac, username: "iphone", credential: "phone-credential" };
    const release = vi.fn(async (_id: string) => {});
    let simulatorID: string;
    let simulator: MobileSimulator;
    beforeEach(async () => {
      release.mockClear();
      serverOptions.simulatorTurn = { issue: async () => ({ mac, iphone }), release };
      simulator = serverOptions.simulators = await socketpairSimulator(directory);
      const opened = await call("/v1/simulator/open", { requestId: "preview", deviceID });
      expect(opened).toMatchObject({ status: 200, body: { kind: "macos" } });
      expect(opened.body).not.toHaveProperty("port");
      expect(opened.body).not.toHaveProperty("path");
      simulatorID = opened.body.simulatorID;
    });
    const rtc = (action: string, body: Record<string, unknown> = {}, auth = token) =>
      call(path + action, { simulatorID, requestId: "same-id", ...(action === "open" ? {} : { generation: 1 }), ...body }, auth);

    it("authenticates every operation, isolates owners and never broadcasts or caches signalling", async () => {
      const other = await pair(), readonly = await pair({ accessMode: "read-only" });
      const scoped = await pair({ allowedProjectIds: ["local:test"] });
      for (const auth of [readonly, scoped]) {
        expect((await call("/v1/snapshot", undefined, auth)).body.capabilities).not.toContain("mobile:simulator-rtc");
      }
      const events = await Promise.all([openEvents(other), openEvents(readonly)]);
      const requests = [...server["requests"].keys()];
      try {
        await expect(rtc("open", { preferredFPS: 60, preferredCodec: "h264" })).resolves.toEqual({
          status: 200, body: { simulatorID, generation: 1, sdpOffer: description(true), iceServers: [iphone] },
        });
        for (const action of ["open", "answer", "ice", "poll", "restart", "close"]) {
          for (const [auth, status] of [["", 401], [readonly, 403], [scoped, 403], [other, 400]] as const) {
            const response = await rtc(action, { cursor: 0 }, auth);
            expect(response.status).toBe(status);
            expect(JSON.stringify(response.body)).not.toMatch(/credential|sdpOffer|candidate:|ice-ufrag/);
          }
        }
        expect((await rtc("answer", { ownerDeviceId: "foreign", sdpAnswer: description() })).status).toBe(400);
        expect((await rtc("answer", { sdpAnswer: description() })).status).toBe(200);
        expect((await rtc("ice", { candidate: { candidate, ufrag: "ios1" } })).status).toBe(200);
        expect(await rtc("poll", { cursor: 0 })).toMatchObject({
          status: 200, body: { simulatorID, generation: 1, candidates: [{ candidate, ufrag: "mac1" }], state: "L1" },
        });
        const input = { simulatorID, type: "cancel", inputSeq: 22, gestureId: "g-1", opId: "cancel-1" };
        expect((await call("/v1/simulator/input", input)).status).toBe(400);
        expect(await rtc("restart")).toMatchObject({ status: 200, body: { generation: 2, sdpOffer: description(true, 2) } });
        expect((await rtc("poll", { cursor: 0 })).status).toBe(409);
        expect(await rtc("close", { generation: 2, fallbackToL3: true })).toMatchObject({ status: 200, body: { state: "L3" } });
        expect((await call("/v1/simulator/input", { ...input, generation: 1 })).status).toBe(400);
        expect((await call("/v1/simulator/input", { ...input, generation: 2 })).status).toBe(200);
        expect(await rtc("close", { generation: 2 })).toMatchObject({ status: 200, body: { state: "closed" } });
        expect(release).toHaveBeenCalledWith(simulatorID);
        expect([...server["requests"].keys()]).toEqual(requests);
        expect(server["pendingEvents"].size).toBe(0);
        for (const stream of events) expect(stream.frames.map((frame) => frame.type)).toEqual(["hello"]);
      } finally { for (const stream of events) stream.response.destroy(); }
    });

    it("keeps the second peer alive on explicit revoke and closes it within a second of independent expiry", async () => {
      const first = server.pairedDevices[0]!;
      const other = await pair();
      const opened = await call("/v1/simulator/open", { requestId: "other", deviceID }, other);
      const second = opened.body.simulatorID;
      expect((await rtc("open")).status).toBe(200);
      expect((await rtc("open", { simulatorID: second }, other)).status).toBe(200);
      expect((await rtc("answer", { simulatorID: second, sdpAnswer: description() }, other)).status).toBe(200);
      expect((await rtc("poll", { simulatorID: second, cursor: 0 })).status).toBe(400);
      await server.revokeDevice(first.id);
      expect(release).toHaveBeenCalledWith(simulatorID);
      expect((await rtc("poll", { simulatorID: second, cursor: 0 }, other)).status).toBe(200);
      expect(simulator["sessions"].size).toBe(1);
      clock = server.pairedDevices[0]!.expiresAt;
      await vi.waitFor(() => expect(simulator["sessions"].size).toBe(0), { timeout: 1100, interval: 10 });
      expect(release).toHaveBeenCalledWith(second);
    });

    it("refuses untrusted ICE configuration, closes on bad SDP, and cannot be revived by L3", async () => {
      expect((await rtc("open", { iceServers: [{ urls: ["turn:outside.invalid"] }] })).status).toBe(400);
      expect((await rtc("open")).status).toBe(200);
      expect(await rtc("answer", { sdpAnswer: description().replace("sha-256", "sha-1") }))
        .toMatchObject({ status: 410, body: { code: "rtc_security_error" } });
      expect((await rtc("close", { fallbackToL3: true })).status).not.toBe(200);
      expect((await call("/v1/simulator/input", { simulatorID, type: "cancel" })).status).not.toBe(200);
      expect(release).toHaveBeenCalledOnce();
    });
  });

  describe("direct simulator endpoints", () => {
    const deviceID = "00000000-0000-0000-0000-000000000001";
    const helperToken = "a".repeat(64);
    const h264 = Buffer.from([0, 0, 0, 3, 0, 0, 0, 2, 0, 0, 1, 64, 0, 0, 2, 128, 0, 255, 128]);
    const mjpeg = Buffer.concat([Buffer.from("--frame\r\nContent-Type: image/jpeg\r\nContent-Length: 5\r\n\r\n"),
      Buffer.from([255, 216, 0, 255, 217]), Buffer.from("\r\n")]);
    let upstream: ReturnType<typeof createServer>, simulatorID: string;
    let inputs: Array<{ body: unknown; socket: Socket }>;
    let streams: Set<ServerResponse>, clients: Set<IncomingMessage>, streamStatus: number;

    beforeEach(async () => {
      inputs = []; streams = new Set(); clients = new Set(); streamStatus = 200;
      upstream = createServer(async (req, res) => {
        if (req.headers.cookie !== `MoshiSimulator=${helperToken}`) { res.writeHead(403).end(); return; }
        if (req.url === "/input" && req.method === "POST") {
          const chunks: Buffer[] = [];
          for await (const chunk of req) chunks.push(chunk);
          inputs.push({ body: JSON.parse(Buffer.concat(chunks).toString()), socket: req.socket });
          res.writeHead(204).end();
        } else if (req.url === "/video" || req.url === "/mjpeg") {
          if (streamStatus !== 200) { res.writeHead(streamStatus).end(); return; }
          streams.add(res);
          res.once("close", () => streams.delete(res));
          res.write(req.url === "/video" ? h264 : mjpeg);
        } else res.writeHead(404).end();
      });
      upstream.listen(0, "127.0.0.1");
      await once(upstream, "listening");
      const address = upstream.address();
      if (!address || typeof address === "string") throw new Error("Expected a loopback port");
      const helper = join(directory, "simulator.cjs");
      const connection = JSON.stringify({ port: address.port, path: `/?token=${helperToken}` });
      await writeFile(helper, `console.log(${JSON.stringify(connection)}); setInterval(() => {}, 1000);`);
      const simulator = new MobileSimulator(helper, helper, () => "local");
      vi.spyOn(simulator, "list").mockResolvedValue({ hostID: "local", devices: [{ id: deviceID, name: "Test", runtime: "iOS" }] });
      serverOptions.simulators = simulator;
      const opened = await call("/v1/simulator/open", { requestId: "open-simulator", deviceID });
      expect(opened.status).toBe(200);
      simulatorID = opened.body.simulatorID;
    });

    afterEach(async () => {
      for (const client of clients) client.destroy();
      await new Promise<void>((resolve) => { upstream.close(() => resolve()); upstream.closeAllConnections(); });
    });

    const streamPath = (id: string) => `/v1/simulator/stream?simulatorID=${encodeURIComponent(id)}`;
    function openStream(codec?: "h264" | "mjpeg"): Promise<IncomingMessage> {
      return new Promise((resolve, reject) => {
        const req = request(server.url + streamPath(simulatorID) + (codec ? `&codec=${codec}` : ""), {
          ca: serverOptions.certificate, agent: false, headers: { Authorization: `Bearer ${token}`, "Accept-Encoding": "gzip" },
        }, (response) => {
          clients.add(response);
          response.on("error", () => {});
          response.once("close", () => clients.delete(response));
          resolve(response);
        });
        req.once("error", reject);
        req.end();
      });
    }

    it("forwards tap and batch on a reused socket and deduplicates concurrent and completed request IDs", async () => {
      const path = "/v1/simulator/input";
      const tap = { simulatorID, type: "tap", x: 0.3, y: 0.8 };
      const batch = { simulatorID, events: [{ type: "begin", x: 0, y: 1 }, { type: "end", x: 0.5, y: 0.5 }, { button: "home" }] };
      expect(await call(path, tap)).toEqual({ status: 200, body: { ok: true } });
      expect(await call(path, batch)).toEqual({ status: 200, body: { ok: true } });
      const retry = { ...tap, requestId: "direct-tap" };
      expect(await Promise.all([call(path, retry), call(path, retry)])).toEqual(Array(2).fill({ status: 200, body: { ok: true } }));
      expect(await call(path, retry)).toEqual({ status: 200, body: { ok: true } });
      expect((await call(path, { ...retry, y: 0 })).status).toBe(409);
      expect(inputs.map((input) => input.body)).toEqual([
        { type: "tap", x: 0.3, y: 0.8 },
        { events: batch.events },
        { type: "tap", x: 0.3, y: 0.8 },
      ]);
      expect(new Set(inputs.map((input) => input.socket)).size).toBe(1);
      expect((await call("/v1/simulator/close", { simulatorID })).status).toBe(200);
      await vi.waitFor(() => expect(inputs[0]?.socket.destroyed).toBe(true));
    });

    it("rejects invalid input and prevents other paired devices from sending HID events", async () => {
      const path = "/v1/simulator/input";
      const other = await pair();
      expect((await call(path, { simulatorID, button: "home" }, other)).status).toBe(400);
      for (const body of [{ type: "tap", x: 2, y: 0 }, { type: "end", x: 0 }, { events: [] },
        { events: [{ button: "home" }, { type: "scroll", x: 0.5, y: 0.5 }] }, { button: "power" }]) {
        expect(await call(path, { simulatorID, ...body })).toEqual({ status: 400, body: { error: "模拟器输入无效" } });
      }
      expect(inputs).toEqual([]);
    });

    it("checks stream authentication, ownership and codec before connecting", async () => {
      const path = streamPath(simulatorID);
      expect((await call(path, undefined, "")).status).toBe(401);
      expect((await call(path, undefined, await pair())).status).toBe(400);
      expect((await call("/v1/simulator/stream?codec=h264")).status).toBe(400);
      expect(await call(path + "&codec=hevc")).toEqual({ status: 400, body: { error: "模拟器画面编码无效" } });
      expect(streams.size).toBe(0);
    });

    it("streams raw bytes for both codecs and releases sockets on disconnect and session close", async () => {
      const video = await openStream(), jpeg = await openStream("mjpeg");
      for (const [response, type, bytes] of [[video, "application/octet-stream", h264],
        [jpeg, "multipart/x-mixed-replace; boundary=frame", mjpeg]] as const) {
        expect(response.statusCode).toBe(200);
        expect(response.headers["content-type"]).toBe(type);
        expect(response.headers["content-encoding"]).toBeUndefined();
        expect(response.headers["cache-control"]).toBe("no-store");
        expect(response.headers.connection).toBe("close");
        expect((await once(response, "data"))[0]).toEqual(bytes);
        expect(response.complete).toBe(false);
      }
      expect((await call(streamPath(simulatorID))).status).toBe(429);
      video.destroy();
      await vi.waitFor(() => expect(streams.size).toBe(1));
      const replacement = await openStream("h264");
      expect(replacement.statusCode).toBe(200);
      const closed = [jpeg, replacement].map((response) => new Promise<void>((resolve) => response.once("close", resolve)));
      expect(await call("/v1/simulator/close", { simulatorID })).toEqual({ status: 200, body: { closed: true } });
      await Promise.all(closed);
      await vi.waitFor(() => expect(streams.size).toBe(0));
      expect((await call(streamPath(simulatorID))).status).toBe(400);
    });

    it("reports upstream failure before headers and closes an interrupted or expired stream", async () => {
      streamStatus = 429;
      expect((await call(streamPath(simulatorID))).status).toBe(429);
      streamStatus = 200;
      const interrupted = await openStream();
      const interruptedClose = new Promise<void>((resolve) => interrupted.once("close", resolve));
      streams.values().next().value!.destroy();
      await interruptedClose;
      const expired = await openStream();
      expect(expired.statusCode).toBe(200);
      const expiredClose = new Promise<void>((resolve) => expired.once("close", resolve));
      clock += 91 * 24 * 60 * 60_000;
      await expiredClose;
      await vi.waitFor(() => expect(streams.size).toBe(0));
    });
  });

  it("consumes pairing once and never stores bearer tokens", async () => {
    const link = new URL(server.createPairing()); const body = { code: link.searchParams.get("code"), name: "phone" };
    expect((await call("/v1/pair", body, "")).status).toBe(200);
    expect((await call("/v1/pair", body, "")).status).toBe(401);
    expect(await readFile(join(directory, "devices.json"), "utf8")).not.toContain(token);
    clock += 11 * 60_000;
    expect((await call("/v1/pair", body, "")).status).toBe(401);
  });
  it("deduplicates concurrent mutations and rejects changed input under the same id", async () => {
    const body = { requestId: "once", command: "task:create", input: { title: "temporary test" } };
    const replies = await Promise.all([call("/v1/command", body), call("/v1/command", body)]);
    expect(replies.every((r) => r.status === 200)).toBe(true);
    expect(commands.get("task:create")).toHaveBeenCalledTimes(1);
    expect(replies[0]!.body.result.authRef).toBeUndefined();
    expect(replies[0]!.body.result.privateKeyPath).toBeUndefined();
    expect((await call("/v1/command", { ...body, input: { title: "different" } })).status).toBe(409);
  });
  it("reads a Bot image afresh each time instead of keeping it for replay", async () => {
    const image = vi.fn(async () => ({ dataUrl: `data:image/png;base64,${"A".repeat(1_000)}` }));
    commands.set("mobile:bot-image", image);
    const body = { requestId: "img", command: "mobile:bot-image", input: { id: "x" } };
    expect((await call("/v1/command", body)).body.result.dataUrl).toContain("data:image/png");
    expect((await call("/v1/command", body)).status).toBe(200);
    expect(image).toHaveBeenCalledTimes(2);
    expect((server as unknown as { requests: Map<string, unknown> }).requests.size).toBe(0);
  });
  it("reads a task afresh on a repeated request instead of caching its result", async () => {
    const read = vi.fn().mockResolvedValueOnce({ title: "before" }).mockResolvedValueOnce({ title: "after" });
    commands.set("mobile:task-read", read);
    const body = { requestId: "task-read", command: "mobile:task-read", input: { taskId: "t" } };
    expect((await call("/v1/command", body)).body.result.title).toBe("before");
    expect((await call("/v1/command", body)).body.result.title).toBe("after");
    expect(read).toHaveBeenCalledTimes(2);
    expect((server as unknown as { requests: Map<string, unknown> }).requests.size).toBe(0);
  });
  it("advertises repo-rule commands and reads rules afresh after they change on the Mac", async () => {
    const list = vi.fn().mockReturnValueOnce([{ id: "rule", enabled: true }]).mockReturnValueOnce([{ id: "rule", enabled: false }]);
    commands.set("mobile:bot-repo-rules", list);
    commands.set("mobile:bot-repo-rule-toggle", vi.fn());
    commands.set("mobile:bot-repo-rule-run", vi.fn());
    expect((await call("/v1/snapshot")).body.capabilities).toEqual(expect.arrayContaining([
      "mobile:bot-repo-rules", "mobile:bot-repo-rule-toggle", "mobile:bot-repo-rule-run",
    ]));
    const body = { requestId: "rules-read", command: "mobile:bot-repo-rules", input: { botId: "bot" } };
    const first = await call("/v1/command", body);
    const second = await call("/v1/command", body);
    expect(first.status).toBe(200);
    expect(first.body.result).toEqual([{ id: "rule", enabled: true }]);
    expect(second.status).toBe(200);
    expect(second.body.result).toEqual([{ id: "rule", enabled: false }]);
    expect(list).toHaveBeenCalledTimes(2);
    expect(list).toHaveBeenLastCalledWith({ botId: "bot" });
    expect((server as unknown as { requests: Map<string, unknown> }).requests.size).toBe(0);
  });
  it.each(["mobile:bot-repo-rule-toggle", "mobile:bot-repo-rule-run"])("executes %s once when a phone retries its request", async (command) => {
    const result = command.endsWith("toggle") ? { id: "rule", enabled: false } : [{ id: "event", ruleId: "rule" }];
    const mutate = vi.fn(async () => result);
    commands.set(command, mutate);
    const input = command.endsWith("toggle") ? { id: "rule", enabled: false } : { id: "rule" };
    const body = { requestId: "rule-mutation", command, input };
    const responses = await Promise.all([call("/v1/command", body), call("/v1/command", body)]);
    expect(responses.map((response) => response.status)).toEqual([200, 200]);
    expect(responses.map((response) => response.body.result)).toEqual([result, result]);
    expect(mutate).toHaveBeenCalledExactlyOnceWith(input);
    expect((await call("/v1/command", body)).body.result).toEqual(result);
    expect(mutate).toHaveBeenCalledOnce();
    expect((await call("/v1/command", { ...body, input: { ...input, id: "other-rule" } })).status).toBe(409);
  });
  it("times out waiting for a stuck write without executing its request ID twice", async () => {
    await server.stop();
    serverOptions.requestWaitMs = 40;
    server = new MobileServer(serverOptions); await server.start();
    const write = vi.fn(async () => { await gate; return { id: "created" }; });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    commands.set("task:create", write);
    const body = { requestId: "slow-create", command: "task:create", input: { title: "test" } };
    try {
      const first = call("/v1/command", body);
      await vi.waitFor(() => expect(write).toHaveBeenCalledOnce());
      const timed = await Promise.race([first, new Promise<{ status: number }>((resolve) => setTimeout(() => resolve({ status: 0 }), 160))]);
      expect(timed.status).toBe(504);
      expect((await call("/v1/command", body)).status).toBe(504);
      expect(write).toHaveBeenCalledOnce();
    } finally { release(); }
    expect((await call("/v1/command", body)).body.result.id).toBe("created");
    expect(write).toHaveBeenCalledOnce();
  });
  it("derives a stable device-scoped operation key for durable Bot creation", async () => {
    const create = vi.fn(async (input: unknown) => input);
    commands.set("mobile:bot-create", create);
    const operationId = randomUUID();
    const draft = { name: "Reviewer", avatar: "R", avatarKind: "monogram", responsibility: "审核", environment: "Mac" };
    const first = await call("/v1/command", {
      command: "mobile:bot-create",
      input: { operationId, draft, operationKey: "phone-cannot-choose-this" },
      requestId: "create-bot-1",
    });
    const second = await call("/v1/command", {
      command: "mobile:bot-create",
      input: { operationId, draft },
      requestId: "create-bot-2",
    });
    expect(first.status).toBe(200);
    expect(first.body.result).toEqual({ draft, operationKey: expect.stringMatching(/^[a-f0-9]{64}$/u) });
    expect(second.body.result.operationKey).toBe(first.body.result.operationKey);
    expect(first.body.result.operationKey).not.toBe("phone-cannot-choose-this");
    expect(create).toHaveBeenCalledTimes(2);
  });
  it.each([
    { end: "revoked", fails: false }, { end: "revoked", fails: true },
    { end: "expired", fails: false }, { end: "expired", fails: true },
  ])("withholds late command data and errors when authorization is $end (failure=$fails)", async ({ end, fails }) => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const read = vi.fn(async () => {
      await gate;
      if (fails) throw new Error("late-private-error");
      return { text: "late-private-result" };
    });
    commands.set("voice:list", read);
    const snapshot = vi.spyOn(serverOptions, "snapshot");
    const pending = call("/v1/command", { command: "voice:list", input: {}, requestId: "late-read" });
    try {
      await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(1));
      if (end === "revoked") await server.revokeAll();
      else clock += 91 * 24 * 60 * 60_000;
    } finally { release(); }
    const response = await pending;
    expect(response.status).toBe(401);
    expect(JSON.stringify(response.body)).not.toContain("late-private");
    expect(response.body.result).toBeUndefined();
    expect(response.body.workspace).toBeUndefined();
    expect(snapshot).not.toHaveBeenCalled();
    // Existing work may finish, but a revoked token cannot start it again.
    expect((await call("/v1/command", { command: "voice:list", input: {}, requestId: "late-read" })).status).toBe(401);
    expect(read).toHaveBeenCalledTimes(1);
    token = await pair();
    expect((await call("/v1/snapshot")).status).toBe(200);
  });
  it("withholds a terminal discussion created while its device is revoked", async () => {
    const id = (await call("/v1/terminal/open", { requestId: "pending-discussion-open", hostID: "h", sessionID: "s", columns: 80, rows: 24 })).body.connectionId;
    await call("/v1/terminal/screen", { connectionID: id, text: "temporary screen", cursor: 0, revision: 1, atBottom: true });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    terminalDiscussion.mockImplementation(async () => { await gate; return { id: "late-private-discussion" }; });
    const pending = call("/v1/terminal/discussion", { connectionID: id, requestId: "pending-discussion" });
    try {
      await vi.waitFor(() => expect(terminalDiscussion).toHaveBeenCalledTimes(1));
      await server.revokeAll();
    } finally { release(); }
    const response = await pending;
    expect(response.status).toBe(401);
    expect(JSON.stringify(response.body)).not.toContain("late-private-discussion");
    expect(terminal.close).toHaveBeenCalledWith(id);
    expect(terminalDiscussion.mock.calls[0]![1]()?.available).toBe(false);
  });
  it("withholds durable terminal creation responses after revocation and invalidates the original screen reader", async () => {
    const id = (await call("/v1/terminal/open", { requestId: "durable-phone-open", hostID: "h", sessionID: "s", columns: 80, rows: 24 })).body.connectionId;
    await call("/v1/terminal/screen", { connectionID: id, text: "temporary screen", cursor: 0, revision: 1, atBottom: true });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const create = vi.fn<NonNullable<MobileServerOptions["terminalDiscussionOnce"]>>(async (_source, _connection, _key, screen) => {
      expect(screen()?.available).toBe(true); await gate; return { id: "late-durable-private" };
    });
    serverOptions.terminalDiscussionOnce = create;
    const pending = call("/v1/terminal/discussion-create", { connectionID: id, hostID: "h", sessionID: "s", operationId: randomUUID(), requestId: "durable-phone-create" });
    try { await vi.waitFor(() => expect(create).toHaveBeenCalledTimes(1)); await server.revokeAll(); }
    finally { release(); }
    const response = await pending; expect(response.status).toBe(401);
    expect(JSON.stringify(response.body)).not.toContain("late-durable-private");
    expect(create.mock.calls[0]![3]()?.available).toBe(false);
  });
  it("cannot invoke arbitrary Electron handlers", async () => {
    expect((await call("/v1/command", { requestId: "no", command: "clipboard:write-text", input: { text: "bad" } })).status).toBe(404);
    expect(commands.get("clipboard:write-text")).not.toHaveBeenCalled();
  });
  it("scopes terminals to the authenticated device and delivers ordered output", async () => {
    const opened = await call("/v1/terminal/open", { requestId: "open", hostID: "host", sessionID: "session", columns: 80, rows: 24 });
    const id = opened.body.connectionId;
    output({ connectionId: id, data: "hello\r\n" }); output({ connectionId: id, data: "世界" });
    const received = await call("/v1/terminal/poll", { connectionID: id, cursor: 0 });
    expect(received.body).toMatchObject({ cursor: 2, data: "hello\r\n世界" });
    output({ connectionId: id, data: "fresh", reset: true, snapshotSize: { columns: 80, rows: 24 } });
    output({ connectionId: id, data: " live" });
    expect((await call("/v1/terminal/poll", { connectionID: id, cursor: 2 })).body)
      .toMatchObject({ cursor: 4, data: "\x18\x1bcfresh live" });
    const another = await pair();
    expect((await call("/v1/terminal/write", { connectionID: id, requestId: "write", data: "danger" }, another)).status).toBe(404);
    expect(terminal.write).not.toHaveBeenCalled();
    await server.revokeAll();
    expect(terminal.close).toHaveBeenCalledWith(id);
    expect((await call("/v1/snapshot")).status).toBe(401);
  });
  it("binds parsed screens to owned streams and rejects stale, historical or reordered screens", async () => {
    const id = (await call("/v1/terminal/open", { requestId: "phone-open", hostID: "actual-host", sessionID: "actual-session", columns: 80, rows: 24 })).body.connectionId;
    output({ connectionId: id, data: "first" });
    const screen = { connectionID: id, text: "first", cursor: 1, revision: 1, atBottom: true };
    const another = await pair();
    expect((await call("/v1/terminal/screen", screen, another)).status).toBe(404);
    expect((await call("/v1/terminal/discussion", { connectionID: id, requestId: "wrong" }, another)).status).toBe(404);
    for (const invalid of [{ text: "\u001b[2Jraw" }, { text: "x".repeat(16001) }, { cursor: 2 }, { cursor: -1 }, { revision: 0 }, { atBottom: "true" }]) {
      expect((await call("/v1/terminal/screen", { ...screen, ...invalid })).status).toBe(400);
    }
    expect((await call("/v1/terminal/screen", screen)).status).toBe(200);
    const create = { connectionID: id, requestId: "discussion", hostID: "spoofed", sessionID: "spoofed" };
    expect((await call("/v1/terminal/discussion", create)).status).toBe(200);
    expect((await call("/v1/terminal/discussion", create)).status).toBe(200);
    expect(terminalDiscussion).toHaveBeenCalledTimes(1);
    const [source, read] = terminalDiscussion.mock.calls[0]!;
    expect(source).toEqual({ hostId: "actual-host", sessionId: "actual-session" });
    expect(read()).toMatchObject({ available: true, text: "first" });
    output({ connectionId: id, data: "second" });
    expect(read()?.available).toBe(false);
    expect((await call("/v1/terminal/screen", screen)).status).toBe(409);
    expect((await call("/v1/terminal/screen", { ...screen, text: "second", cursor: 2, revision: 2 })).status).toBe(200);
    expect(read()).toMatchObject({ available: true, text: "second" });
    expect((await call("/v1/terminal/screen", { ...screen, revision: 3 })).status).toBe(409);
    expect((await call("/v1/terminal/screen", { ...screen, cursor: 2, revision: 3, atBottom: false })).status).toBe(200);
    expect(read()?.available).toBe(false);
    expect((await call("/v1/terminal/discussion", { ...create, requestId: "history" })).status).toBe(409);
    await call("/v1/terminal/screen", { ...screen, cursor: 2, revision: 4 });
    clock += 5001; expect(read()?.available).toBe(false);
    await call("/v1/terminal/screen", { ...screen, cursor: 2, revision: 5 });
    expect(read()?.available).toBe(true);
    await call("/v1/terminal/close", { connectionID: id });
    expect(read()?.available).toBe(false);
    expect((await call("/v1/terminal/screen", { ...screen, revision: 6 })).status).toBe(404);
    const replacement = (await call("/v1/terminal/open", { requestId: "replacement", hostID: "actual-host", sessionID: "actual-session", columns: 80, rows: 24 })).body.connectionId;
    await call("/v1/terminal/screen", { ...screen, connectionID: replacement, cursor: 0 });
    expect(read()?.available).toBe(false);
    expect(terminal.write).not.toHaveBeenCalled();
  });
  it("marks phone screens unavailable after process exit, revocation, authorization expiry or server shutdown", async () => {
    for (const end of ["exit", "revoke", "expiry", "stop"]) {
      const id = (await call("/v1/terminal/open", { requestId: end, hostID: "h", sessionID: "s", columns: 80, rows: 24 })).body.connectionId;
      await call("/v1/terminal/screen", { connectionID: id, text: end, cursor: 0, revision: 1, atBottom: true });
      await call("/v1/terminal/discussion", { connectionID: id, requestId: `discuss-${end}` });
      const read = terminalDiscussion.mock.calls.at(-1)![1]; expect(read()?.available).toBe(true);
      if (end === "exit") {
        exited({ connectionId: id, exitCode: 0 });
        expect((await call("/v1/terminal/screen", { connectionID: id, text: end, cursor: 0, revision: 2, atBottom: true })).status).toBe(409);
      } else if (end === "revoke") { await server.revokeAll(); token = await pair(); }
      else if (end === "expiry") { clock += 91 * 24 * 60 * 60_000; expect((await call("/v1/snapshot")).status).toBe(401); token = await pair(); }
      else await server.stop();
      expect(read()?.available).toBe(false);
    }
  });
  it("validates terminal dimensions before opening processes", async () => {
    expect((await call("/v1/terminal/open", { requestId: "bad", hostID: "h", sessionID: "s", columns: -1, rows: 24 })).status).toBe(400);
    expect(terminal.open).not.toHaveBeenCalled();
  });
  it("validates optional terminal attachment fields before opening processes", async () => {
    const invalidInputs = [
      { attachmentId: "" }, { attachmentId: "a".repeat(129) }, { attachmentId: 123 },
      { generation: "g".repeat(129) }, { generation: false },
      { lastCursor: -1 }, { lastCursor: 0.5 }, { lastCursor: "0" }, { lastCursor: Number.MAX_SAFE_INTEGER + 1 },
    ];
    for (const [index, invalid] of invalidInputs.entries()) {
      expect((await call("/v1/terminal/open", { ...terminalInput, requestId: `bad-attachment-${index}`, ...invalid })).status).toBe(400);
    }
    expect(terminal.open).not.toHaveBeenCalled();
  });
  it("redacts credential metadata recursively", () => {
    expect(publicResult({ nested: [{
      authRef: "a", privateKeyPath: "b", password: "c", API_KEY: "d", providerApiKey: "e",
      refresh_token: "f", accessToken: "g", credentialRef: "h", CLIENT_SECRET: "i",
      authorization: "j", title: "ok", tokenCount: 12,
    }] })).toEqual({ nested: [{ title: "ok", tokenCount: 12 }] });
  });
  it("accepts NUL control input and detects dropped output", async () => {
    const opened = await call("/v1/terminal/open", { requestId: "nul-open", hostID: "h", sessionID: "s", columns: 80, rows: 24 });
    const id = opened.body.connectionId;
    expect((await call("/v1/terminal/write", { requestId: "nul-write", connectionID: id, data: "\0" })).status).toBe(200);
    expect(terminal.write).toHaveBeenCalledWith(id, "\0");
    output({ connectionId: id, data: "first" });
    const baseline = await call("/v1/terminal/poll", { connectionID: id, cursor: 0 });
    output({ connectionId: id, data: "x".repeat(2_000_001) });
    expect(await call("/v1/terminal/poll", { connectionID: id, cursor: baseline.body.cursor }))
      .toMatchObject({ status: 409, body: { code: "terminal_output_gap" } });
  });
  it("transfers binary bytes and rejects filename traversal", async () => {
    const upload = await binary("/v1/files/upload?hostId=h&directory=%2Ftmp&name=test.bin", Buffer.from([0, 1, 2, 255]));
    expect(upload.status).toBe(200); expect(JSON.parse(upload.data.toString()).size).toBe(4);
    const downloaded = await binary("/v1/files/download?hostId=h&path=%2Ftmp%2Ftest.bin");
    expect(downloaded.status).toBe(200); expect(downloaded.data).toEqual(Buffer.from([0, 1, 2, 255]));
    expect((await binary("/v1/files/upload?hostId=h&directory=%2Ftmp&name=..%2Fsecret", Buffer.from("no"))).status).toBe(400);
    expect(files.upload).toHaveBeenCalledTimes(1);
  });
  it.each(["upload", "download"])("cancels the active host %s on HTTP disconnect and holds its slot until cleanup", async (direction) => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const signals: AbortSignal[] = [];
    const wait = async (signal?: AbortSignal) => {
      signals.push(signal!);
      await gate;
      signal!.throwIfAborted();
      return { name: "test" };
    };
    files.upload = async (_host, _directory, _path, signal) => wait(signal);
    files.download = async (_host, _remote, _path, _kind, signal) => wait(signal);
    const upload = direction === "upload";
    const path = upload ? "/v1/files/upload?hostId=h&directory=/tmp&name=test" : "/v1/files/download?hostId=h&path=/tmp/test";
    const requests = [0, 1].map(() => {
      const req = request(server.url + path, { method: upload ? "POST" : "GET", ca: serverOptions.certificate, agent: false,
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/octet-stream" } });
      req.on("error", () => {});
      req.end(upload ? Buffer.from("test") : undefined);
      return req;
    });
    try {
      await vi.waitFor(() => expect(signals).toHaveLength(2));
      for (const req of requests) req.destroy();
      await vi.waitFor(() => expect(signals.every((signal) => signal.aborted)).toBe(true));
      expect((await binary(path, upload ? Buffer.from("test") : undefined)).status).toBe(429);
    } finally {
      release();
      for (const req of requests) req.destroy();
    }
    await vi.waitFor(async () => expect(await readdir(join(directory, "transfers"))).toEqual([]));
    files.upload = async () => ({ name: "fresh" });
    expect((await binary("/v1/files/upload?hostId=h&directory=/tmp&name=fresh", Buffer.from("test"))).status).toBe(200);
  });
  it("limits aggregate transfers on a host and across all hosts while admitting other devices", async () => {
    const devices = [token, await pair(), await pair(), await pair(), await pair()];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const download = files.download;
    files.download = vi.fn(async (...args: Parameters<typeof download>) => { await gate; return download(...args); });
    const fetch = (device: number, host: string) => rawCall(`/v1/files/download?hostId=${host}&path=/tmp/file`, undefined, devices[device]);
    const pending = [fetch(0, "a"), fetch(0, "a"), fetch(1, "a"), fetch(1, "a")];
    try {
      await vi.waitFor(() => expect(files.download).toHaveBeenCalledTimes(4));
      expect((await fetch(2, "a")).status).toBe(429);
      pending.push(fetch(2, "b"), fetch(2, "b"), fetch(3, "b"), fetch(3, "b"));
      await vi.waitFor(() => expect(files.download).toHaveBeenCalledTimes(8));
      expect((await fetch(4, "c")).status).toBe(429);
    } finally { release(); }
    expect((await Promise.all(pending)).every(({ status }) => status === 200)).toBe(true);
    await vi.waitFor(async () => expect(await readdir(join(directory, "transfers"))).toEqual([]));
    expect((await fetch(4, "c")).status).toBe(200);
  });
  it("keeps a large file download uncompressed even when gzip is accepted", async () => {
    const payload = Buffer.alloc(4_096, 255);
    vi.mocked(files.download).mockImplementationOnce(async (_hostId, _remotePath, destination) => {
      await writeFile(destination, payload);
      return { name: "large.bin" };
    });
    const response = await rawCall("/v1/files/download?hostId=h&path=%2Ftmp%2Flarge.bin", undefined, token, { "Accept-Encoding": "gzip" });
    expect(response).toMatchObject({ status: 200, headers: {
      "content-type": "application/octet-stream", "content-length": String(payload.length),
    }, data: payload });
    expect(response.headers["content-encoding"]).toBeUndefined();
  });
  it.each(["revoked", "expired"])("stops an incomplete authenticated JSON body when %s before dispatch", async (end) => {
    let closed = false;
    const body = JSON.stringify({ command: "task:create", input: { title: "Must not dispatch" }, requestId: randomUUID() });
    const req = request(server.url + "/v1/command", {
      method: "POST", ca: serverOptions.certificate, agent: false,
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body), Expect: "100-continue" },
    }, (response) => { response.resume(); });
    const ready = new Promise<void>((resolve, reject) => { req.once("continue", resolve); req.once("error", reject); });
    req.on("error", () => {}); req.on("close", () => { closed = true; });
    req.flushHeaders();
    try {
      await ready; req.write(body.slice(0, -1));
      if (end === "revoked") await server.revokeAll();
      else clock += 91 * 24 * 60 * 60_000;
      await vi.waitFor(() => expect(closed).toBe(true), { timeout: 2500 });
      expect(commands.get("task:create")).not.toHaveBeenCalled();
      expect((await call("/v1/snapshot")).status).toBe(401);
      token = await pair();
      expect((await call("/v1/command", { command: "task:create", input: { title: "Fresh" }, requestId: randomUUID() })).status).toBe(200);
      expect(commands.get("task:create")).toHaveBeenCalledTimes(1);
    } finally { req.destroy(); }
  });
  it.each([
    { end: "revoked", folder: false }, { end: "expired", folder: false },
    { end: "revoked", folder: true }, { end: "expired", folder: true },
    { end: "client-cancelled", folder: false }, { end: "service-stopped", folder: true },
    { end: "host-closed", folder: false },
  ])("cleans a paused upload without waiting for more bytes when $end (folder=$folder)", async ({ end, folder }) => {
    files.supportsFolders = true;
    const prefix = Buffer.alloc(1024, 0xa5);
    let closed = false;
    const req = request(`${server.url}/v1/files/upload?hostId=h&directory=%2Ftemporary&name=partial${folder ? "&kind=directory" : ""}`, {
      method: "POST", ca: serverOptions.certificate, agent: false,
      headers: { Authorization: `Bearer ${token}`, "Content-Length": 128 * 1024,
        "Content-Type": folder ? "application/vnd.moshi.folder" : "application/octet-stream" },
    }, (response) => { response.resume(); });
    req.on("error", () => {}); req.on("close", () => { closed = true; });
    req.write(prefix);
    try {
      // Verify actual received bytes, then deliberately leave the request open.
      await vi.waitFor(async () => {
        const entries = await readdir(join(directory, "transfers")); expect(entries).toHaveLength(1);
        expect(await readFile(join(directory, "transfers", entries[0]!, folder ? "body" : "partial"))).toEqual(prefix);
      });
      if (end === "revoked") await server.revokeAll();
      else if (end === "expired") clock += 91 * 24 * 60 * 60_000;
      else if (end === "service-stopped") await server.stop();
      else if (end === "host-closed") server.closeHost("h");
      else req.destroy();
      await vi.waitFor(() => expect(closed).toBe(true), { timeout: 2500 });
      await vi.waitFor(async () => expect(await readdir(join(directory, "transfers"))).toEqual([]));
      expect(files.upload).not.toHaveBeenCalled();
      if (end === "service-stopped") { server = new MobileServer(serverOptions); await server.start(); }
      else if (end === "revoked" || end === "expired") {
        expect((await call("/v1/snapshot")).status).toBe(401); token = await pair();
      }
      const fresh = await Promise.all([0, 1].map((index) => binary(`/v1/files/upload?hostId=h&directory=%2Ftemporary&name=fresh-${index}`, Buffer.from([0, 1, 2, 255]))));
      for (const result of fresh) expect(result.status).toBe(200);
      expect(files.upload).toHaveBeenCalledTimes(2);
    } finally {
      req.destroy();
      await vi.waitFor(async () => expect(await readdir(join(directory, "transfers"))).toEqual([]));
    }
  });
  it.each([
    { end: "revoked", folder: false }, { end: "expired", folder: false },
    { end: "revoked", folder: true }, { end: "expired", folder: true },
    { end: "expired-paused", folder: false }, { end: "client-cancelled", folder: false },
    { end: "service-stopped", folder: false },
  ])("interrupts an already streaming download when $end (folder=$folder)", async ({ end, folder }) => {
    const originalDownload = files.download;
    const bytes = Buffer.alloc(16 * 1024 * 1024, 0xa5);
    files.supportsFolders = true;
    files.download = vi.fn(async (_hostId, _remotePath, path, kind) => {
      if (kind === "directory") await mkdir(path);
      await writeFile(kind === "directory" ? join(path, "payload.bin") : path, bytes);
      return { name: kind === "directory" ? "temporary-folder" : "payload.bin" };
    });
    let started!: (response: IncomingMessage) => void;
    let startFailed!: (error: Error) => void;
    const firstChunk = new Promise<IncomingMessage>((resolve, reject) => { started = resolve; startFailed = reject; });
    let received = 0;
    let complete = false;
    let declaredLength = 0;
    let responseError: Error | undefined;
    const finished = new Promise<void>((resolve) => {
      const req = request(`${server.url}/v1/files/download?hostId=h&path=%2Ftemporary${folder ? "&kind=directory" : ""}`, {
        ca: serverOptions.certificate, headers: { Authorization: `Bearer ${token}` },
      }, (response) => {
        declaredLength = Number(response.headers["content-length"]);
        response.on("data", (chunk: Buffer) => {
          received += chunk.length;
          if (received === chunk.length) { response.pause(); started(response); }
        });
        response.on("error", (error) => { responseError = error; });
        response.on("close", () => { complete = response.complete; resolve(); });
      });
      req.on("error", (error) => { startFailed(error); resolve(); });
      req.end();
    });
    const response = await firstChunk;
    try {
      expect(response.statusCode).toBe(200);
      expect(declaredLength).toBeGreaterThanOrEqual(bytes.length);
      expect(received).toBeGreaterThan(0);
      if (end === "revoked") await server.revokeAll();
      else if (end === "client-cancelled") response.destroy();
      else if (end === "service-stopped") await server.stop();
      else {
        if (end === "expired-paused") {
          // Give the paused client time to apply transport backpressure. The
          // server must release its resources without waiting for a new read.
          await new Promise((resolve) => setTimeout(resolve, 300));
        }
        clock += 91 * 24 * 60 * 60_000;
        if (end === "expired-paused") await vi.waitFor(async () => expect(await readdir(join(directory, "transfers"))).toEqual([]), { timeout: 3_000 });
      }
      response.resume();
      await finished;
      expect(complete).toBe(false);
      if (end !== "client-cancelled") expect(responseError).toBeDefined();
      expect(received).toBeLessThan(declaredLength);
      await vi.waitFor(async () => expect(await readdir(join(directory, "transfers"))).toEqual([]));
      if (end === "service-stopped") { server = new MobileServer(serverOptions); await server.start(); }
      if (end === "client-cancelled" || end === "service-stopped") expect((await call("/v1/snapshot")).status).toBe(200);
      else { expect((await call("/v1/snapshot")).status).toBe(401); token = await pair(); }
      // In particular, a client cancellation must release its same-device slot.
      files.download = originalDownload;
      const fresh = await Promise.all([binary("/v1/files/download?hostId=h&path=%2Ftemporary"), binary("/v1/files/download?hostId=h&path=%2Ftemporary")]);
      for (const result of fresh) { expect(result.status).toBe(200); expect(result.data).toEqual(Buffer.from([0, 1, 2, 255])); }
    } finally { response.destroy(); }
  });
  it("advertises binary terminal streaming alongside terminal resume and the warm pool", async () => {
    expect((await call("/v1/snapshot")).body.capabilities).toEqual(expect.arrayContaining([
      "mobile:warm-terminal-pool", "mobile:terminal-resume", "mobile:terminal-stream",
    ]));
  });
  it("requires a bearer token, an owned connection and a valid cursor for binary terminal streams", async () => {
    const { body: { connectionId } } = await call("/v1/terminal/open", { ...terminalInput, requestId: "binary-open" });
    const path = terminalStreamPath(connectionId, 0);
    expect((await call(path, undefined, "")).status).toBe(401);
    expect((await call(path, undefined, await pair())).status).toBe(404);
    expect((await call("/v1/terminal/stream?cursor=0")).status).toBe(400);
    expect((await call(`/v1/terminal/stream?connectionID=${connectionId}`)).status).toBe(400);
    for (const cursor of ["", "-1", "1", "0.5", "0x0", "0e1", "9007199254740992"]) {
      expect((await call(`/v1/terminal/stream?connectionID=${connectionId}&cursor=${cursor}`)).status).toBe(400);
    }
  });
  it("streams immediate catch-up, coalesced UTF-8 data, raw deflate and a signed exit code", async () => {
    const { body: { connectionId } } = await call("/v1/terminal/open", { ...terminalInput, requestId: "binary-output" });
    output({ connectionId, data: "already read" });
    output({ connectionId, data: "pending\r\n" });
    const stream = await openTerminalFrames(terminalStreamPath(connectionId, 1));
    expect(stream.response.statusCode).toBe(200);
    expect(stream.response.headers).toMatchObject({
      "content-type": "application/octet-stream", "cache-control": "no-store", "x-content-type-options": "nosniff",
    });
    expect(stream.response.headers["content-encoding"]).toBeUndefined();
    await vi.waitFor(() => expect(stream.frames).toEqual([
      { type: 1, flags: 0, cursor: 2n, length: 9, payload: Buffer.from("pending\r\n") },
    ]));

    output({ connectionId, data: "一" });
    output({ connectionId, data: "😀\r\n" });
    await vi.waitFor(() => expect(stream.frames).toHaveLength(2));
    expect(stream.frames[1]).toEqual({ type: 1, flags: 0, cursor: 4n, length: 9, payload: Buffer.from("一😀\r\n") });

    const compressible = "大😀输出\r\n".repeat(200);
    output({ connectionId, data: compressible });
    exited({ connectionId, exitCode: -17 });
    await stream.closed;
    expect(stream.response.complete).toBe(true);
    expect(stream.frames).toHaveLength(4);
    expect(stream.frames[2]).toMatchObject({ type: 1, flags: 0x02, cursor: 5n, payload: Buffer.from(compressible) });
    expect(stream.frames[2]!.length).toBeLessThan(Buffer.byteLength(compressible));
    expect(stream.frames[3]).toMatchObject({ type: 3, flags: 0, cursor: 5n, length: 4 });
    expect(stream.frames[3]!.payload.readInt32BE()).toBe(-17);
  });
  it("drains an oversized direct write in resumable frames before reporting an existing exit", async () => {
    const { body: { connectionId } } = await call("/v1/terminal/open", { ...terminalInput, requestId: "binary-direct-limit" });
    const data = "A" + "😀".repeat(70_000);
    output({ connectionId, data });
    exited({ connectionId, exitCode: 0 });
    const stream = await openTerminalFrames(terminalStreamPath(connectionId, 0));
    await stream.closed;
    expect(stream.response.complete).toBe(true);
    expect(stream.frames.map(({ type, cursor }) => [type, cursor])).toEqual([[1, 1n], [1, 2n], [1, 3n], [3, 3n]]);
    const frames = stream.frames.slice(0, -1);
    expect(frames.every(({ payload }) => payload.length <= 128 * 1024)).toBe(true);
    expect(frames.map(({ payload }) => payload.toString()).join("")).toBe(data);
    const resumed = await openTerminalFrames(terminalStreamPath(connectionId, 1));
    await resumed.closed;
    expect(resumed.frames).toEqual(stream.frames.slice(1));
  });
  it("sends immediate and periodic heartbeat frames and closes an idle subscriber when authorization expires", async () => {
    const { body: { connectionId } } = await call("/v1/terminal/open", { ...terminalInput, requestId: "binary-heartbeat" });
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      const stream = await openTerminalFrames(terminalStreamPath(connectionId, 0));
      const heartbeat = { type: 4, flags: 0, cursor: 0n, length: 0, payload: Buffer.alloc(0) };
      await vi.waitFor(() => expect(stream.frames).toEqual([heartbeat]));
      clock += 20_000;
      vi.advanceTimersByTime(20_000);
      await vi.waitFor(() => expect(stream.frames).toEqual([heartbeat, heartbeat]));

      clock = server.pairedDevices[0]!.expiresAt;
      vi.advanceTimersByTime(1_000);
      await stream.closed;
      expect(stream.response.complete).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
  it("reports a cursor gap or resets to the current mirror snapshot when resync is enabled", async () => {
    const { body: { connectionId } } = await call("/v1/terminal/open", { ...terminalInput, requestId: "binary-resync" });
    output({ connectionId, data: "\0".repeat(2_000_001) });
    output({ connectionId, data: "visible snapshot 界" });

    const gap = await openTerminalFrames(terminalStreamPath(connectionId, 0));
    await gap.closed;
    expect(gap.response.complete).toBe(true);
    expect(gap.frames).toEqual([{ type: 5, flags: 0, cursor: 0n, length: 0, payload: Buffer.alloc(0) }]);

    const stream = await openTerminalFrames(terminalStreamPath(connectionId, 0, true));
    await vi.waitFor(() => expect(stream.frames).toHaveLength(1));
    expect(stream.frames[0]).toMatchObject({ type: 2, flags: 0x01, cursor: 2n });
    expect(stream.frames[0]!.payload.toString()).toContain("visible snapshot 界");
    output({ connectionId, data: " after reset" });
    await vi.waitFor(() => expect(stream.frames[1]).toMatchObject({ type: 1, cursor: 3n, payload: Buffer.from(" after reset") }));

    const snapshot = vi.spyOn(server["terminalMirrors"], "mobileSnapshot").mockResolvedValueOnce(undefined);
    try {
      const unavailable = await openTerminalFrames(terminalStreamPath(connectionId, 0, true));
      await unavailable.closed;
      expect(unavailable.frames).toEqual(gap.frames);
      expect(snapshot).toHaveBeenCalledExactlyOnceWith(connectionId, 2_000_000);
    } finally {
      snapshot.mockRestore();
    }
  });
  it("ends a replaced binary subscriber cleanly and wakes a waiting legacy poll", async () => {
    const { body: { connectionId } } = await call("/v1/terminal/open", { ...terminalInput, requestId: "binary-replace" });
    const path = terminalStreamPath(connectionId, 0);
    const first = await openTerminalFrames(path);
    await vi.waitFor(() => expect(first.frames).toHaveLength(1));
    const poll = call("/v1/terminal/poll", { connectionID: connectionId, cursor: 0 });
    await vi.waitFor(() => expect(server["streams"].get(connectionId)?.wake).toBeDefined());
    const next = await openTerminalFrames(path);
    await first.closed;
    expect(first.response.complete).toBe(true);
    expect(await poll).toMatchObject({ status: 200, body: { cursor: 0, data: "" } });

    output({ connectionId, data: "replacement only" });
    await vi.waitFor(() => expect(next.frames.map(({ type, cursor }) => [type, cursor])).toEqual([[4, 0n], [1, 1n]]));
    expect(first.frames).toHaveLength(1);
    expect(terminal.close).not.toHaveBeenCalled();
  });
  it.each(["close", "revoke", "shutdown"])("immediately destroys the binary response on %s", async (action) => {
    const { body: { connectionId } } = await call("/v1/terminal/open", { ...terminalInput, requestId: "binary-close" });
    const stream = await openTerminalFrames(terminalStreamPath(connectionId, 0));
    await vi.waitFor(() => expect(stream.frames).toHaveLength(1));
    const [response] = server["inFlight"].keys();
    expect(server["directSockets"].get(response!.socket!)).toBe(server.pairedDevices[0]!.id);
    if (action === "close") {
      expect((await call("/v1/terminal/close", { connectionID: connectionId })).status).toBe(200);
    } else if (action === "revoke") {
      await server.revokeDevice(server.pairedDevices[0]!.id);
    } else {
      await server.stop();
    }
    expect(response!.destroyed).toBe(true);
    await stream.closed;
    expect(stream.response.complete).toBe(false);
    expect(terminal.close).toHaveBeenCalledExactlyOnceWith(connectionId);
    expect(server["streams"].has(connectionId)).toBe(false);
  });
  it("keeps an active binary subscriber out of idle and slot eviction", async () => {
    const { body: { connectionId } } = await call("/v1/terminal/open", { ...terminalInput, requestId: "binary-keep-open" });
    await openTerminalFrames(terminalStreamPath(connectionId, 0));
    for (let index = 0; index < 5; index++) {
      clock++;
      expect((await call("/v1/terminal/open", { ...terminalInput, sessionID: `idle-${index}`, requestId: `binary-idle-${index}` })).status).toBe(200);
    }
    expect(terminal.close).toHaveBeenCalledExactlyOnceWith("pty-2");
    clock += 600_000;
    server["cleanup"]();
    expect([...server["streams"].keys()]).toEqual([connectionId]);
    expect(terminal.close).not.toHaveBeenCalledWith(connectionId);
  });
  it("reuses an attachment at the slot limit and evicts the oldest idle stream for a new session", async () => {
    const ids: string[] = [];
    for (let index = 0; index < 5; index++) {
      clock++;
      const open = await call("/v1/terminal/open", { ...terminalInput, sessionID: index === 0 ? "s" : `idle-${index}`, requestId: `idle-${index}` });
      expect(open.status).toBe(200);
      ids.push(open.body.connectionId);
    }
    clock++;
    expect(await call("/v1/terminal/open", { ...terminalInput, requestId: "touch-oldest-attachment" }))
      .toMatchObject({ status: 200, body: { connectionId: ids[0] } });
    expect(terminal.open).toHaveBeenCalledTimes(5);
    expect(terminal.close).not.toHaveBeenCalled();
    expect((await call("/v1/terminal/open", { ...terminalInput, sessionID: "new-session", requestId: "evict-oldest-idle" })).status).toBe(200);
    expect(terminal.open).toHaveBeenCalledTimes(6);
    expect(terminal.close).toHaveBeenCalledExactlyOnceWith(ids[1]);
    expect((await call("/v1/terminal/poll", { connectionID: ids[1], cursor: 0 })).status).toBe(404);
  });
  it("protects streams that are waiting on active polls from slot eviction", async () => {
    const ids: string[] = [];
    for (let index = 0; index < 5; index++) {
      const opened = await call("/v1/terminal/open", { ...terminalInput, sessionID: `active-${index}`, requestId: `active-${index}` });
      expect(opened.status).toBe(200);
      ids.push(opened.body.connectionId);
    }
    const polls = ids.map((connectionID) => call("/v1/terminal/poll", { connectionID, cursor: 0 }));
    try {
      await vi.waitFor(() => expect(ids.every((id) => server["streams"].get(id)?.wake)).toBe(true));
      expect((await call("/v1/terminal/open", { ...terminalInput, requestId: "all-actively-polling" })).status).toBe(429);
      expect(terminal.open).toHaveBeenCalledTimes(5);
      expect(terminal.close).not.toHaveBeenCalled();
    } finally {
      for (const connectionId of ids) output({ connectionId, data: "wake" });
      await Promise.all(polls);
    }
    for (const poll of await Promise.all(polls)) expect(poll).toMatchObject({ status: 200, body: { cursor: 1, data: "wake" } });
  });
  it("reserves concurrent opens for distinct sessions and closes opens that complete after revocation", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let next = 0;
    terminal.open = vi.fn(async () => { await gate; return { connectionId: `late-${++next}`, transport: "ssh" }; });
    const opens = Array.from({ length: 6 }, (_, index) => call("/v1/terminal/open", { ...terminalInput, requestId: `open-${index}`, sessionID: `pending-${index}` }));
    try {
      await vi.waitFor(() => expect(terminal.open).toHaveBeenCalledTimes(5));
      expect((await Promise.race(opens)).status).toBe(429);
      await server.revokeAll();
    } finally { release(); }
    const results = await Promise.all(opens);
    expect(results.filter((r) => r.status === 429)).toHaveLength(1);
    expect(results.filter((r) => r.status === 401)).toHaveLength(5);
    expect(terminal.close).toHaveBeenCalledTimes(5);
  });
  it.runIf(process.env.MOSHI_SWIFT_PACKAGE)("round trips the real Swift TLS client", async () => {
    terminal.ready = vi.fn((connectionId) => output({ connectionId, data: "Hello 世界\r\n" }));
    commands.set("mobile:discussion-send", async () => { await new Promise((resolve) => setTimeout(resolve, 1500)); return { text: "delayed assistant reply" }; });
    const createTask = commands.get("task:create")!;
    commands.set("task:create", async (input) => {
      if ((input as { title?: string }).title === "slow ordinary operation") await new Promise((resolve) => setTimeout(resolve, 1500));
      return createTask(input);
    });
    const result = await promisify(execFile)("/usr/bin/swift", ["test", "--disable-sandbox", "--disable-dependency-cache",
      "--cache-path", join(directory, "swift-cache"), "--config-path", join(directory, "swift-config"), "--security-path", join(directory, "swift-security"),
      "--package-path", process.env.MOSHI_SWIFT_PACKAGE!,
      "--scratch-path", process.env.MOSHI_RELAY_SWIFT_SCRATCH ?? join(directory, "swift-build"),
      ...(process.env.MOSHI_RELAY_SWIFT_SCRATCH ? ["--skip-build"] : []), "--filter", "MacClientTests"], {
      env: { ...process.env, MOSHI_TEST_INVITATION: server.createPairing() }, timeout: 120_000,
    });
    expect(result.stdout).toContain("passed");
    expect(commands.get("host:save")).toHaveBeenCalledWith(expect.objectContaining({ hostId: "h", preferredTransport: "mosh", privateKeyPassphrase: "temporary-test-passphrase" }));
    expect(terminal.write).toHaveBeenCalledWith(expect.any(String), "echo hello\r\0");
    expect(terminal.resize).toHaveBeenCalledWith(expect.any(String), 70, 20);
  }, 130_000);
  it.runIf(process.env.MOSHI_CACHE_UI_PROJECT)("repairs the native phone cache without changing Mac data", async () => {
    const project = process.env.MOSHI_CACHE_UI_PROJECT!;
    commands.set("mobile:approvals", () => []);
    const invitation = server.createPairing(); const marker = randomUUID();
    const fingerprint = new URL(invitation).searchParams.get("fingerprint")!;
    expect(fingerprint).toMatch(/^[a-f0-9]{64}$/u);
    const fixture = join(project, "MoshiUITests", "CacheFixture.json");
    const destination = process.env.MOSHI_UI_DESTINATION ?? "platform=iOS Simulator,id=6A0653E3-41D7-421D-B62C-669C2CDE8AB9";
    const device = destination.match(/id=([A-Fa-f0-9-]{36})/u)?.[1];
    expect(device).toBeDefined();
    await writeFile(fixture, JSON.stringify({ invitation, marker }), { mode: 0o600 });
    let cache: string | undefined; let backups: string | undefined;
    try {
      // xcodebuild shuts down a simulator it booted itself; the cache checks below need it running.
      await promisify(execFile)("/usr/bin/xcrun", ["simctl", "bootstatus", device!, "-b"], { timeout: 180_000 });
      await promisify(execFile)("/opt/homebrew/bin/xcodegen", ["generate"], { cwd: project });
      const result = await promisify(execFile)("/usr/bin/xcodebuild", ["-project", "Moshi.xcodeproj", "-scheme", "Moshi", "-destination", destination, "-derivedDataPath", "/private/tmp/moshi-ios-live-derived", "-only-testing:MoshiUITests/MacCacheRecoveryUITests", "test"], { cwd: project, timeout: 300_000, maxBuffer: 8_000_000 });
      await writeFile("/private/tmp/moshi-cache-ui-result.log", result.stdout + result.stderr);
      expect(result.stdout).toContain("TEST SUCCEEDED");
      const container = (await promisify(execFile)("/usr/bin/xcrun", ["simctl", "get_app_container", device!, process.env.MOSHI_UI_BUNDLE_ID ?? "com.misterraindrop.moshi.ios.dev", "data"])).stdout.trim();
      cache = join(container, "Library", "Application Support", "Moshi", `live-${fingerprint}.json`);
      backups = join(container, "Library", "Application Support", "Moshi", "CacheBackups", `live-${fingerprint}.json`);
      const originals = await readdir(backups);
      expect(originals).toHaveLength(1);
      expect(await readFile(join(backups, originals[0]!), "utf8")).toBe(`Moshi cache recovery test:${marker}`);
      const repaired = JSON.parse(await readFile(cache, "utf8"));
      expect(repaired.snapshot.tasks.map((task: { id: string }) => task.id)).toEqual(["t"]);
      // The phone switched to 深色 after the damage was found; repair keeps it.
      expect(repaired.preferences.theme).toBe("dark");
      expect(terminal.open).not.toHaveBeenCalled();
      expect(commands.get("task:create")).not.toHaveBeenCalled();
      expect(commands.get("host:save")).not.toHaveBeenCalled();
    } catch (error) {
      const failure = error as { stdout?: string; stderr?: string };
      if (failure.stdout || failure.stderr) await writeFile("/private/tmp/moshi-cache-ui-result.log", `${failure.stdout ?? ""}\n${failure.stderr ?? ""}`);
      throw error;
    } finally {
      if (cache) await rm(cache, { force: true });
      if (backups) await rm(backups, { force: true, recursive: true });
      await rm(fixture, { force: true });
      await promisify(execFile)("/opt/homebrew/bin/xcodegen", ["generate"], { cwd: project });
    }
  }, 330_000);
  it.runIf(process.env.MOSHI_DIRECTION_PAD_UI_PROJECT)("sends repeated spatial direction keys without submitting the local draft", async () => {
    const project = process.env.MOSHI_DIRECTION_PAD_UI_PROJECT!;
    terminal.ready = vi.fn((connectionId) => output({ connectionId, data: "\u001b[2 qMoshi · 临时方向键测试\r\n\r\n上下选择项目，左右移动光标。\r\n\r\n❯ " }));
    const fixture = join(project, "MoshiUITests", "DirectionPadFixture.json");
    await writeFile(fixture, JSON.stringify({ invitation: server.createPairing() }), { mode: 0o600 });
    try {
      await promisify(execFile)("/opt/homebrew/bin/xcodegen", ["generate"], { cwd: project });
      const result = await promisify(execFile)("/usr/bin/xcodebuild", ["-project", "Moshi.xcodeproj", "-scheme", "Moshi", "-destination", "platform=iOS Simulator,id=6A0653E3-41D7-421D-B62C-669C2CDE8AB9", "-derivedDataPath", "/private/tmp/moshi-ios-reconnect-ui-derived", "-only-testing:MoshiTests/LiveTerminalModelTests", "-only-testing:MoshiUITests/TerminalDirectionPadUITests", "test"], { cwd: project, timeout: 300_000, maxBuffer: 12_000_000 });
      await writeFile("/private/tmp/moshi-direction-pad-ui-result.log", result.stdout + result.stderr);
      expect(result.stdout).toContain("TEST SUCCEEDED");
      expect(vi.mocked(terminal.write).mock.calls.map((call) => call[1])).toEqual(["\u001b[A", "\u001b[A", "\u001b[B", "\u001b[D", "\u001b[C", "\r"]);
      expect(terminal.open).toHaveBeenCalledTimes(1);
      await vi.waitFor(() => expect(terminal.close).toHaveBeenCalledWith("pty-1"));
    } catch (error) {
      const failure = error as { stdout?: string; stderr?: string };
      if (failure.stdout || failure.stderr) await writeFile("/private/tmp/moshi-direction-pad-ui-result.log", `${failure.stdout ?? ""}\n${failure.stderr ?? ""}`);
      throw error;
    } finally {
      await rm(fixture, { force: true });
      await promisify(execFile)("/opt/homebrew/bin/xcodegen", ["generate"], { cwd: project });
    }
  }, 330_000);
  it.runIf(process.env.MOSHI_TERMINAL_IMAGE_UI_PROJECT)("offers a fresh photo beside the terminal input and uploads it to the session host", async () => {
    const project = process.env.MOSHI_TERMINAL_IMAGE_UI_PROJECT!;
    const simulator = "6A0653E3-41D7-421D-B62C-669C2CDE8AB9";
    terminal.ready = vi.fn((connectionId) => output({ connectionId, data: "Moshi · 临时图片测试\r\n❯ " }));
    commands.set("mobile:session-upload-directory", vi.fn(async (input) => { expect(input).toEqual({ hostId: "h", sessionId: "s" }); return { path: "/tmp/moshi-attachments" }; }));
    const uploaded: { directory: string; magic: string }[] = [];
    files.upload = vi.fn(async (_hostId, remoteDirectory, path) => {
      const bytes = await readFile(path); uploaded.push({ directory: remoteDirectory, magic: bytes.subarray(0, 3).toString("hex") });
      return { name: "image", size: bytes.length };
    });
    const photo = join(directory, "moshi-terminal-photo.png");
    // No EXIF date, so Photos dates it at import: a "just taken" photo.
    await writeFile(photo, gradientPng(160, 240));
    const fixture = join(project, "MoshiUITests", "TerminalImageFixture.json");
    await writeFile(fixture, JSON.stringify({ invitation: server.createPairing() }), { mode: 0o600 });
    try {
      await promisify(execFile)("/opt/homebrew/bin/xcodegen", ["generate"], { cwd: project });
      await promisify(execFile)("/usr/bin/xcrun", ["simctl", "boot", simulator]).catch(() => undefined);
      // The app asks for access itself; start from "not asked yet".
      await promisify(execFile)("/usr/bin/xcrun", ["simctl", "privacy", simulator, "reset", "photos", "com.misterraindrop.moshi.ios.dev"]).catch(() => undefined);
      await promisify(execFile)("/usr/bin/xcrun", ["simctl", "addmedia", simulator, photo]);
      await new Promise((resolve) => setTimeout(resolve, 1500));
      await promisify(execFile)("/usr/bin/xcrun", ["simctl", "addmedia", simulator, photo]);
      const result = await promisify(execFile)("/usr/bin/xcodebuild", ["-project", "Moshi.xcodeproj", "-scheme", "Moshi", "-destination", `platform=iOS Simulator,id=${simulator}`, "-derivedDataPath", "/private/tmp/moshi-ios-terminal-image-derived", "-only-testing:MoshiUITests/TerminalImageUITests", "test"], { cwd: project, timeout: 300_000, maxBuffer: 12_000_000 });
      await writeFile("/private/tmp/moshi-terminal-image-ui-result.log", result.stdout + result.stderr);
      expect(result.stdout).toContain("TEST SUCCEEDED");
      // simctl addmedia stores the PNG as JPEG; the phone sends the stored bytes as they are.
      expect(uploaded).toEqual([{ directory: "/tmp/moshi-attachments", magic: "ffd8ff" }, { directory: "/tmp/moshi-attachments", magic: "ffd8ff" }]);
      // The draft showed thumbnails; sending typed both paths before the words.
      const sent = vi.mocked(terminal.write).mock.calls.map((call) => call[1]).join("");
      expect(sent).toMatch(/^'\/tmp\/moshi-attachments\/[^']+\.jpg' '\/tmp\/moshi-attachments\/[^']+\.jpg' 看看这两张/);
    } catch (error) {
      const failure = error as { stdout?: string; stderr?: string };
      if (failure.stdout || failure.stderr) await writeFile("/private/tmp/moshi-terminal-image-ui-result.log", `${failure.stdout ?? ""}\n${failure.stderr ?? ""}`);
      throw error;
    } finally {
      await rm(fixture, { force: true });
      await promisify(execFile)("/opt/homebrew/bin/xcodegen", ["generate"], { cwd: project });
    }
  }, 330_000);
  it.runIf(process.env.MOSHI_LOCK_CARD_UI_PROJECT)("puts the pending command, then the Agent's closing words, on the lock-screen card", async () => {
    const project = process.env.MOSHI_LOCK_CARD_UI_PROJECT!;
    // A scripted Agent: working until the phone opens the terminal, then asks to run a command;
    // approving it from the phone runs it and ends the turn.
    let state = "working";
    const base = serverOptions.snapshot() as { sessions: object[]; tasks: object[] };
    serverOptions.snapshot = () => ({ ...base, sessions: base.sessions.map((session) => ({ ...session, state })), tasks: base.tasks.map((task) => ({ ...task, assistant: "Claude Code" })) });
    terminal.ready = vi.fn((connectionId) => { output({ connectionId, data: "Moshi · 临时锁屏卡片测试\r\n❯ " }); setTimeout(() => { state = "waiting"; }, 1000); });
    commands.set("mobile:session-approval", vi.fn(async () => state === "waiting"
      ? { open: true, canAnswer: true, permissionSeq: 7, tool: "Bash", input: JSON.stringify({ command: "npm test" }) } : { open: false }));
    commands.set("mobile:session-approval-decide", vi.fn(async (input) => {
      expect(input).toMatchObject({ permissionSeq: 7, approve: true });
      state = "working"; setTimeout(() => { state = "idle"; }, 3000); return { decided: true };
    }));
    commands.set("mobile:session-chat", vi.fn(async () => ({ available: true, identity: "agent-1", cursor: "c1", state, agent: "claude", events: [
      { id: "u1", kind: "user", text: "修复登录超时" },
      { id: "a1", kind: "assistant", text: "**已修复登录超时**，测试全部通过。\n\n改动在 `auth/session.ts`。" },
    ] })));
    const fixture = join(project, "MoshiUITests", "LockScreenCardFixture.json");
    await writeFile(fixture, JSON.stringify({ invitation: server.createPairing() }), { mode: 0o600 });
    try {
      await promisify(execFile)("/opt/homebrew/bin/xcodegen", ["generate"], { cwd: project });
      const result = await promisify(execFile)("/usr/bin/xcodebuild", ["-project", "Moshi.xcodeproj", "-scheme", "Moshi", "-destination", "platform=iOS Simulator,id=6A0653E3-41D7-421D-B62C-669C2CDE8AB9", "-derivedDataPath", "/private/tmp/moshi-ios-lock-card-derived", "-only-testing:MoshiUITests/LockScreenCardUITests", "test"], { cwd: project, timeout: 300_000, maxBuffer: 12_000_000 });
      await writeFile("/private/tmp/moshi-lock-card-ui-result.log", result.stdout + result.stderr);
      expect(result.stdout).toContain("TEST SUCCEEDED");
      expect(commands.get("mobile:session-approval-decide")).toHaveBeenCalledTimes(1);
    } catch (error) {
      const failure = error as { stdout?: string; stderr?: string };
      if (failure.stdout || failure.stderr) await writeFile("/private/tmp/moshi-lock-card-ui-result.log", `${failure.stdout ?? ""}\n${failure.stderr ?? ""}`);
      throw error;
    } finally {
      await rm(fixture, { force: true });
      await promisify(execFile)("/opt/homebrew/bin/xcodegen", ["generate"], { cwd: project });
    }
  }, 330_000);
  it.runIf(process.env.MOSHI_CONNECTION_RECOVERY_UI_PROJECT)("shows reconnect failure and recovers with the existing pairing", async () => {
    const project = process.env.MOSHI_CONNECTION_RECOVERY_UI_PROJECT!;
    let available = false;
    const snapshot = serverOptions.snapshot;
    serverOptions.snapshot = () => { if (!available) throw new Error("临时 Mac 手机服务不可用"); return snapshot(); };
    await server.stop(); server = new MobileServer(serverOptions); await server.start();
    const recoverPath = `/recover-${randomUUID()}`;
    const control = createServer((req, res) => {
      if (req.url !== recoverPath) { res.writeHead(404).end(); return; }
      available = true; res.writeHead(200).end("ready");
    });
    await new Promise<void>((resolve) => control.listen(0, "127.0.0.1", resolve));
    const port = (control.address() as { port: number }).port;
    const fixture = join(project, "MoshiUITests", "ConnectionRecoveryFixture.json");
    await writeFile(fixture, JSON.stringify({ invitation: server.createPairing(), recoverURL: `http://127.0.0.1:${port}${recoverPath}` }), { mode: 0o600 });
    try {
      await promisify(execFile)("/opt/homebrew/bin/xcodegen", ["generate"], { cwd: project });
      const result = await promisify(execFile)("/usr/bin/xcodebuild", ["-project", "Moshi.xcodeproj", "-scheme", "Moshi", "-destination", "platform=iOS Simulator,id=6A0653E3-41D7-421D-B62C-669C2CDE8AB9", "-derivedDataPath", "/private/tmp/moshi-ios-reconnect-ui-derived", "-only-testing:MoshiUITests/MacConnectionRecoveryUITests", "test"], { cwd: project, timeout: 300_000, maxBuffer: 12_000_000 });
      await writeFile("/private/tmp/moshi-reconnect-ui-result.log", result.stdout + result.stderr);
      expect(result.stdout).toContain("TEST SUCCEEDED");
      expect(available).toBe(true);
      expect(server.connectedDevices).toBe(2); // fixture setup plus the phone; reconnect must not pair again
      expect(terminal.open).not.toHaveBeenCalled();
      expect(commands.get("host:save")).not.toHaveBeenCalled();
    } catch (error) {
      const failure = error as { stdout?: string; stderr?: string };
      if (failure.stdout || failure.stderr) await writeFile("/private/tmp/moshi-reconnect-ui-result.log", `${failure.stdout ?? ""}\n${failure.stderr ?? ""}`);
      throw error;
    } finally {
      await new Promise<void>((resolve, reject) => control.close((error) => error ? reject(error) : resolve()));
      await rm(fixture, { force: true });
      await promisify(execFile)("/opt/homebrew/bin/xcodegen", ["generate"], { cwd: project });
    }
  }, 330_000);
  it.runIf(process.env.MOSHI_TERMINAL_RECOVERY_UI_PROJECT)("recovers native terminal input without replaying uncertain bytes or leaking streams", async () => {
    const project = process.env.MOSHI_TERMINAL_RECOVERY_UI_PROJECT!;
    terminal.ready = vi.fn((connectionId) => output({ connectionId, data: "\u001b[?2004h\u001b[2 q\u001b[1mMoshi · 临时终端\u001b[0m\r\n\r\n已找到 3 个可继续的查询。\r\n建议验证 STDDEV 的聚合结果。\r\n\r\n你想先处理哪一项？\r\n\r\n❯ 按你说的做 STDDEV 吧\u001b[20D" }));
    terminal.write = vi.fn().mockImplementationOnce(() => { throw new Error("Synthetic delivery result unavailable"); });
    const fixture = join(project, "MoshiUITests", "TerminalRecoveryFixture.json");
    await writeFile(fixture, JSON.stringify({ invitation: server.createPairing() }), { mode: 0o600 });
    try {
      await promisify(execFile)("/opt/homebrew/bin/xcodegen", ["generate"], { cwd: project });
      const result = await promisify(execFile)("/usr/bin/xcodebuild", ["-project", "Moshi.xcodeproj", "-scheme", "Moshi", "-destination", process.env.MOSHI_UI_DESTINATION ?? "platform=iOS Simulator,id=6A0653E3-41D7-421D-B62C-669C2CDE8AB9", "-derivedDataPath", "/private/tmp/moshi-ios-live-derived", "-only-testing:MoshiTests/LiveTerminalModelTests", "-only-testing:MoshiUITests/MacTerminalRecoveryUITests", "test"], { cwd: project, timeout: 300_000, maxBuffer: 12_000_000 });
      await writeFile("/private/tmp/moshi-terminal-recovery-ui-result.log", result.stdout + result.stderr);
      expect(result.stdout).toContain("TEST SUCCEEDED");
      expect(terminal.write).toHaveBeenCalledTimes(4);
      const inputs = vi.mocked(terminal.write).mock.calls;
      expect(inputs.map((input) => input[1])).toEqual(["\u001b[200~按你说的做 STDDEV 吧\u001b[201~\r", "\u001b[200~按你说的做 STDDEV 吧\u001b[201~\r", "j", "\u0003"]);
      expect(new Set(inputs.map((input) => input[0])).size).toBe(3);
      const openings = await Promise.all(vi.mocked(terminal.open).mock.results.map((result) => result.value));
      await vi.waitFor(() => {
        for (const opened of openings) expect(terminal.close).toHaveBeenCalledWith(opened.connectionId);
      });
      expect(terminal.resize).toHaveBeenCalled();
    } catch (error) {
      const failure = error as { stdout?: string; stderr?: string };
      if (failure.stdout || failure.stderr) await writeFile("/private/tmp/moshi-terminal-recovery-ui-result.log", `${failure.stdout ?? ""}\n${failure.stderr ?? ""}`);
      throw error;
    } finally { await rm(fixture, { force: true }); await promisify(execFile)("/opt/homebrew/bin/xcodegen", ["generate"], { cwd: project }); }
  }, 330_000);
  it.runIf(process.env.MOSHI_UI_PROJECT)("pairs and restores the native iPhone UI", async () => {
    const project = process.env.MOSHI_UI_PROJECT!;
    terminal.ready = vi.fn((connectionId) => output({ connectionId, data: "\u001b[2 qHello 世界\r\n$ " }));
    commands.set("mobile:approvals", () => []);
    const fixture = join(project, "MoshiUITests", "BridgeFixture.json");
    await writeFile(fixture, JSON.stringify({ invitation: server.createPairing() }), { mode: 0o600 });
    try {
      await promisify(execFile)("/opt/homebrew/bin/xcodegen", ["generate"], { cwd: project });
      const result = await promisify(execFile)("/usr/bin/xcodebuild", ["-project", "Moshi.xcodeproj", "-scheme", "Moshi", "-destination", process.env.MOSHI_UI_DESTINATION ?? "platform=iOS Simulator,id=6A0653E3-41D7-421D-B62C-669C2CDE8AB9", "-derivedDataPath", "/private/tmp/moshi-ios-live-derived", "-only-testing:MoshiUITests/MacBridgeUITests", "test"], { cwd: project, timeout: 300_000, maxBuffer: 8_000_000 });
      expect(result.stdout).toContain("TEST SUCCEEDED");
      expect(terminal.open).toHaveBeenCalled();
      expect(terminal.write).toHaveBeenCalledWith(expect.any(String), "\u0003");
      await writeFile("/private/tmp/moshi-bridge-ui-result.log", result.stdout + result.stderr);
    } catch (error) {
      const failure = error as { stdout?: string; stderr?: string };
      await writeFile("/private/tmp/moshi-bridge-ui-result.log", `${failure.stdout ?? ""}\n${failure.stderr ?? ""}`);
      throw new Error("Native integration failed; see /private/tmp/moshi-bridge-ui-result.log");
    } finally { await rm(fixture, { force: true }); await promisify(execFile)("/opt/homebrew/bin/xcodegen", ["generate"], { cwd: project }); }
  }, 330_000);
});

describe("Relay terminal over StreamMux", () => {
  const fingerprint = "a".repeat(64);
  const token = "terminal-relay-token";
  const deviceId = "terminal-phone";
  const terminalInput = { hostID: "h", sessionID: "s", columns: 80, rows: 24, requestId: "open-terminal" };
  let directory: string;
  let server: MobileServer;
  let pair: ReturnType<typeof muxPair>;
  let agent: Agent;
  let terminal: MobileTerminal;
  let output: Parameters<MobileTerminal["onData"]>[0];
  let exited: Parameters<MobileTerminal["onExit"]>[0];
  let emit: (event: MobilePushEvent) => void;

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), "moshi-mobile-relay-test-"));
    await writeFile(join(directory, "relay-devices.json"), JSON.stringify([{
      id: deviceId, name: "Relay phone", hash: createHash("sha256").update(token).digest("hex"), identityScope: fingerprint,
      relayAccessHash: "b".repeat(64), expiresAt: Date.now() + 60_000,
    }]));
    terminal = {
      open: vi.fn(async () => ({ connectionId: "relay-pty", transport: "ssh" })),
      ready: vi.fn(), write: vi.fn(), resize: vi.fn(), close: vi.fn(),
      onData: (listener) => { output = listener; return () => {}; },
      onExit: (listener) => { exited = listener; return () => {}; },
    };
    server = new MobileServer({ dataDirectory: directory, name: "Test Mac", version: "test", commands: new Map(),
      snapshot: () => ({ sessions: [{ id: "s", hostID: "h", kind: "tmux" }] }), terminal, relayFingerprint: fingerprint,
      subscribeEvents: (listener) => { emit = listener; return () => undefined; } });
    await server.start();
    pair = muxPair();
    server.attachRelaySession(pair.server, { kind: "interactive", deviceId, connectionId: "terminal-relay" });
    agent = new Agent({ keepAlive: true });
    agent.createConnection = () => new MuxStreamSocket(pair.client.open(), "terminal-test") as unknown as Socket;
  });

  afterEach(async () => {
    agent?.destroy();
    pair?.client.close();
    await server?.stop();
    await rm(directory, { recursive: true, force: true });
  });

  function call(path: string, body?: object): Promise<{ status: number; body: any }> {
    const payload = body && JSON.stringify(body);
    return new Promise((resolve, reject) => {
      const req = httpRequest({ agent, path, method: payload ? "POST" : "GET", headers: { Host: "moshi.local", Authorization: `Bearer ${token}`,
        ...(payload ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) } : {}),
      } }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.once("error", reject);
        res.once("end", () => resolve({ status: res.statusCode!, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) }));
      });
      req.once("error", reject);
      req.end(payload);
    });
  }
  function openTerminalFrames(path: string): Promise<ReturnType<typeof trackTerminalFrames>> {
    return new Promise((resolve, reject) => {
      const req = httpRequest({ agent, path, headers: { Authorization: `Bearer ${token}`, "Accept-Encoding": "gzip" } },
        (response) => resolve(trackTerminalFrames(response)));
      req.once("error", reject);
      req.end();
    });
  }

  it("bounds Relay frames and pauses writes until a stalled reader returns credit", async () => {
    const { body: { connectionId } } = await call("/v1/terminal/open", terminalInput);
    const stream = await openTerminalFrames(terminalStreamPath(connectionId, 0));
    await vi.waitFor(() => expect(stream.frames).toMatchObject([{ type: 4, cursor: 0n }]));
    const [response] = server["inFlight"].keys();
    const write = vi.spyOn(response!, "write");
    const backlog = randomBytes(400_000).toString("hex") + "😀".repeat(1_000);
    const tail = "after backpressure";
    stream.response.pause();
    try {
      output({ connectionId, data: backlog });
      await vi.waitFor(() => expect(response!.writableNeedDrain).toBe(true));
      const stalledWrites = write.mock.calls.length;
      output({ connectionId, data: tail });
      exited({ connectionId, exitCode: 17 });
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(write).toHaveBeenCalledTimes(stalledWrites);
      expect(response!.writableEnded).toBe(false);
    } finally {
      write.mockRestore();
      stream.response.resume();
    }
    await stream.closed;
    expect(stream.response.complete).toBe(true);
    const frames = stream.frames.slice(1, -1);
    expect(frames.length).toBeGreaterThan(4);
    expect(frames.every(({ type, payload }, index) => type === 1 && payload.length <= 32 * 1024
      && (index === 0 || frames[index]!.cursor > frames[index - 1]!.cursor))).toBe(true);
    expect(frames.map(({ payload }) => payload.toString()).join("")).toBe(backlog + tail);
    expect(stream.frames.at(-1)).toMatchObject({ type: 3, cursor: frames.at(-1)!.cursor, payload: Buffer.from([0, 0, 0, 17]) });
  });

  it.each(["daemon-disconnected", "route-changed", "rpc-timeout"] as const)(
    "drops the stream instead of ending the session when the terminal is only interrupted (%s)", async (reason) => {
      const { body: { connectionId } } = await call("/v1/terminal/open", terminalInput);
      const stream = await openTerminalFrames(terminalStreamPath(connectionId, 0));
      const poll = call("/v1/terminal/poll", { connectionID: connectionId, cursor: 0 });
      await vi.waitFor(() => expect(stream.frames).toMatchObject([{ type: 4, cursor: 0n }]));

      exited({ connectionId, exitCode: 255, reason });
      await stream.closed;

      // No exit frame: the phone treats one as the end of the program and never opens it again.
      expect(stream.frames.map(({ type }) => type)).not.toContain(3);
      expect(stream.response.complete).toBe(false);
      expect(await poll).toMatchObject({ status: 404, body: { code: "terminal_attachment_expired" } });
      vi.mocked(terminal.open).mockResolvedValueOnce({ connectionId: "relay-pty-2", transport: "ssh" });
      const reopened = await call("/v1/terminal/open", { ...terminalInput, requestId: "open-again" });
      expect(reopened).toMatchObject({ status: 200, body: { connectionId: "relay-pty-2" } });
    });

  it("flushes Relay headers before resync and keeps the full ANSI snapshot if the viewport exceeds the target budget", async () => {
    const { body: { connectionId } } = await call("/v1/terminal/open", terminalInput);
    output({ connectionId, data: "\0".repeat(2_000_001) });
    let resolveSnapshot!: (data: string) => void;
    const delayedSnapshot = new Promise<string>((resolve) => { resolveSnapshot = resolve; });
    const snapshot = vi.spyOn(server["terminalMirrors"], "mobileSnapshot").mockReturnValueOnce(delayedSnapshot);
    const viewport = "\x1b[?1049h\x1b[1;1H" + "😀".repeat(20_000) + "\x1b[1;2H";
    try {
      const stream = await openTerminalFrames(terminalStreamPath(connectionId, 0, true));
      expect(stream.response.statusCode).toBe(200);
      expect(stream.frames).toEqual([]);
      expect(snapshot).toHaveBeenCalledExactlyOnceWith(connectionId, 64 * 1024);
      output({ connectionId, data: "after snapshot cut" });
      resolveSnapshot(viewport);
      await vi.waitFor(() => expect(stream.frames).toHaveLength(2));
      expect(stream.frames[0]).toMatchObject({ type: 2, flags: 0x03, cursor: 1n, payload: Buffer.from(viewport) });
      expect(stream.frames[1]).toMatchObject({ type: 1, flags: 0, cursor: 2n, payload: Buffer.from("after snapshot cut") });
      await server.revokeDevice(deviceId);
      await stream.closed;
      expect(stream.response.complete).toBe(false);
    } finally {
      resolveSnapshot("");
      snapshot.mockRestore();
    }
  });

  it("advertises and streams events over Relay when no direct listener is available", async () => {
    const { body, status } = await call("/v1/snapshot");
    expect(status).toBe(200);
    expect(body.capabilities).toContain("mobile:events");
    expect(body.capabilities).not.toContain("mobile:direct-upgrade");
    expect(body.directEndpoints).toBeUndefined();
    const stream = await new Promise<ReturnType<typeof trackEvents>>((resolve, reject) => {
      const req = httpRequest({ agent, path: "/v1/events", headers: { Authorization: `Bearer ${token}` } },
        (res) => resolve(trackEvents(res)));
      req.once("error", reject);
      req.end();
    });
    expect(stream.response.statusCode).toBe(200);
    await vi.waitFor(() => expect(stream.frames).toEqual([{ type: "hello", ts: expect.any(Number) }]));
    const event = { type: "daily-chat", chatId: "relay-chat" } as const;
    emit(event);
    await vi.waitFor(() => expect(stream.frames.at(-1)).toEqual(event));
    await server.revokeDevice(deviceId);
    await stream.closed;
  });

  it("resets a stalled subscriber and leaves Relay capacity available for repeated event reconnects", async () => {
    const stalled = pair.client.open();
    const ready = new Promise<void>((resolve) => stalled.once("readable", resolve));
    await stalled.send(Buffer.from(`GET /v1/events HTTP/1.1\r\nHost: moshi.local\r\nAuthorization: Bearer ${token}\r\n\r\n`));
    await ready;
    // The peer withholds read credit. Multiple distinct changes put pressure
    // on the HTTP socket while keeping each event below the client's line limit.
    for (let n = 0; n < 64; n++) emit({ type: "daily-chat", chatId: `${n}-${"a".repeat(1024)}` });
    await vi.waitFor(() => expect(stalled.error).toBeDefined());
    expect((await call("/v1/snapshot")).status).toBe(200);

    for (let n = 0; n < 17; n++) {
      const stream = pair.client.open();
      await stream.send(Buffer.from(`GET /v1/events HTTP/1.1\r\nHost: moshi.local\r\nAuthorization: Bearer ${token}\r\n\r\n`));
      await vi.waitFor(() => expect(stream.read()?.toString()).toContain("200 OK"), { interval: 5 });
      stream.reset();
    }
    expect((await call("/v1/snapshot")).status).toBe(200);
  });

  it("caps fresh and resumed initial output at 48 KiB of JSON through Relay", async () => {
    const limit = 48 * 1024;
    const screen = "\x1b[31m😀\n".repeat(4_000) + "\x1b[0m latest 界🖥";
    expect(Buffer.byteLength(screen)).toBeLessThan(limit);
    expect(Buffer.byteLength(JSON.stringify(screen))).toBeGreaterThan(limit);
    vi.mocked(terminal.ready).mockImplementation((connectionId) => output({ connectionId, data: screen, reset: true }));

    const fresh = await call("/v1/terminal/open", { ...terminalInput, initialOutput: 1 });
    const resumed = await call("/v1/terminal/open", { ...terminalInput, requestId: "resume-terminal", generation: fresh.body.generation, lastCursor: 0 });
    expect(fresh.body.resumed).toBe(false);
    expect(resumed.body.resumed).toBe(true);
    for (const result of [fresh, resumed]) {
      expect(result).toMatchObject({ status: 200, body: { initialOutput: { truncated: true } } });
      const data = result.body.initialOutput.data;
      expect(Buffer.byteLength(JSON.stringify(data))).toBeLessThanOrEqual(limit);
      expect(screen.endsWith(data)).toBe(true);
      expect(data.endsWith("latest 界🖥")).toBe(true);
      expect(Buffer.from(data).toString("utf8")).toBe(data);
    }
  });

  it("resizes a retried open and rejects the same request ID for a different target", async () => {
    const opened = await call("/v1/terminal/open", terminalInput);
    expect(opened.status).toBe(200);
    const resized = await call("/v1/terminal/open", { ...terminalInput, columns: 106, rows: 36 });
    expect(resized).toEqual(opened);
    expect(terminal.open).toHaveBeenCalledTimes(1);
    expect(terminal.resize).toHaveBeenCalledExactlyOnceWith(opened.body.connectionId, 106, 36);
    expect((await call("/v1/terminal/open", { ...terminalInput, sessionID: "other" })).status).toBe(409);
    expect((await call("/v1/terminal/open", { ...terminalInput, hostID: "other" })).status).toBe(409);
  });

  it("answers immediate polls on a quiet stream", async () => {
    const { body: { connectionId } } = await call("/v1/terminal/open", terminalInput);
    for (const immediate of [1, true]) {
      expect(await call("/v1/terminal/poll", { connectionID: connectionId, cursor: 0, immediate })).toEqual({
        status: 200, body: { cursor: 0, data: "", reset: false, truncated: false },
      });
    }
  }, 2_000);

  it("pages large baseline and live writes without dropping output or reporting exit early", async () => {
    const screen = "\x1b[31m\t\r\n\b\f\"\\😀界".repeat(4_000);
    vi.mocked(terminal.ready).mockImplementation((connectionId) => output({ connectionId, data: screen, reset: true }));
    const { body: { connectionId } } = await call("/v1/terminal/open", terminalInput);
    output({ connectionId, data: screen + " last output" });
    exited({ connectionId, exitCode: 17 });

    const pages: string[] = [];
    let cursor = 0;
    let exitCode: number | undefined;
    for (let attempt = 0; attempt < 6 && exitCode === undefined; attempt++) {
      const result = await call("/v1/terminal/poll", { connectionID: connectionId, cursor, immediate: 1 });
      expect(result.status).toBe(200);
      expect(result.body.cursor).toBeGreaterThan(cursor);
      expect(Buffer.byteLength(JSON.stringify(result.body.data))).toBeLessThanOrEqual(64 * 1024);
      expect(Buffer.from(result.body.data).toString("utf8")).toBe(result.body.data);
      pages.push(result.body.data);
      cursor = result.body.cursor;
      exitCode = result.body.exitCode;
    }
    expect(pages.length).toBeGreaterThan(1);
    expect(pages.join("")).toBe("\x18\x1bc" + screen + screen + " last output");
    expect(exitCode).toBe(17);
  });
});

/** A small RGB gradient PNG with no metadata. */
function gradientPng(width: number, height: number): Buffer {
  const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc = (data: Buffer): number => { let c = 0xffffffff; for (const byte of data) c = crcTable[(c ^ byte) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (type: string, data: Buffer): Buffer => {
    const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const length = Buffer.alloc(4); length.writeUInt32BE(data.length);
    const sum = Buffer.alloc(4); sum.writeUInt32BE(crc(body));
    return Buffer.concat([length, body, sum]);
  };
  const header = Buffer.alloc(13); header.writeUInt32BE(width, 0); header.writeUInt32BE(height, 4); header[8] = 8; header[9] = 2;
  const rows = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const at = y * (width * 3 + 1) + 1 + x * 3; rows[at] = 217; rows[at + 1] = Math.round(98 + y / 2); rows[at + 2] = Math.round(11 + x);
  }
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", header), chunk("IDAT", deflateSync(rows)), chunk("IEND", Buffer.alloc(0))]);
}

describe("mobile device permissions over the in-memory relay", () => {
  let directory: string;
  let server: MobileServer;
  let token: string;
  let terminal: MobileTerminal;
  let output: Parameters<MobileTerminal["onData"]>[0];
  let commands: MobileServerOptions["commands"];
  let serverOptions: MobileServerOptions;
  let files: NonNullable<MobileServerOptions["files"]>;
  const identities = new Map<string, string>();
  const endpoint = { serverId: "fixture", publicKeyB64Url: "unused", url: "wss://relay.invalid/ws" };

  async function exchange(path: string, data: Buffer | undefined, contentType: string, authorization: string, headers: OutgoingHttpHeaders = {}) {
    const { client, server: peer } = muxPair();
    const agent = new Agent();
    server.attachRelaySession(peer, { connectionId: randomUUID(), deviceId: identities.get(authorization) ?? "pairing", kind: "interactive" });
    agent.createConnection = () => new MuxStreamSocket(client.open(), "permission-fixture") as unknown as Socket;
    try {
      return await new Promise<{ status: number; data: Buffer; etag?: string }>((resolve, reject) => {
        const req = httpRequest({ agent, host: "moshi.local", path, method: data ? "POST" : "GET", headers: {
          ...headers,
          Connection: "close",
          ...(authorization ? { Authorization: `Bearer ${authorization}` } : {}),
          ...(data ? { "Content-Type": contentType, "Content-Length": data.length } : {}),
        } }, (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (chunk) => chunks.push(chunk));
          res.once("error", reject);
          res.once("end", () => resolve({ status: res.statusCode!, data: Buffer.concat(chunks), etag: res.headers.etag }));
        });
        req.once("error", reject);
        req.end(data);
      });
    } finally {
      agent.destroy();
      client.close();
      peer.close();
    }
  }
  async function call(path: string, body?: unknown, authorization = token) {
    const result = await exchange(path, body === undefined ? undefined : Buffer.from(JSON.stringify(body)), "application/json", authorization);
    return { status: result.status, body: JSON.parse(result.data.toString()) };
  }
  function binary(path: string, data?: Buffer) {
    return exchange(path, data, "application/octet-stream", token);
  }
  async function pair(permissions?: MobilePermissions, requested?: MobilePermissions): Promise<string> {
    const link = new URL(await server.createRelayPairing(endpoint, permissions));
    const response = await call("/v1/pair", { code: link.searchParams.get("code"), name: "test iPhone", ...requested }, "");
    expect(response.status).toBe(200);
    identities.set(response.body.token, response.body.deviceId);
    return response.body.token;
  }
  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), "elo-mobile-permissions-"));
    identities.clear();
    terminal = {
      open: vi.fn(async () => ({ connectionId: "terminal", transport: "ssh" })),
      ready: vi.fn(), write: vi.fn(), resize: vi.fn(), close: vi.fn(),
      onData: (listener) => { output = listener; return () => undefined; }, onExit: () => () => undefined,
    };
    commands = new Map([["task:create", vi.fn(() => ({ id: "task" }))]]);
    files = {
      upload: vi.fn(async () => ({ name: "test.bin" })),
      download: vi.fn(async (_host, _path, destination) => {
        await writeFile(destination, "file contents");
        return { name: "test.bin" };
      }),
    };
    serverOptions = {
      dataDirectory: directory, name: "test Mac", version: "test", terminal, commands, files,
      relayFingerprint: "a".repeat(64), onRelayAllowlistChanged: async () => {},
      snapshot: () => ({ hosts: [{ id: "h" }], tasks: [], sessions: [{ id: "s", hostID: "h", directory: "/tmp" }] }),
    };
    server = new MobileServer(serverOptions);
    await server.start();
    token = await pair();
  });
  afterEach(async () => { await server?.stop(); await rm(directory, { recursive: true, force: true }); });

  it("authorizes and deduplicates interrupts through the same write path as chat sends", async () => {
    const readOnly = await pair({ accessMode: "read-only" });
    const scoped = await pair({ restrictProjects: true, allowedProjectIds: ["h::/tmp"] });
    for (const command of ["mobile:session-chat-send", "mobile:session-chat-interrupt"]) {
      const run = vi.fn(async () => ({ sent: true }));
      commands.set(command, run);
      const body = { command, requestId: randomUUID(), input: { hostId: "h", sessionId: "s", sequence: 9 } };
      for (const device of [scoped, readOnly]) {
        expect((await call("/v1/snapshot", undefined, device)).body.capabilities).not.toContain(command);
        expect((await call("/v1/command", body, device)).status).toBe(403);
      }
      expect(run).not.toHaveBeenCalled();
      expect((await call("/v1/snapshot")).body.capabilities).toContain(command);
      for (let retry = 0; retry < 2; retry++) {
        expect((await call("/v1/command", body)).status).toBe(200);
      }
      expect(run).toHaveBeenCalledExactlyOnceWith(body.input);
    }
  });

  it("applies device permissions and write receipts to remote chat across relay connections", async () => {
    const readOnly = await pair({ accessMode: "read-only" });
    const scoped = await pair({ restrictProjects: true, allowedProjectIds: ["h::/tmp"] });
    const read = vi.fn(async () => ({ chats: [{ id: "c", hostId: "h" }] }));
    const send = vi.fn(async () => ({ chat: { id: "c", hostId: "h" }, queued: true }));
    commands.set("remote-chat:list", read);
    commands.set("remote-chat:send", send);
    const input = { hostId: "h", chatId: "c", text: "next", clientMessageId: randomUUID() };
    const write = { command: "remote-chat:send", input, requestId: randomUUID() };
    const list = { command: "remote-chat:list", input: { hostId: "h" } };
    expect((await call("/v1/snapshot", undefined, readOnly)).body.capabilities).toContain(list.command);
    expect((await call("/v1/command", list, readOnly)).body.result).toEqual({ chats: [{ id: "c", hostId: "h" }] });
    expect((await call("/v1/command", list, scoped)).status).toBe(403);
    for (const device of [scoped, readOnly]) {
      expect((await call("/v1/snapshot", undefined, device)).body.capabilities).not.toContain(write.command);
      expect((await call("/v1/command", write, device)).status).toBe(403);
    }
    expect(send).not.toHaveBeenCalled();
    for (let i = 0; i < 2; i++) expect((await call("/v1/command", write)).body.result).toMatchObject({ queued: true });
    expect(send).toHaveBeenCalledExactlyOnceWith(input);
    expect(read).toHaveBeenCalledOnce();
  });

  it("frames only structured Daily Chat answers for the shared V1 command parser", async () => {
    const run = vi.fn();
    commands.set(dailyChatChannels.answer, run);
    const command = dailyChatChannels.answer;
    const request = { chatId: "d", promptId: "p" };
    const structured = { kind: "permission", decisionId: "approve" };
    for (const answer of [{ structured }, { text: JSON.stringify({ structured }) }, { optionIds: ["allow"] }]) {
      const input = { ...request, answer };
      expect((await call("/v1/command", { command, input, requestId: randomUUID() })).status).toBe(200);
      expect(run).toHaveBeenLastCalledWith("structured" in answer
        ? { ...request, answer: { optionIds: ["elo:interaction:v2"], text: JSON.stringify(answer) } }
        : input);
    }
  });

  it("preserves Daily Chat interaction and event metadata across the mobile response filter", async () => {
    const snapshot = {
      plan: [{ title: "Check", status: "pending" }], activeTurn: { id: "t", startedAt: 1 },
      turnDiff: { turnId: "t", revision: 1, unifiedDiff: "+x", updatedAt: "now" },
      prompt: { interaction: { kind: "question", questions: [{ isSecret: false }] } },
      events: [{ id: "x", kind: "tool", text: "{}", at: "now", startedAt: 1, endedAt: 2, toolStatus: "completed",
        toolKind: "edit", artifacts: [{ id: "doc", revision: "2" }], approvalReceipt: { title: "Edit", answer: "OK" } }],
    };
    commands.set(dailyChatChannels.snapshot, () => ({ snapshot, apiKey: "filtered" }));
    const reply = await call("/v1/command", { command: dailyChatChannels.snapshot, input: { chatId: "d" } });
    expect(reply.body.result).toEqual({ snapshot });
  });

  async function sessionStartFixture({ cloud = false, externalCreate = true, remote = false, imageCache = true } = {}) {
    await server.stop();
    const home = await realpath(directory);
    const imageDirectory = join(home, "image cache $1");
    const remoteHome = join(home, "ssh home");
    if (remote) await mkdir(remoteHome);
    const host = { id: "h", displayName: "Test Mac", address: remote ? "ssh.example.test" : "127.0.0.1", sshPort: 22, username: userInfo().username,
      authKind: "ssh-agent", preferredTransport: "ssh", sessionKeeper: "daemon", createdAt: "", updatedAt: "" } as const;
    const snapshot: AppSnapshot = { hosts: [{ host, runtimeState: "online", sessions: [] }], tasks: [], stages: [], language: "zh-CN" };
    const local = snapshot.hosts[0];
    const store = new ManualSessionStore({ dataDirectory: home, createId: () => "one" });
    const { MOSHI_HOME: _moshiHome, ...runnerEnv } = process.env;
    const runner = new LocalCommandRunner({ env: { ...runnerEnv, HOME: remote ? remoteHome : home } });
    const typeCommand = vi.fn<NonNullable<SessionBackend["typeCommand"]>>(async () => "sent");
    const backend = {
      id: "moshi", listSessions: async () => [], capture: async () => "$ ", typeCommand,
      panes: async () => [{ paneId: "d123", currentCommand: "codex" }], resolveTarget: () => ({ paneId: "d123" }),
    } as unknown as SessionBackend;
    const backends = new SessionBackends([backend]);
    const createTerminal = vi.fn((value: unknown) => ({
      name: (value as CreateTmuxInput).name, backend: "moshi", terminalId: "d123", windows: 1, attachedClients: 0,
    }));
    const cloudProjects = new CloudProjectStore({ dataDirectory: home });
    const cloudPolicyStore = { get: vi.fn(async () => ({ allowCloudExecution: true })) };
    const resolveLaunchAccount = vi.fn(async () => ({
      status: "managed" as const, accountId: "profile-host", env: { CODEX_HOME: "/private/profile" }, unset: [],
    }));
    const aiProxyEnv = vi.fn(() => ({ HTTPS_PROXY: "http://localhost:1234" }));
    const createInternalSession = vi.fn(async (target: HostRecord, input: CreateSessionInput) => {
      const session = await store.create(target, input);
      local.sessions = await store.list();
      return session;
    });
    const chat = new MobileSessionChat(() => snapshot, backends, runner, {
      ...(cloud ? { cloudProjects, cloudPolicyStore, createInternalSession, resolveLaunchAccount, aiProxyEnv } : {}),
      ...(imageCache ? { localImageDirectory: imageDirectory } : {}),
    });
    commands.set("mobile:session-chat", (value) => chat.read(value));
    commands.set("tmux:create", createTerminal);
    const saveSession = vi.fn(async (value: unknown) => {
      const input = value as CreateSessionInput;
      if (input.cloud !== undefined || input.accountId !== undefined) throw new Error("External session:create cannot set cloud or accountId");
      const session = await store.create(host, input);
      local.sessions = await store.list();
      return { ...snapshot, createdSessionId: session.id };
    });
    if (externalCreate) commands.set("session:create", saveSession);
    serverOptions.snapshot = () => mobileSnapshot(snapshot);
    await server.start();
    const start = (input: object, requestId = randomUUID()) => call("/v1/command", { command: "mobile:session-start", input, requestId });
    return { home, imageDirectory, remoteHome, runner, store, createTerminal, typeCommand, start, snapshot, saveSession,
      cloudProjects, cloudPolicyStore, createInternalSession, resolveLaunchAccount, aiProxyEnv };
  }

  const png = Buffer.from("89504e470d0a1a0a", "hex");
  const photo = { name: "wrong.jpg", mimeType: "image/jpeg", data: png.toString("base64") };
  const jpeg = (size: number) => Buffer.alloc(size, Buffer.from("ffd8ff", "hex"));

  it.each(["Inspect this", ""])("stages private local photos and appends escaped paths to %j", async (prompt) => {
    const { start, imageDirectory, home, typeCommand } = await sessionStartFixture();
    const input = { hostId: "h", agent: "codex", prompt, images: [photo, { data: Buffer.from("GIF89a").toString("base64") }] };
    const requestId = randomUUID();
    for (let attempt = 0; attempt < 2; attempt++) {
      expect(await start(input, requestId)).toMatchObject({ status: 200, body: { result: { launch: "sent" } } });
    }
    expect((await stat(imageDirectory)).mode & 0o777).toBe(0o700);
    const files = await readdir(imageDirectory);
    expect(files).toHaveLength(2);
    const first = files.find((file) => file.endsWith(".png"))!;
    const second = files.find((file) => file.endsWith(".gif"))!;
    expect(await readFile(join(imageDirectory, first))).toEqual(png);
    expect((await stat(join(imageDirectory, first))).mode & 0o777).toBe(0o600);
    const paths = [first, second].map((name) => join(home, "image\\ cache\\ \\$1", name)).join(" ");
    const expected = prompt ? prompt + "\n\n" + paths : paths;
    expect(typeCommand).toHaveBeenCalledTimes(1);
    expect(typeCommand.mock.calls[0][2]).toContain(expected);
    expect(typeCommand.mock.calls[0][2]).not.toContain(photo.data);
  });

  it("decodes SSH photos using stdin in the target HOME and removes only expired uploads", async () => {
    const { start, remoteHome, runner, typeCommand, imageDirectory } = await sessionStartFixture({ remote: true });
    const uploads = join(remoteHome, ".moshi/uploads");
    await mkdir(uploads, { recursive: true });
    for (const name of ["image-old.png", "unrelated.txt"]) {
      await writeFile(join(uploads, name), "old");
      await utimes(join(uploads, name), 1, 1);
    }
    const run = vi.spyOn(runner, "run");
    expect(await start({ hostId: "h", agent: "claude", prompt: "Check", images: [photo] }))
      .toMatchObject({ status: 200, body: { result: { launch: "sent" } } });
    expect(run).toHaveBeenCalledWith(expect.objectContaining({ address: "ssh.example.test" }),
      ["sh", "-c", expect.any(String), "moshi-stage-image", "png"], { stdin: photo.data, timeoutMs: 30_000 });
    const files = await readdir(uploads);
    expect(files.sort()).toEqual([expect.stringMatching(/^image-[\da-f-]+\.png$/iu), "unrelated.txt"]);
    const file = join(uploads, files[0]);
    expect((await stat(uploads)).mode & 0o777).toBe(0o700);
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect(await readFile(file)).toEqual(png);
    expect(typeCommand.mock.calls[0][2]).toContain("Check\n\n" + file.replace("ssh home", "ssh\\ home"));
    await expect(stat(imageDirectory)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("validates the entire batch before SSH and rejects unsafe upload directories and replies", async () => {
    const { start, remoteHome, runner, createTerminal } = await sessionStartFixture({ remote: true });
    const run = vi.spyOn(runner, "run");
    const input = { hostId: "h", agent: "codex", images: [photo] };
    expect((await start({ ...input, images: [photo, { data: "bad" }] })).status).toBe(400);
    expect((await start({ ...input, prompt: "x".repeat(32_000) })).status).toBe(400);
    expect(run).not.toHaveBeenCalled();
    await mkdir(join(remoteHome, ".moshi"));
    await symlink(remoteHome, join(remoteHome, ".moshi/uploads"));
    expect((await start(input)).status).toBe(400);
    expect(await readdir(remoteHome)).toEqual([".moshi"]);
    for (const stdout of ["relative.png", "/tmp/file\nextra", "/tmp/file\u0000.png"]) {
      run.mockResolvedValueOnce({ exitCode: 0, stdout, stderr: "" });
      expect((await start(input)).status).toBe(400);
    }
    expect(createTerminal).not.toHaveBeenCalled();
  });

  it("rejects oversized merged prompts and removes the staged files", async () => {
    const { start, imageDirectory, createTerminal } = await sessionStartFixture();
    await mkdir(imageDirectory);
    expect(await start({ hostId: "h", agent: "codex", prompt: "x".repeat(31_990), images: [photo] }))
      .toMatchObject({ status: 400, body: { error: expect.stringContaining("32000") } });
    expect(await readdir(imageDirectory)).toEqual([]);
    expect(createTerminal).not.toHaveBeenCalled();
  });

  it("passes staged photos to Codex Cloud as image flags alongside existing imagePaths", async () => {
    const { start, imageDirectory, typeCommand } = await sessionStartFixture({ cloud: true });
    await mkdir(imageDirectory);
    const existing = join(imageDirectory, "image-a.jpg");
    await writeFile(existing, Buffer.from("ffd8ff", "hex"));
    const webp = Buffer.from("RIFF1234WEBP");
    expect(await start({ cloud: { provider: "codex" }, imagePaths: [existing], images: [{ data: webp.toString("base64") }] }))
      .toMatchObject({ status: 200, body: { result: { launch: "sent" } } });
    const saved = join(imageDirectory, (await readdir(imageDirectory)).find((file) => file.endsWith(".webp"))!);
    expect(await readFile(saved)).toEqual(webp);
    expect((await stat(saved)).mode & 0o777).toBe(0o600);
    const command = typeCommand.mock.calls[0][2];
    expect(command).toContain("codex --cloud");
    expect(command).toContain("-i '" + existing + "' -i '" + saved + "'");
  });

  it("rejects malformed photo batches and unsupported launches before writing any files", async () => {
    const { start, imageDirectory, createTerminal } = await sessionStartFixture({ cloud: true });
    const input = { hostId: "h", agent: "codex", images: [photo] };
    for (const images of [photo, Array(9).fill(photo), [null], [{}], [{ data: "" }], [{ data: 42 }],
      [{ data: photo.data + "!" }], [photo, { data: "dGV4dA==", mimeType: "image/png" }],
      [{ data: jpeg(2 * 1024 * 1024 + 1).toString("base64") }]]) {
      expect(await start({ ...input, images })).toMatchObject({ status: 400, body: { error: expect.stringContaining("图片") } });
    }
    for (const extra of [{ agent: "shell" }, { hostId: "missing" }, { checkout: "worktree" }, { effort: "invalid" }]) {
      expect((await start({ ...input, ...extra })).status).toBe(400);
    }
    expect((await start({ cloud: { provider: "agy" }, images: [photo] })).body.error).toContain("AGY");
    expect(createTerminal).not.toHaveBeenCalled();
    await expect(stat(imageDirectory)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("checks the combined Codex Cloud Base64 budget before staging", async () => {
    const { start, imageDirectory, createTerminal } = await sessionStartFixture({ cloud: true });
    await mkdir(imageDirectory);
    const existing = join(imageDirectory, "image-a.jpg");
    await writeFile(existing, jpeg(2 * 1024 * 1024));
    const images = [{ data: jpeg(1024 * 1024).toString("base64") }];
    const response = await start({ cloud: { provider: "codex" }, imagePaths: [existing], images });
    expect(response).toMatchObject({ status: 400, body: { error: expect.stringContaining("4 MiB") } });
    expect(await readdir(imageDirectory)).toEqual(["image-a.jpg"]);
    expect(createTerminal).not.toHaveBeenCalled();
  });

  it("requires the configured staging directory for Codex Cloud", async () => {
    const { start, createTerminal } = await sessionStartFixture({ cloud: true, imageCache: false });
    expect(await start({ cloud: { provider: "codex" }, images: [photo] }))
      .toMatchObject({ status: 400, body: { error: expect.stringContaining("暂存目录") } });
    expect(createTerminal).not.toHaveBeenCalled();
  });

  it("allows large photo requests only for attachment commands and file writes", async () => {
    const input = { hostId: "h", agent: "codex", images: [{ data: jpeg(760_000).toString("base64") }] };
    expect(input.images[0].data.length).toBeGreaterThan(1_000_000);
    const { start } = await sessionStartFixture();
    expect((await start(input)).status).toBe(200);
    for (const command of ["remote-chat:create", "remote-chat:send", "daily-chat:send", "remote-file:write", "task:create"]) {
      const handler = vi.fn(() => ({ ok: true }));
      commands.set(command, handler);
      const response = await call("/v1/command", { command, requestId: randomUUID(), input });
      expect(response.status, command).toBe(command === "task:create" ? 413 : 200);
      expect(handler).toHaveBeenCalledTimes(command === "task:create" ? 0 : 1);
    }
  });

  it("launches a shared Codex project on this Mac with the host's policy and account", async ({ onTestFinished }) => {
    const { home, start, snapshot, cloudProjects, cloudPolicyStore, resolveLaunchAccount, aiProxyEnv,
      createInternalSession, saveSession, typeCommand, createTerminal } = await sessionStartFixture({ cloud: true });
    setAgentSandboxSettingsStore({ get: async () => ({ mode: "read-only", networkAccess: "none", autoApplyProjectContract: true }) });
    onTestFinished(() => setAgentSandboxSettingsStore(undefined));
    const project = await cloudProjects.save({ name: "ELO", repo: "owner/ELO", codexEnvId: "asenvcfg_elo", localDirectory: home });
    const input = { cloud: { provider: "codex", projectId: project.id } };
    const readOnly = await pair({ accessMode: "read-only" });
    expect(await call("/v1/command", { command: "mobile:session-start", requestId: randomUUID(), input }, readOnly))
      .toMatchObject({ status: 403, body: { code: "device_read_only" } });
    expect(cloudPolicyStore.get).not.toHaveBeenCalled();
    cloudPolicyStore.get.mockResolvedValueOnce({ allowCloudExecution: false });
    expect(await start(input)).toMatchObject({ status: 400, body: { error: expect.stringContaining("allowCloudExecution") } });
    expect(resolveLaunchAccount).not.toHaveBeenCalled();
    expect(createTerminal).not.toHaveBeenCalled();

    const requestId = randomUUID();
    const response = await start(input, requestId);
    expect(response).toMatchObject({ status: 200, body: {
      result: { sessionId: "manual:h:one", hostId: "h", directory: home, launch: "sent" },
      workspace: { sessions: [{
        agentType: "codex", cloudProvider: "codex", cloudEnvId: "asenvcfg_elo",
        cloudProjectId: project.id, cloudProjectName: "ELO", cloudRepo: "owner/ELO",
      }] },
    } });
    expect(JSON.stringify(response.body)).not.toMatch(/profile-host|CODEX_HOME|HTTPS_PROXY|environmentKind/u);
    expect((await start(input, requestId)).body.result).toEqual(response.body.result);
    expect(cloudPolicyStore.get).toHaveBeenCalledTimes(2);
    expect(resolveLaunchAccount).toHaveBeenCalledExactlyOnceWith("codex", snapshot.hosts[0].host, { savedEnv: undefined });
    expect(aiProxyEnv).toHaveBeenCalledTimes(1);
    expect(createTerminal).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      hostId: "h", cwd: home, launchEnv: { CODEX_HOME: "/private/profile", HTTPS_PROXY: "http://localhost:1234" },
    }));
    expect(typeCommand.mock.calls[0][2]).toContain("codex --cloud --env asenvcfg_elo");
    expect(createInternalSession).toHaveBeenCalledTimes(1);
    expect(saveSession).not.toHaveBeenCalled();
    expect(await new ManualSessionStore({ dataDirectory: home }).list()).toMatchObject([{
      accountId: "profile-host", agentType: "codex",
      cloud: { provider: "codex", envId: "asenvcfg_elo", projectId: project.id, projectName: "ELO", repo: "owner/ELO" },
    }]);
  });

  it("resolves the local alias and AGY agent with only the internal session writer", async () => {
    const { start, snapshot, store, typeCommand, cloudProjects, resolveLaunchAccount } =
      await sessionStartFixture({ cloud: true, externalCreate: false });
    const { id } = await cloudProjects.save({ name: "ELO", repo: "owner/ELO", agyProject: "elo-remote" });
    snapshot.hosts.unshift({ host: { ...snapshot.hosts[0].host, id: "forwarded", sshPort: 2222 }, runtimeState: "online", sessions: [] });
    const cloud = { provider: "agy", projectId: id };
    expect(await start({ hostId: "forwarded", cloud })).toMatchObject({ status: 400, body: { error: expect.stringContaining("local host") } });
    expect(await start({ hostId: "local", cloud })).toMatchObject({ status: 200, body: { result: { hostId: "h", launch: "sent" } } });
    expect(typeCommand.mock.calls[0][2]).toContain("--remote-agent");
    expect(typeCommand.mock.calls[0][2]).toContain("--project elo-remote");
    expect(resolveLaunchAccount).not.toHaveBeenCalled();
    expect(await store.list()).toMatchObject([{
      agentType: "antigravity", cloud: { provider: "agy", projectId: id, requestedProject: "elo-remote", repo: "owner/ELO" },
    }]);
  });

  it("shares project records with read-only phones and restricts changes to full access", async () => {
    const { cloudProjects } = await sessionStartFixture({ cloud: true });
    expect((await call("/v1/snapshot")).body.capabilities).toEqual(expect.arrayContaining([
      "mobile:session-start", "mobile:cloud-session-start",
    ]));
    const readOnly = await pair({ accessMode: "read-only" });
    const list = "cloud-projects:list", save = "cloud-projects:save", remove = "cloud-projects:delete";
    const capabilities = (await call("/v1/snapshot", undefined, readOnly)).body.capabilities;
    expect(capabilities).toContain(list);
    for (const command of [save, remove, "mobile:session-start", "mobile:cloud-session-start"]) expect(capabilities).not.toContain(command);
    const input = { name: "ELO", repo: "https://github.com/owner/ELO.git", codexEnvId: "asenvcfg_elo", agyProject: "elo" };
    const saved = await call("/v1/command", { command: save, input, requestId: randomUUID() });
    expect(saved).toMatchObject({ status: 200, body: { result: { ...input, repo: "owner/ELO", id: expect.any(String) } } });
    const project = saved.body.result;
    const { id } = project;
    expect(await cloudProjects.get(id)).toEqual(project);
    for (const command of [save, remove]) {
      expect(await call("/v1/command", { command, requestId: randomUUID(), input: { ...input, id, name: "Changed" } }, readOnly))
        .toMatchObject({ status: 403, body: { code: "device_read_only" } });
    }
    expect((await call("/v1/command", { command: list }, readOnly)).body.result).toEqual([project]);
    const scoped = await pair({ allowedProjectIds: ["/project"] });
    expect(await call("/v1/command", { command: list }, scoped)).toMatchObject({ status: 403, body: { code: "project_forbidden" } });
    expect((await call("/v1/command", { command: remove, requestId: randomUUID(), input: { id: "-invalid" } })).status).toBe(400);
    for (const removed of [true, false]) {
      expect(await call("/v1/command", { command: remove, requestId: randomUUID(), input: { id } }))
        .toMatchObject({ status: 200, body: { result: { removed } } });
    }
    expect((await call("/v1/command", { command: list }, readOnly)).body.result).toEqual([]);
  });

  it.each(["codex", "agy", "unknown"])("gates terminal input and local image uploads on the owned %s cloud stream", async (provider) => {
    const upload = vi.fn();
    commands.set("mobile:session-upload-directory", upload);
    serverOptions.snapshot = () => ({ sessions: [
      { hostID: "other", id: "s", kind: "tmux" },
      { hostID: "h", id: "s", kind: "tmux", cloudProvider: provider },
    ] });
    const opened = await call("/v1/terminal/open", { requestId: "cloud-open", hostID: "h", sessionID: "s", columns: 80, rows: 24 });
    expect(opened.status).toBe(200);
    const connectionID = opened.body.connectionId;
    output({ connectionId: connectionID, data: "cloud output" });
    expect(await call("/v1/terminal/poll", { connectionID, cursor: 0 })).toMatchObject({ status: 200, body: { data: "cloud output" } });
    const refusal = { status: 403, body: { code: "cloud_session_read_only" } };
    expect(await call("/v1/command", { command: "mobile:session-upload-directory", requestId: "upload",
      input: { hostId: "h", sessionId: "s" } })).toMatchObject(refusal);
    expect(upload).not.toHaveBeenCalled();
    const write = { connectionID, data: "hello\r", hostID: "other", sessionID: "s" };
    expect(await call("/v1/terminal/write", { connectionID, requestId: "image", data: "\x1b[200~/tmp/photo.png\x1b[201~" }))
      .toMatchObject(refusal);
    const response = await call("/v1/terminal/write", { ...write, requestId: "cloud-write" });
    if (provider === "unknown") {
      expect(response).toMatchObject(refusal);
      serverOptions.snapshot = () => ({ sessions: [] });
      expect(await call("/v1/terminal/write", { ...write, requestId: "after-removal" })).toMatchObject(refusal);
      expect(terminal.write).not.toHaveBeenCalled();
    } else {
      expect(response).toMatchObject({ status: 200, body: { ok: true } });
      expect(terminal.write).toHaveBeenCalledExactlyOnceWith(connectionID, write.data);
    }
  });

  it("rejects forged accounts on either entry point and all external session:create cloud fields", async () => {
    const { start, createTerminal, createInternalSession, saveSession, resolveLaunchAccount, store } = await sessionStartFixture({ cloud: true });
    const refusal = { status: 403, body: { code: "cloud_session_desktop_only" } };
    await expect(commands.get("mobile:session-start")!({ hostId: "h", cloud: { provider: "codex" }, accountId: "profile" })).rejects.toMatchObject({
      code: "cloud_session_desktop_only",
    });
    for (const accountId of ["profile", null, ""]) {
      expect(await start({ hostId: "h", agent: "codex", accountId })).toMatchObject(refusal);
      expect(await start({ cloud: { provider: "codex" }, accountId })).toMatchObject(refusal);
    }
    for (const field of [{ cloud: { provider: "codex" } }, { cloud: { provider: "agy" } }, { cloud: null }, { accountId: "profile" }, { accountId: null }]) {
      expect(await call("/v1/command", { command: "session:create", requestId: randomUUID(),
        input: { hostId: "h", kind: "tmux", name: "work", tmuxTarget: "work", ...field } })).toMatchObject(refusal);
    }
    expect(resolveLaunchAccount).not.toHaveBeenCalled();
    expect(createTerminal).not.toHaveBeenCalled();
    expect(createInternalSession).not.toHaveBeenCalled();
    expect(saveSession).not.toHaveBeenCalled();
    expect(await store.list()).toEqual([]);
  });

  it("refuses invalid cloud launches before creating a terminal or using a local fallback", async () => {
    const { start, createTerminal, resolveLaunchAccount, snapshot } = await sessionStartFixture({ cloud: true });
    for (const cloud of [null, false, {}, { provider: "unknown" }, { provider: "codex", projectId: "-bad" },
      { provider: "codex", projectId: "missing" }, { provider: "agy", envId: "env" }]) {
      expect((await start({ hostId: "h", cloud })).status).toBe(400);
    }
    const cloud = { provider: "codex" };
    expect((await start({ agent: "agy", cloud })).body.error).toContain("requires agent codex");
    expect((await start({ cloud, checkout: "worktree", directory: "/repo" })).body.error).toContain("worktree");
    snapshot.hosts[0].host = { ...snapshot.hosts[0].host, sshPort: 2222 };
    expect((await start({ cloud })).body.error).toContain("Local session host not found");
    expect(resolveLaunchAccount).not.toHaveBeenCalled();
    expect(createTerminal).not.toHaveBeenCalled();
  });

  it("never falls back to external session:create for cloud metadata", async () => {
    const { start, createTerminal, saveSession } = await sessionStartFixture();
    const { capabilities } = (await call("/v1/snapshot")).body;
    expect(capabilities).toContain("mobile:session-start");
    expect(capabilities).not.toContain("mobile:cloud-session-start");
    expect(await start({ cloud: { provider: "codex" } })).toMatchObject({ status: 400, body: { error: expect.stringContaining("unavailable") } });
    expect(createTerminal).not.toHaveBeenCalled();
    expect(saveSession).not.toHaveBeenCalled();
  });

  it("keeps desktop start and terminal IPC inaccessible even when the registry includes them", async () => {
    const run = vi.fn();
    for (const command of ["session:start", "terminal:write", "agent:paste"]) {
      commands.set(command, run);
      expect((await call("/v1/command", { command, requestId: randomUUID(), input: { hostId: "h", sessionId: "s" } })).status).toBe(404);
    }
    expect(run).not.toHaveBeenCalled();
  });

  it("checks live cloud metadata for handoff, history, Bot links and terminal writes", async () => {
    const { snapshot, createTerminal } = await sessionStartFixture();
    const sessions = snapshot.hosts[0]!.sessions;
    sessions.push({ id: "s", hostId: "h", provider: "moshi", remoteSessionId: "work", cwd: "/project", runtimeState: "idle" });
    const { body: { connectionId: connectionID } } = await call("/v1/terminal/open", {
      requestId: "open", hostID: "h", sessionID: "s", columns: 80, rows: 24,
    });
    expect((await call("/v1/terminal/write", { connectionID, requestId: "local", data: "\0" })).status).toBe(200);
    sessions[0]!.cloud = { provider: "agy", requestedProject: "project" };
    const refusal = { status: 403, body: { code: "cloud_session_read_only" } };
    for (const command of ["mobile:session-handoff", "mobile:agent-history"]) {
      expect(await call("/v1/command", { command, requestId: randomUUID(), input: { hostId: "h", sessionId: "s" } })).toMatchObject(refusal);
    }
    const setConversationOptions = vi.fn();
    const bots = new MobileBots({ getConversation: () => ({ linkedTargets: [] }), setConversationOptions } as never,
      {} as never, {} as never, {} as never, () => snapshot, vi.fn(), vi.fn());
    commands.set("mobile:bot-link-session", (value) => bots.linkSession(value));
    expect(await call("/v1/command", { command: "mobile:bot-link-session", requestId: randomUUID(),
      input: { conversationId: "chat", hostId: "h", sessionId: "s" } })).toMatchObject({ status: 400, body: { error: expect.stringContaining("Bot 接管") } });
    expect(setConversationOptions).not.toHaveBeenCalled();
    expect((await call("/v1/terminal/write", { connectionID, requestId: "cloud", data: "hello" })).status).toBe(200);
    sessions[0]!.cloud = { provider: "unknown" };
    expect(await call("/v1/terminal/write", { connectionID, requestId: "unknown", data: "blocked" })).toMatchObject(refusal);
    sessions.length = 0;
    expect(await call("/v1/terminal/write", { connectionID, requestId: "unlisted", data: "blocked" })).toMatchObject(refusal);
    expect(terminal.write).toHaveBeenCalledTimes(2);
    expect(terminal.write).toHaveBeenLastCalledWith(connectionID, "hello");
    expect(createTerminal).not.toHaveBeenCalled();
  });

  it.each([
    { agent: undefined, images: null }, { agent: "", images: [] }, { agent: "shell", images: undefined },
  ])("starts a current-checkout daemon shell with agent $agent and replays its receipt", async ({ agent, images }) => {
    const { start, createTerminal, typeCommand, store } = await sessionStartFixture();
    const input = { hostId: "h", directory: "/project", checkout: "current", agent, images };
    const requestId = randomUUID();
    const result = { sessionId: "manual:h:one", hostId: "h", directory: "/project", launch: "none" };
    const response = await start(input, requestId);
    expect(response).toMatchObject({ status: 200, body: { workspace: { sessions: [
      { id: result.sessionId, name: "project", remoteSessionID: "d123" },
    ] } } });
    expect(response.body.result).toEqual(result);
    expect((await start(input, requestId)).body.result).toEqual(result);
    expect(createTerminal).toHaveBeenCalledExactlyOnceWith({ hostId: "h", name: "project", cwd: "/project", exclusive: true });
    expect(await store.list()).toMatchObject([{ provider: "moshi", remoteSessionId: "d123" }]);
    expect(typeCommand).not.toHaveBeenCalled();
  });

  it.each([["agy", "gemini-4-neon-xhigh"], ["gemini", "gemini-pro"]])("normalizes legacy mobile effort for %s", async (agent, model) => {
    const { start, typeCommand } = await sessionStartFixture();
    const response = await start({ hostId: "h", directory: "/project", checkout: "current", agent, model, effort: "high" });
    expect(response.status).toBe(200);
    expect(response.body.result).not.toHaveProperty("launchError");
    if (agent === "agy") {
      expect(typeCommand).toHaveBeenCalledExactlyOnceWith(expect.anything(), "d123", expect.stringContaining(model),
        expect.objectContaining({ agent: "antigravity", args: ["--model", model], launchId: expect.stringMatching(/^[0-9a-f]{16}$/u) }));
    } else {
      expect(typeCommand).toHaveBeenCalledExactlyOnceWith(expect.anything(), "d123", expect.stringContaining(model));
    }
    expect(typeCommand.mock.calls[0][2]).not.toContain("--effort");
  });

  it.each([
    { input: { worktreeBase: "stable" }, ref: "stable" },
    { input: { worktreeBase: "HEAD", baseRef: "stable" }, ref: "HEAD" },
    { input: { baseRef: "stable" }, ref: "stable" },
    { input: { worktreeBase: "", baseRef: "stable" }, ref: "stable" },
  ])("starts an agent in a real worktree from $input and records its origin and daemon target", async ({ input, ref }) => {
    const { home, start, createTerminal, typeCommand, store } = await sessionStartFixture();
    const { repo, git } = await worktreeRepo(home);
    const base = git("rev-parse", ref);

    const response = await start({ hostId: "h", directory: join(repo, "src"), checkout: "worktree", agent: "codex",
      name: "new-session", worktreeTask: "fix tests", worktreeBranch: "feature/tests", ...input, prompt: "Run the tests" });
    const path = join(home, ".moshi", "worktrees", "project-fix-tests");
    const cwd = join(path, "src");
    expect(response.status).toBe(200);
    expect(response.body.result).toEqual({ sessionId: "manual:h:one", hostId: "h", directory: cwd, launch: "sent",
      worktree: { repo, path, branch: "feature/tests", base } });
    expect(git("-C", path, "rev-parse", "HEAD")).toBe(base);
    expect(createTerminal).toHaveBeenCalledExactlyOnceWith({ hostId: "h", name: "new-session", cwd, exclusive: true });
    expect(await store.list()).toMatchObject([{ provider: "moshi", remoteSessionId: "d123", cwd, agentType: "codex",
      worktree: { repo, path, branch: "feature/tests" } }]);
    expect(typeCommand).toHaveBeenCalledWith(expect.anything(), "d123", expect.stringContaining("Run the tests"), expect.anything());
  });

  it("returns the saved session with its launch error when the agent cannot start", async () => {
    const { start, typeCommand } = await sessionStartFixture();
    typeCommand.mockRejectedValueOnce(new Error("Agent unavailable"));
    const response = await start({ hostId: "h", agent: "codex" });
    expect(response.status).toBe(200);
    expect(response.body.result).toEqual({
      sessionId: "manual:h:one", hostId: "h", directory: "", launch: "failed", launchError: "Agent unavailable",
    });
  });

  it("rejects unknown hosts and invalid session options before creating a terminal", async () => {
    const { start, createTerminal } = await sessionStartFixture();
    expect(await start({ hostId: "missing" })).toMatchObject({ status: 400, body: { error: "Session host not found." } });
    expect((await start({ hostId: "h", agent: false })).status).toBe(400);
    expect((await start({ hostId: "h", checkout: "worktree" })).status).toBe(400);
    expect((await start({ hostId: "h", worktreeBase: false, baseRef: "main" })).status).toBe(400);
    expect(createTerminal).not.toHaveBeenCalled();
  });

  it.each([
    { restrictProjects: true },
    { restrictProjects: true, allowedProjectIds: [] },
  ])("refuses a Tailscale or relay pairing without selected projects for %j", async (permissions) => {
    const before = server.relayAllowlist();
    expect(() => server.createPairing(permissions)).toThrow("限制项目访问时至少选择一个项目");
    await expect(server.createRelayPairing(endpoint, permissions)).rejects.toThrow("限制项目访问时至少选择一个项目");
    expect(server.relayAllowlist()).toEqual(before);
  });

  it.each([undefined, false, true])("keeps an empty allowlist at zero access after restart with restrictProjects=%s", async (restrictProjects) => {
    token = await pair({ allowedProjectIds: [] }, { allowedProjectIds: ["/"] });
    const id = identities.get(token)!;
    const history = vi.fn(() => "private history");
    commands.set("tmux:capture-history", history);
    const expectNoAccess = async () => {
      expect(server.isDeviceAuthorized(id)).toBe(false);
      expect((await call("/v1/snapshot")).body.workspace).toEqual({ hosts: [], sessions: [], tasks: [], stages: [], bots: [], messages: [] });
      for (const [path, body] of [
        ["/v1/command", { command: "tmux:capture-history", input: { hostId: "h", sessionId: "s" } }],
        ["/v1/terminal/open", { hostID: "h", sessionID: "s" }],
      ] as const) {
        expect(await call(path, body)).toMatchObject({ status: 403, body: { code: "project_forbidden" } });
      }
      expect((await binary("/v1/files/download?hostId=h&path=/tmp/file")).status).toBe(403);
      expect((await binary("/v1/files/upload?hostId=h&directory=/tmp&name=file", Buffer.from("test"))).status).toBe(403);
    };
    await expectNoAccess();
    const path = join(directory, "relay-devices.json");
    const devices = JSON.parse(await readFile(path, "utf8"));
    await server.stop();
    await writeFile(path, JSON.stringify(devices.map((device: { id: string }) =>
      device.id === id ? { ...device, restrictProjects } : device)));
    server = new MobileServer(serverOptions);
    await server.start();
    expect(server.pairedDevices).toContainEqual(expect.objectContaining({ id, allowedProjectIds: [] }));
    await expectNoAccess();
    expect(history).not.toHaveBeenCalled();
    expect(terminal.open).not.toHaveBeenCalled();
    expect(files.download).not.toHaveBeenCalled();
    expect(files.upload).not.toHaveBeenCalled();
  });

  it("grants SSH session access only to its host, even when the local project has the identical path", async () => {
    serverOptions.snapshot = () => ({
      hosts: [{ id: "local", isLocal: true }, { id: "ssh-host", isLocal: false }],
      sessions: [
        { id: "local-app", hostID: "local", directory: "/srv/app" },
        { id: "ssh-app", hostID: "ssh-host", directory: "/srv/app" },
      ],
    });
    const history = vi.fn(() => "history");
    commands.set("tmux:capture-history", history);
    const ssh = await pair({ restrictProjects: true, allowedProjectIds: ["ssh-host::/srv/app"] });
    const unknown = await pair({ allowedProjectIds: ["missing-host::/srv/app"] });
    await server.stop();
    server = new MobileServer(serverOptions);
    await server.start();
    const command = (hostId: string, sessionId: string, authorization: string) =>
      call("/v1/command", { command: "tmux:capture-history", input: { hostId, sessionId } }, authorization);
    const workspace = (await call("/v1/snapshot", undefined, ssh)).body.workspace;
    expect(workspace.hosts).toEqual([{ id: "ssh-host", isLocal: false }]);
    expect(workspace.sessions).toEqual([{ id: "ssh-app", hostID: "ssh-host", directory: "/srv/app" }]);
    expect(await command("ssh-host", "ssh-app", ssh)).toMatchObject({ status: 200, body: { result: "history" } });
    expect(await command("local", "local-app", ssh)).toMatchObject({ status: 403, body: { code: "project_forbidden" } });
    expect(await command("local", "local-app", unknown)).toMatchObject({ status: 403, body: { code: "project_forbidden" } });
    expect(await command("ssh-host", "ssh-app", unknown)).toMatchObject({ status: 403, body: { code: "project_forbidden" } });
    expect((await call("/v1/snapshot", undefined, unknown)).body.workspace.hosts).toEqual([]);
    expect(history).toHaveBeenCalledExactlyOnceWith({ hostId: "ssh-host", sessionId: "ssh-app" });
  });

  it("keeps the desktop's read-only grant through restart and allows snapshots, status and history", async () => {
    const restricted = await pair({ accessMode: "read-only" }, { accessMode: "full" });
    const { id } = server.pairedDevices.find((device) => device.accessMode === "read-only")!;
    await server.stop();
    server = new MobileServer(serverOptions);
    await server.start();
    expect(server.pairedDevices).toContainEqual(expect.objectContaining({ id, accessMode: "read-only" }));
    const history = vi.fn(() => "terminal history");
    commands.set("tmux:capture-history", history);
    const mutations = ["task:create", "stage:delete", "mobile:approval-resolve", "mobile:session-approval-decide",
      "mobile:bot-send", "remote-entry:delete", ...workspaceWriteCommands];
    mutations.slice(1).forEach((command) => commands.set(command, vi.fn()));
    const snapshot = await call("/v1/snapshot", undefined, restricted);
    expect(snapshot.body.workspace.sessions.map((session: { id: string }) => session.id)).toEqual(["s"]);
    expect(snapshot.body.capabilities).toContain("tmux:capture-history");
    for (const name of mutations) expect(snapshot.body.capabilities).not.toContain(name);
    const diagnostics = await call("/v1/command", { command: "mobile:diagnostics", input: {} }, restricted);
    expect(diagnostics).toMatchObject({ status: 200, body: { result: { capabilities: snapshot.body.capabilities } } });
    expect(await call("/v1/terminal/stream?connectionID=terminal&cursor=0", undefined, restricted))
      .toMatchObject({ status: 403, body: { code: "device_read_only" } });
    expect((await call("/v1/notifications/status", {}, restricted)).status).toBe(200);
    expect((await call("/v1/command", { command: "tmux:capture-history", input: { hostId: "h", sessionId: "s" } }, restricted)).body.result).toBe("terminal history");
    for (const command of mutations) {
      expect(await call("/v1/command", { command, input: {}, requestId: randomUUID() }, restricted)).toMatchObject({ status: 403, body: { code: "device_read_only" } });
      expect(commands.get(command)).not.toHaveBeenCalled();
    }
    for (const route of ["terminal/open", "terminal/write", "terminal/resize", "terminal/discussion-create", "notifications/register", "preview/open", "simulator/input", "voice/import", "files/upload?hostId=h"]) {
      expect((await call(`/v1/${route}`, {}, restricted)).status).toBe(403);
    }
    expect(terminal.open).not.toHaveBeenCalled();
    expect(terminal.write).not.toHaveBeenCalled();
    expect(files.upload).not.toHaveBeenCalled();
    expect((await call("/v1/command", { command: "task:create", input: {}, requestId: "legacy-full" })).status).toBe(200);
  });
  it("filters both snapshot types and binds scoped commands to the actual host, session and task", async () => {
    const snapshot = serverOptions.snapshot;
    serverOptions.snapshot = () => ({ ...snapshot() as object,
      hosts: [{ id: "h", isLocal: true }, { id: "remote" }, { id: "other" }],
      sessions: [
        { id: "allowed", hostID: "h", directory: "/work/project/sub" },
        { id: "remote-allowed", hostID: "remote", directory: "/srv/work" },
        { id: "neighbor", hostID: "h", directory: "/work/project-other" },
        { id: "wrong-host", hostID: "other", directory: "/work/project/sub" },
      ],
      tasks: [{ id: "in", sessionID: "allowed", stageID: "in-stage" }, { id: "out", sessionID: "neighbor", stageID: "out-stage" }],
      stages: [{ id: "in-stage" }, { id: "out-stage" }], bots: [{ id: "private-bot" }], messages: [{ id: "private-message" }],
    });
    serverOptions.resolveProject = (id) => id === "prod-workspace" ? { hostId: "remote", path: "/srv/work" } : undefined;
    const allowedProjectIds = ["/work/project", "prod-workspace"];
    const scoped = await pair({ allowedProjectIds }, { allowedProjectIds: ["/"] });
    const log = vi.fn(() => "session log");
    const edit = vi.fn(() => ({ taskId: "in" }));
    const bot = vi.fn();
    commands.set("mobile:session-chat", log);
    commands.set("mobile:task-edit", edit);
    commands.set("mobile:bot-snapshot", bot);
    const unscoped = [
      ...workspaceWriteCommands, "mobile:global-search", "mobile:thread-summary", "mobile:artifacts-list", "mobile:notes-list",
      "mobile:project-scripts", "mobile:checkpoint-list", "mobile:session-image-thumb", "mobile:agent-history",
      "mobile:cli-status", "mobile:env-doctor", "mobile:usage-stats", "mobile:usage", "mobile:diagnostics",
      "remote-mcp:list", "remote-preview:ports", "remote-files:search", "remote-git:branches",
      "remote-git:pr-list", "remote-git:worktrees", "remote-git:issues", "remote-git:pr-comments",
    ];
    for (const name of unscoped) commands.set(name, vi.fn());
    const command = (name: string, input: object) => call("/v1/command", { command: name, input, requestId: randomUUID() }, scoped);
    const full = await exchange("/v1/snapshot", undefined, "application/json", token);
    const scopedReply = await exchange("/v1/snapshot", undefined, "application/json", scoped, { "If-None-Match": full.etag! });
    expect(scopedReply.status).toBe(200);
    expect(scopedReply.etag).not.toBe(full.etag);
    const { workspace, capabilities, directEndpoints } = JSON.parse(scopedReply.data.toString());
    expect(capabilities).toContain("mobile:session-chat");
    expect(capabilities).not.toContain("mobile:events");
    expect(capabilities).not.toContain("mobile:terminal-stream");
    expect(directEndpoints).toBeUndefined();
    const unchanged = await exchange("/v1/snapshot", undefined, "application/json", scoped, { "If-None-Match": scopedReply.etag! });
    expect(unchanged).toMatchObject({ status: 304, etag: scopedReply.etag, data: Buffer.alloc(0) });
    const resolveProject = serverOptions.resolveProject;
    serverOptions.resolveProject = () => undefined;
    const reduced = await exchange("/v1/snapshot", undefined, "application/json", scoped, { "If-None-Match": scopedReply.etag! });
    expect(reduced.status).toBe(200);
    expect(JSON.parse(reduced.data.toString()).workspace.sessions).toMatchObject([{ id: "allowed" }]);
    serverOptions.resolveProject = resolveProject;
    expect(await call("/v1/events", undefined, scoped)).toMatchObject({ status: 403, body: { code: "project_forbidden" } });
    expect(await call("/v1/terminal/stream?connectionID=terminal&cursor=0", undefined, scoped))
      .toMatchObject({ status: 403, body: { code: "project_forbidden" } });
    expect(workspace.sessions.map((session: { id: string }) => session.id)).toEqual(["allowed", "remote-allowed"]);
    expect(workspace).toMatchObject({ tasks: [{ id: "in" }], stages: [{ id: "in-stage" }], bots: [], messages: [] });
    expect((await command("mobile:session-chat", { hostId: "h", sessionId: "allowed" })).body).toMatchObject({ workspace, result: "session log" });
    for (const input of [{ hostId: "h", sessionId: "neighbor", projectId: "prod-workspace" }, { hostId: "other", sessionId: "allowed" }, { hostId: "other", sessionId: "wrong-host" }]) {
      expect((await command("mobile:session-chat", input)).status).toBe(403);
    }
    expect(log).toHaveBeenCalledOnce();
    expect((await command("mobile:task-edit", { taskId: "out", task: { sessionId: "allowed" } })).status).toBe(403);
    expect((await command("mobile:task-edit", { taskId: "in", task: { sessionId: "neighbor" } })).status).toBe(403);
    expect((await command("mobile:task-edit", { taskId: "in", task: { sessionId: "allowed" } })).status).toBe(200);
    expect(edit).toHaveBeenCalledOnce();
    expect((await command("mobile:bot-snapshot", {})).status).toBe(403);
    expect(bot).not.toHaveBeenCalled();
    for (const name of unscoped) {
      expect(capabilities).not.toContain(name);
      expect(await command(name, { hostId: "other", sessionId: "neighbor", path: "/work/project-other" }))
        .toMatchObject({ status: 403, body: { code: "project_forbidden" } });
      expect(commands.get(name)).not.toHaveBeenCalled();
    }
    expect((await call("/v1/terminal/open", { hostID: "h", sessionID: "allowed" }, scoped)).status).toBe(403);
    expect((await call("/v1/notifications/register", { kind: "bot_needs_you" }, scoped)).status).toBe(403);
    expect(server.pairedDevices).toContainEqual(expect.objectContaining({ allowedProjectIds }));
  });
  it("reserves transfer slots before scoped path lookup and releases failed reservations", async () => {
    const root = join(directory, "project");
    await mkdir(root);
    const file = join(root, "file.bin");
    await writeFile(file, "bytes");
    const snapshot = serverOptions.snapshot;
    serverOptions.snapshot = () => ({ ...snapshot() as object, hosts: [{ id: "h", isLocal: true }] });
    token = await pair({ allowedProjectIds: [root] });
    const scoped = server as unknown as { scopedFilePath(scope: unknown, host: string, path: string): Promise<string> };
    const original = scoped.scopedFilePath.bind(server);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const lookup = vi.spyOn(scoped, "scopedFilePath").mockImplementation(async (...args) => { await gate; return original(...args); });
    const download = (path: string) => binary(`/v1/files/download?${new URLSearchParams({ hostId: "h", path })}`);
    const pending = [download(file), download(join(root, "missing"))];
    try {
      await vi.waitFor(() => expect(lookup).toHaveBeenCalledTimes(2));
      let thirdStatus: number | undefined;
      const third = download(file).then(({ status }) => { thirdStatus = status; });
      await vi.waitFor(() => expect(thirdStatus).toBe(429));
      await third;
      expect(lookup).toHaveBeenCalledTimes(2);
      expect(files.download).not.toHaveBeenCalled();
    } finally { release(); }
    expect((await Promise.all(pending)).map(({ status }) => status)).toEqual([200, 403]);
    await vi.waitFor(async () => expect(await readdir(join(directory, "transfers"))).toEqual([]));
    expect((await Promise.all([download(file), download(file)])).map(({ status }) => status)).toEqual([200, 200]);
  });
  it("uses canonical local paths for scoped files and rejects unrelated hosts and filesystem paths", async () => {
    const root = join(directory, "project");
    const neighbor = join(directory, "project-other");
    await mkdir(root); await mkdir(neighbor);
    const allowed = join(root, "readme.txt");
    const denied = join(neighbor, "readme.txt");
    await writeFile(allowed, "within scope"); await writeFile(denied, "different project");
    await symlink(neighbor, join(root, "linked"));
    const snapshot = serverOptions.snapshot;
    serverOptions.snapshot = () => ({ ...snapshot() as object, hosts: [{ id: "h", isLocal: true }, { id: "remote" }] });
    const read = vi.fn(() => ({ text: "within scope" }));
    commands.set("remote-file:read", read);
    token = await pair({ allowedProjectIds: [root] });
    const fileRead = (hostId: string, path: string) => call("/v1/command", { command: "remote-file:read", input: { hostId, path } });
    const download = (path: string, hostId = "h") => binary(`/v1/files/download?${new URLSearchParams({ hostId, path })}`);
    const upload = (path: string) => binary(`/v1/files/upload?${new URLSearchParams({ hostId: "h", directory: path, name: "test.bin" })}`, Buffer.from("test"));
    for (const path of [denied, `${root}/../project-other/readme.txt`, join(root, "linked", "readme.txt")]) {
      expect((await fileRead("h", path)).status).toBe(403);
      expect((await download(path)).status).toBe(403);
    }
    expect((await fileRead("remote", allowed)).status).toBe(403);
    expect((await download(allowed, "remote")).status).toBe(403);
    expect((await upload(join(root, "linked"))).status).toBe(403);
    expect(read).not.toHaveBeenCalled();
    expect(files.upload).not.toHaveBeenCalled();
    expect(files.download).not.toHaveBeenCalled();
    expect((await fileRead("h", allowed)).status).toBe(200);
    expect(read).toHaveBeenCalledExactlyOnceWith({ hostId: "h", path: await realpath(allowed) });
    expect((await download(allowed)).status).toBe(200);
    expect((await upload(root)).status).toBe(200);
    expect(files.upload).toHaveBeenCalledExactlyOnceWith("h", await realpath(root), expect.any(String), expect.any(AbortSignal));
    token = await pair({ accessMode: "read-only", allowedProjectIds: [root] });
    expect((await download(allowed)).status).toBe(200);
    expect((await upload(root)).status).toBe(403);
  });
  it.each([
    { accessMode: "unknown" }, { restrictProjects: "false" }, { allowedProjectIds: null }, { allowedProjectIds: [""] },
    { allowedProjectIds: ["::/srv/app"] }, { allowedProjectIds: ["ssh-host::/srv/../app"] },
    { allowedProjectIds: ["ssh-host::relative"] }, { allowedProjectIds: ["ssh-host::/srv/a\u0000pp"] },
  ])("fails closed on malformed persisted permissions %j", async (permissions) => {
    const path = join(directory, "relay-devices.json");
    const devices = JSON.parse(await readFile(path, "utf8"));
    await server.stop();
    await writeFile(path, JSON.stringify([{ ...devices[0], ...permissions }]));
    server = new MobileServer(serverOptions);
    await server.start();
    expect(server.authorizationBlocked).toBe(true);
    expect(server.relayAllowlist()).toEqual({ devices: [] });
  });
});
