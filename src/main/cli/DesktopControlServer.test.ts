import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DesktopControlHttpError,
  DesktopControlServer,
  ensureLocalCliLaunchers,
  type DesktopControlHandlers,
} from "./DesktopControlServer";

function createMockHandlers(): DesktopControlHandlers {
  return {
    worktree: {
      list: vi.fn(async (input) => ({ worktrees: [{ path: "/repo-wt", branch: "feat/x" }], filter: input })),
      create: vi.fn(async (input) => ({ ok: true, path: "/repo-new", branch: input.branchName })),
      remove: vi.fn(async (input) => ({ ok: true, removedPath: input.worktreePath })),
    },
    session: {
      list: vi.fn(async (input) => ({ sessions: [{ id: "sess-1", name: "dev", state: "idle" }], filter: input })),
      start: vi.fn(async (input) => ({ sessionId: "sess-2", cwd: input.cwd, launch: "sent" })),
      stop: vi.fn(async (input) => ({ sessionId: input.sessionId, stopped: true })),
      delete: vi.fn(async (input) => ({ sessionId: input.sessionId, deleted: true })),
    },
    terminal: {
      list: vi.fn(async () => ({ terminals: [{ sessionId: "sess-1", name: "dev", state: "working" }] })),
      read: vi.fn(async (input) => ({ sessionId: input.sessionId, lines: input.lines ?? 80, output: "$ ls\nok\n" })),
      send: vi.fn(async (input) => ({ sessionId: input.sessionId, status: "sent", submitted: input.submit !== false })),
    },
    browser: {
      list: vi.fn(async () => ({ available: true, tabs: [{ id: "tab-1", url: "http://127.0.0.1:5173" }] })),
      open: vi.fn(async (input) => ({ available: true, id: input.id ?? "tab-1", url: input.url })),
      inspect: vi.fn(async (input) => ({ available: true, id: input.id ?? "tab-1", title: "Demo" })),
      screenshot: vi.fn(async (input) => ({ available: true, id: input.id ?? "tab-1", mimeType: "image/png" })),
      diagnostics: vi.fn(async (input) => ({
        available: true,
        id: input.id ?? "tab-1",
        consoleMessages: [],
        failedLoads: [],
      })),
    },
    inbox: {
      list: vi.fn(async (input) => ({
        items: [{ threadKey: "s:1", bucket: "inbox", title: "Ready", unread: true }],
        filter: input,
      })),
      action: vi.fn(async (input) => ({ ok: true, applied: input })),
    },
    chat: {
      list: vi.fn(async (input) => ({ daily: Boolean(input.daily), chats: [{ id: "chat-1", title: "Main" }] })),
      read: vi.fn(async (input) => ({ chatId: input.chatId, daily: Boolean(input.daily), messages: [] })),
      send: vi.fn(async (input) => ({ chatId: input.chatId ?? "daily-new", sent: true, daily: Boolean(input.daily) })),
      stop: vi.fn(async (input) => ({ chatId: input.chatId, stopped: true, daily: Boolean(input.daily) })),
    },
  };
}

