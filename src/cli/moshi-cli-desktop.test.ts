import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DesktopControlServer, type DesktopControlHandlers } from "../main/cli/DesktopControlServer";
import { formatHelp, resolveDesktopControlEndpoint, runMoshiCli, type MoshiCliIo } from "./moshi-cli";

function createIo(overrides: Partial<MoshiCliIo> = {}) {
  let stdout = "";
  let stderr = "";
  const io: MoshiCliIo = {
    stdout: (chunk) => {
      stdout += chunk;
    },
    stderr: (chunk) => {
      stderr += chunk;
    },
    ...overrides,
  };
  return { io, getStdout: () => stdout, getStderr: () => stderr };
}

function createMockHandlers(): DesktopControlHandlers {
  return {
    worktree: {
      list: vi.fn(async () => ({ worktrees: [{ path: "/repo-feat", branch: "feat/cli", isMain: false }] })),
      create: vi.fn(async (input) => ({ ok: true, path: "/repo-new", branch: input.branchName })),
      remove: vi.fn(async (input) => ({ ok: true, removedPath: input.worktreePath })),
    },
    session: {
      list: vi.fn(async () => ({ sessions: [{ id: "s-1", name: "main", state: "idle", cwd: "/repo" }] })),
      start: vi.fn(async (input) => ({ sessionId: "s-2", cwd: input.cwd, launch: "sent" })),
      stop: vi.fn(async (input) => ({ sessionId: input.sessionId, stopped: true })),
      delete: vi.fn(async (input) => ({ sessionId: input.sessionId, deleted: true })),
    },
    terminal: {
      list: vi.fn(async () => ({ terminals: [{ sessionId: "s-1", name: "main", state: "working", cwd: "/repo" }] })),
      read: vi.fn(async (input) => ({
        sessionId: input.sessionId,
        lines: input.lines ?? 80,
        output: "hello terminal\n",
      })),
      send: vi.fn(async (input) => ({ sessionId: input.sessionId, status: "sent", submitted: input.submit })),
    },
    browser: {
      list: vi.fn(async () => ({
        available: true,
        tabs: [{ id: "tab-1", url: "http://127.0.0.1:5173", title: "App" }],
      })),
      open: vi.fn(async (input) => ({ available: true, id: "tab-1", url: input.url })),
      inspect: vi.fn(async () => ({ available: true, id: "tab-1", title: "App" })),
      screenshot: vi.fn(async () => ({ available: true, id: "tab-1", mimeType: "image/png" })),
      diagnostics: vi.fn(async () => ({ available: true, id: "tab-1", consoleMessages: [], failedLoads: [] })),
    },
    inbox: {
      list: vi.fn(async () => ({
        items: [{ threadKey: "session:s-1", bucket: "inbox", title: "Waiting", unread: true }],
      })),
      action: vi.fn(async (input) => ({ applied: input.action, threadKey: input.threadKey, all: input.all })),
    },
    chat: {
      list: vi.fn(async (input) => ({ daily: Boolean(input.daily), chats: [{ id: "chat-1", title: "Dev chat" }] })),
      read: vi.fn(async (input) => ({ chatId: input.chatId, daily: Boolean(input.daily), entries: [] })),
      send: vi.fn(async (input) => ({ chatId: input.chatId ?? "daily-1", sent: true, daily: Boolean(input.daily) })),
      stop: vi.fn(async (input) => ({ chatId: input.chatId, stopped: true, daily: Boolean(input.daily) })),
    },
  };
}