function sendUnixRequest(
  socketPath: string,
  method: string,
  path: string,
  options: { token?: string; headers?: Record<string, string>; body?: string } = {},
): Promise<{ status: number; body: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const payload = options.body;
    const req = httpRequest(
      {
        socketPath,
        method,
        path,
        headers: {
          ...(options.token ? { authorization: `Bearer ${options.token}` } : {}),
          ...(payload !== undefined
            ? {
                "content-type": "application/json",
                "content-length": String(Buffer.byteLength(payload, "utf8")),
              }
            : {}),
          ...options.headers,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          resolve({ status: res.statusCode ?? 0, body: JSON.parse(text) as Record<string, unknown> });
        });
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

describe("DesktopControlServer", () => {
  const dirs: string[] = [];
  const servers: DesktopControlServer[] = [];

  function makeDir(): string {
    const dir = mkdtempSync(join(tmpdir(), "elo-ctrl-"));
    dirs.push(dir);
    return dir;
  }

  afterEach(async () => {
    for (const srv of servers.splice(0)) {
      await srv.stop();
    }
    for (const dir of dirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("starts over a 0600 Unix socket, writes 0600 cli-control.json, enforces auth & Origin, and cleans up on stop", async () => {
    const dataDirectory = makeDir();
    const handlers = createMockHandlers();
    const server = new DesktopControlServer({
      dataDirectory,
      profile: "moshi-hub-dev",
      version: "0.20.0",
      handlers,
    });
    servers.push(server);

    const record = await server.start();
    expect(record.socketPath).toBeTruthy();
    expect(record.token).toHaveLength(43);
    expect(record.profile).toBe("moshi-hub-dev");
    expect(record.version).toBe("0.20.0");

    // Verify 0600 discovery file & socket mode on POSIX
    expect(existsSync(server.discoveryPath)).toBe(true);
    const discoveryJson = JSON.parse(readFileSync(server.discoveryPath, "utf8")) as Record<string, unknown>;
    expect(discoveryJson).toMatchObject({
      pid: process.pid,
      version: "0.20.0",
      profile: "moshi-hub-dev",
      socketPath: record.socketPath,
      token: record.token,
    });
    expect(statSync(server.discoveryPath).mode & 0o777).toBe(0o600);
    expect(statSync(record.socketPath!).mode & 0o777).toBe(0o600);

    // Rejects missing / wrong token
    const unauth = await sendUnixRequest(record.socketPath!, "GET", "/v1/desktop/ping");
    expect(unauth.status).toBe(401);
    expect(unauth.body.ok).toBe(false);

    const wrongToken = await sendUnixRequest(record.socketPath!, "GET", "/v1/desktop/ping", {
      token: "wrong-token",
    });
    expect(wrongToken.status).toBe(401);

    // Rejects browser Origin header
    const withOrigin = await sendUnixRequest(record.socketPath!, "GET", "/v1/desktop/ping", {
      token: record.token,
      headers: { origin: "https://evil.example" },
    });
    expect(withOrigin.status).toBe(403);

    // Ping succeeds with valid token
    const ping = await sendUnixRequest(record.socketPath!, "GET", "/v1/desktop/ping", { token: record.token });
    expect(ping.status).toBe(200);
    expect(ping.body).toEqual({
      ok: true,
      result: {
        status: "ok",
        pid: process.pid,
        version: "0.20.0",
        profile: "moshi-hub-dev",
        transport: "unix",
      },
    });

    // Stop removes socket & discovery file cleanly
    await server.stop();
    expect(server.isRunning).toBe(false);
    expect(existsSync(server.discoveryPath)).toBe(false);
    expect(existsSync(record.socketPath!)).toBe(false);
  });

  it("dispatches all /v1/desktop/* routes and validates inputs", async () => {
    const dataDirectory = makeDir();
    const handlers = createMockHandlers();
    const server = new DesktopControlServer({
      dataDirectory,
      profile: "moshi-hub",
      version: "0.20.0",
      handlers,
    });
    servers.push(server);
    const { socketPath, token } = await server.start();
    const req = (method: string, path: string, body?: unknown) =>
      sendUnixRequest(socketPath!, method, path, {
        token,
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });

    // Worktrees
    expect((await req("GET", "/v1/desktop/worktree/list?hostId=h1&repoPath=/repo")).status).toBe(200);
    expect(handlers.worktree.list).toHaveBeenCalledWith({ hostId: "h1", repoPath: "/repo" });
    expect((await req("POST", "/v1/desktop/worktree/create", { repoPath: "/repo", branchName: "feat/a" })).status).toBe(
      200,
    );
    expect(
      (await req("POST", "/v1/desktop/worktree/remove", { repoPath: "/repo", worktreePath: "/repo-a", force: true }))
        .status,
    ).toBe(200);

    // Sessions
    expect((await req("GET", "/v1/desktop/session/list?hostId=h1")).status).toBe(200);
    expect(
      (await req("POST", "/v1/desktop/session/start", { cwd: "/repo", agent: "codex", checkout: "worktree" })).status,
    ).toBe(200);
    expect((await req("POST", "/v1/desktop/session/stop", { sessionId: "sess-1" })).status).toBe(200);
    expect((await req("POST", "/v1/desktop/session/delete", { sessionId: "sess-1" })).status).toBe(200);

    // Terminals
    expect((await req("GET", "/v1/desktop/terminal/list")).status).toBe(200);
    expect((await req("POST", "/v1/desktop/terminal/read", { sessionId: "sess-1", lines: 120 })).status).toBe(200);
    expect(
      (await req("POST", "/v1/desktop/terminal/send", { sessionId: "sess-1", text: "echo hi", submit: true })).status,
    ).toBe(200);

    // Browser
    expect((await req("GET", "/v1/desktop/browser/list")).status).toBe(200);
    expect((await req("POST", "/v1/desktop/browser/open", { url: "http://127.0.0.1:3000" })).status).toBe(200);
    expect((await req("POST", "/v1/desktop/browser/inspect", {})).status).toBe(200);
    expect((await req("POST", "/v1/desktop/browser/screenshot", {})).status).toBe(200);
    expect((await req("POST", "/v1/desktop/browser/diagnostics", {})).status).toBe(200);

    // Inbox
    expect((await req("GET", "/v1/desktop/inbox/list?bucket=inbox&unreadOnly=true")).status).toBe(200);
    expect((await req("POST", "/v1/desktop/inbox/action", { action: "read", threadKey: "s:1" })).status).toBe(200);
    expect((await req("POST", "/v1/desktop/inbox/action", { action: "settle", all: true })).status).toBe(200);
    expect((await req("POST", "/v1/desktop/inbox/action", { action: "invalid", threadKey: "s:1" })).status).toBe(400);

    // Chat (workspace + daily)
    expect((await req("GET", "/v1/desktop/chat/list?daily=true")).status).toBe(200);
    expect((await req("POST", "/v1/desktop/chat/read", { chatId: "c1", daily: true, limit: 20 })).status).toBe(200);
    expect((await req("POST", "/v1/desktop/chat/send", { message: "hello", daily: true })).status).toBe(200);
    expect((await req("POST", "/v1/desktop/chat/send", { message: "hello" })).status).toBe(400);
    expect((await req("POST", "/v1/desktop/chat/stop", { chatId: "c1" })).status).toBe(200);

    // Errors: 405, 404, custom DesktopControlHttpError
    expect((await req("POST", "/v1/desktop/ping", {})).status).toBe(405);
    expect((await req("GET", "/v1/desktop/nonexistent")).status).toBe(404);
    vi.mocked(handlers.session.stop).mockRejectedValueOnce(new DesktopControlHttpError(404, "Session not found"));
    const notFound = await req("POST", "/v1/desktop/session/stop", { sessionId: "missing" });
    expect(notFound.status).toBe(404);
    expect(notFound.body).toEqual({ ok: false, error: "Session not found" });
  });

  it("does not delete cli-control.json if another instance replaced it", async () => {
    const dataDirectory = makeDir();
    const server = new DesktopControlServer({
      dataDirectory,
      profile: "moshi-hub",
      version: "0.20.0",
      handlers: createMockHandlers(),
    });
    servers.push(server);
    await server.start();

    writeFileSync(
      server.discoveryPath,
      JSON.stringify({ pid: 999999, version: "0.21.0", profile: "moshi-hub", token: "newer-token" }),
      { mode: 0o600 },
    );

    await server.stop();
    expect(existsSync(server.discoveryPath)).toBe(true);
  });

  it("falls back to loopback 127.0.0.1:0 with Bearer auth and Host validation on win32", async () => {
    const dataDirectory = makeDir();
    const server = new DesktopControlServer({
      dataDirectory,
      profile: "moshi-hub",
      version: "0.20.0",
      handlers: createMockHandlers(),
      platform: "win32",
    });
    servers.push(server);

    const record = await server.start();
    expect(record.socketPath).toBeUndefined();
    expect(record.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/u);

    const unauth = await fetch(`${record.url}/v1/desktop/ping`);
    expect(unauth.status).toBe(401);

    const ping = await fetch(`${record.url}/v1/desktop/ping`, {
      headers: { authorization: `Bearer ${record.token}` },
    });
    expect(ping.status).toBe(200);
    expect(await ping.json()).toEqual({
      ok: true,
      result: {
        status: "ok",
        pid: process.pid,
        version: "0.20.0",
        profile: "moshi-hub",
        transport: "http",
      },
    });
  });

  it("writes 0755 elo and moshi launchers via ensureLocalCliLaunchers", () => {
    const dataDirectory = makeDir();
    const { eloPath, moshiPath } = ensureLocalCliLaunchers(
      dataDirectory,
      "/opt/elo/out/main/moshi-cli.js",
      "/usr/bin/node",
    );
    expect(existsSync(eloPath)).toBe(true);
    expect(existsSync(moshiPath)).toBe(true);
    expect(statSync(eloPath).mode & 0o777).toBe(0o755);
    expect(statSync(moshiPath).mode & 0o777).toBe(0o755);
    expect(readFileSync(eloPath, "utf8")).toContain("/opt/elo/out/main/moshi-cli.js");
  });
});