describe("elo desktop CLI discovery and subcommands", () => {
  const dirs: string[] = [];
  const servers: DesktopControlServer[] = [];

  function makeDir(): string {
    const dir = mkdtempSync(join(tmpdir(), "elo-cli-test-"));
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

  it("resolves control endpoints in priority order and respects ELO_PROFILE / MOSHI_HUB_DEV_SLOT", () => {
    const home = makeDir();
    const dev2Dir = join(home, "Library", "Application Support", "moshi-hub-dev2");
    mkdirSync(dev2Dir, { recursive: true });
    writeFileSync(
      join(dev2Dir, "cli-control.json"),
      JSON.stringify({
        pid: 100,
        version: "0.20.0",
        profile: "moshi-hub-dev2",
        socketPath: "/tmp/dev2.sock",
        token: "tok-dev2",
      }),
    );

    // Explicit ELO_CONTROL_SOCKET wins over discovery file
    const bySocket = resolveDesktopControlEndpoint(
      { ELO_CONTROL_SOCKET: "/tmp/explicit.sock", ELO_CONTROL_TOKEN: "tok-explicit", MOSHI_HUB_DEV_SLOT: "2" },
      { platform: "darwin", homeDir: home },
    );
    expect(bySocket).toEqual({ socketPath: "/tmp/explicit.sock", token: "tok-explicit" });

    // Explicit ELO_CONTROL_URL wins over discovery file
    const byUrl = resolveDesktopControlEndpoint(
      { ELO_CONTROL_URL: "http://127.0.0.1:45555/", ELO_CONTROL_TOKEN: "tok-url" },
      { platform: "win32", homeDir: home },
    );
    expect(byUrl).toEqual({ url: "http://127.0.0.1:45555", token: "tok-url" });

    // MOSHI_HUB_DEV_SLOT=2 discovers moshi-hub-dev2
    const bySlot = resolveDesktopControlEndpoint({ MOSHI_HUB_DEV_SLOT: "2" }, { platform: "darwin", homeDir: home });
    expect(bySlot.socketPath).toBe("/tmp/dev2.sock");
    expect(bySlot.token).toBe("tok-dev2");

    // ELO_PROFILE=dev2 alias discovers moshi-hub-dev2
    const byProfile = resolveDesktopControlEndpoint({ ELO_PROFILE: "dev2" }, { platform: "darwin", homeDir: home });
    expect(byProfile.socketPath).toBe("/tmp/dev2.sock");
  });

  it("executes worktree, session, terminal, browser, inbox, and chat commands against DesktopControlServer", async () => {
    const dataDirectory = makeDir();
    const handlers = createMockHandlers();
    const server = new DesktopControlServer({
      dataDirectory,
      profile: "moshi-hub",
      version: "0.20.0",
      handlers,
    });
    servers.push(server);
    await server.start();

    const env = { ELO_DATA_DIR: dataDirectory };

    // Worktree
    const wtList = createIo();
    expect(await runMoshiCli(["worktree", "list", "--repo", "/repo", "--json"], env, wtList.io)).toBe(0);
    expect(JSON.parse(wtList.getStdout())).toMatchObject({ ok: true, result: { worktrees: [{ branch: "feat/cli" }] } });

    const wtCreate = createIo();
    expect(
      await runMoshiCli(["worktree", "create", "--repo", "/repo", "--branch", "feat/new", "--json"], env, wtCreate.io),
    ).toBe(0);
    expect(handlers.worktree.create).toHaveBeenCalledWith({ repoPath: "/repo", branchName: "feat/new" });

    const wtRemove = createIo();
    expect(
      await runMoshiCli(["worktree", "remove", "--repo", "/repo", "/repo-new", "--force", "--json"], env, wtRemove.io),
    ).toBe(0);
    expect(handlers.worktree.remove).toHaveBeenCalledWith({
      repoPath: "/repo",
      worktreePath: "/repo-new",
      force: true,
    });

    // Session
    const sessList = createIo();
    expect(await runMoshiCli(["session", "list", "--json"], env, sessList.io)).toBe(0);
    expect(JSON.parse(sessList.getStdout())).toMatchObject({ ok: true, result: { sessions: [{ id: "s-1" }] } });

    const sessStart = createIo();
    expect(
      await runMoshiCli(
        ["session", "start", "--cwd", "/repo", "--agent", "claude", "--worktree", "--json"],
        env,
        sessStart.io,
      ),
    ).toBe(0);
    expect(handlers.session.start).toHaveBeenCalledWith({ cwd: "/repo", agent: "claude", checkout: "worktree" });

    const sessStop = createIo();
    expect(await runMoshiCli(["session", "stop", "s-1", "--json"], env, sessStop.io)).toBe(0);
    expect(handlers.session.stop).toHaveBeenCalledWith({ sessionId: "s-1" });

    const sessDel = createIo();
    expect(await runMoshiCli(["session", "delete", "s-1", "--json"], env, sessDel.io)).toBe(0);
    expect(handlers.session.delete).toHaveBeenCalledWith({ sessionId: "s-1" });

    // Terminal
    const termList = createIo();
    expect(await runMoshiCli(["terminal", "list", "--json"], env, termList.io)).toBe(0);

    const termRead = createIo();
    expect(await runMoshiCli(["terminal", "read", "s-1", "--lines", "40"], env, termRead.io)).toBe(0);
    expect(termRead.getStdout()).toBe("hello terminal\n");
    expect(handlers.terminal.read).toHaveBeenCalledWith({ sessionId: "s-1", lines: 40 });

    const termSend = createIo();
    expect(
      await runMoshiCli(["terminal", "send", "s-1", "--text", "npm test", "--no-submit", "--json"], env, termSend.io),
    ).toBe(0);
    expect(handlers.terminal.send).toHaveBeenCalledWith({ sessionId: "s-1", text: "npm test", submit: false });

    // Browser via DesktopControlServer fallback (no MOSHI_API_URL / MOSHI_RUN_TOKEN)
    const brList = createIo();
    expect(await runMoshiCli(["browser", "list", "--json"], env, brList.io)).toBe(0);
    expect(JSON.parse(brList.getStdout())).toMatchObject({ ok: true, result: { available: true } });

    const brOpen = createIo();
    expect(await runMoshiCli(["browser", "open", "http://127.0.0.1:5173", "--json"], env, brOpen.io)).toBe(0);
    expect(handlers.browser.open).toHaveBeenCalledWith({ url: "http://127.0.0.1:5173" });

    const brDiag = createIo();
    expect(await runMoshiCli(["browser", "diagnostics", "--id", "tab-1", "--json"], env, brDiag.io)).toBe(0);
    expect(handlers.browser.diagnostics).toHaveBeenCalledWith({ id: "tab-1" });

    // Inbox
    const inboxList = createIo();
    expect(await runMoshiCli(["inbox", "list", "--bucket", "inbox", "--unread", "--json"], env, inboxList.io)).toBe(0);
    expect(handlers.inbox.list).toHaveBeenCalledWith({ bucket: "inbox", unreadOnly: true });

    const inboxRead = createIo();
    expect(await runMoshiCli(["inbox", "read", "session:s-1", "--json"], env, inboxRead.io)).toBe(0);
    expect(handlers.inbox.action).toHaveBeenCalledWith({ action: "read", threadKey: "session:s-1" });

    const inboxArchive = createIo();
    expect(await runMoshiCli(["inbox", "archive", "--all", "--json"], env, inboxArchive.io)).toBe(0);
    expect(handlers.inbox.action).toHaveBeenCalledWith({ action: "archive", all: true });

    // Chat (workspace + daily)
    const chatList = createIo();
    expect(await runMoshiCli(["chat", "list", "--daily", "--json"], env, chatList.io)).toBe(0);
    expect(handlers.chat.list).toHaveBeenCalledWith({ daily: true });

    const chatRead = createIo();
    expect(await runMoshiCli(["chat", "read", "chat-1", "--limit", "15", "--json"], env, chatRead.io)).toBe(0);
    expect(handlers.chat.read).toHaveBeenCalledWith({ chatId: "chat-1", limit: 15 });

    const chatSend = createIo();
    expect(await runMoshiCli(["chat", "send", "--daily", "--message", "hi daily", "--json"], env, chatSend.io)).toBe(0);
    expect(handlers.chat.send).toHaveBeenCalledWith({ daily: true, message: "hi daily" });

    const chatStop = createIo();
    expect(await runMoshiCli(["chat", "stop", "chat-1", "--daily", "--json"], env, chatStop.io)).toBe(0);
    expect(handlers.chat.stop).toHaveBeenCalledWith({ chatId: "chat-1", daily: true });
  });

  it("preserves Autopilot MOSHI_API_URL + MOSHI_RUN_TOKEN precedence for browser open/inspect/screenshot", async () => {
    const autopilotFetch = vi.fn(
      async () => new Response(JSON.stringify({ ok: true, result: { source: "autopilot" } }), { status: 200 }),
    );
    const out = createIo({ fetch: autopilotFetch as unknown as typeof fetch });
    const code = await runMoshiCli(
      ["browser", "open", "http://127.0.0.1:4000", "--json"],
      {
        MOSHI_API_URL: "http://127.0.0.1:49999",
        MOSHI_RUN_TOKEN: "run-token-xyz",
        ELO_CONTROL_SOCKET: "/nonexistent/should-not-be-used.sock",
      },
      out.io,
    );
    expect(code).toBe(0);
    expect(autopilotFetch).toHaveBeenCalledWith(
      "http://127.0.0.1:49999/v1/browser",
      expect.objectContaining({ method: "POST" }),
    );
    expect(JSON.parse(out.getStdout())).toEqual({ ok: true, result: { source: "autopilot" } });
  });

  it("documents all desktop control commands in formatHelp()", () => {
    const help = formatHelp();
    for (const phrase of [
      "worktree list",
      "session start",
      "terminal read",
      "browser diagnostics",
      "inbox settle",
      "chat send",
      "ELO_CONTROL_SOCKET",
      "ELO_PROFILE",
    ]) {
      expect(help).toContain(phrase);
    }
  });
});
