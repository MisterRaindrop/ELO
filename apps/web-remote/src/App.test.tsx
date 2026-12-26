// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "./App";
import {
  EloRemoteClient,
  SESSION_STORAGE_KEY,
  clearSavedSession,
  loadSavedSession,
  normalizeServerUrl,
  saveSession,
} from "./api";
import { SecretRequestModal } from "./components/SecretRequestModal";
import type {
  ApprovalRequest,
  HostRecord,
  InboxResponse,
  RepositoryOverview,
  SecretRequestItem,
  ServerInfo,
  SessionRecord,
  UsageResponse,
} from "./types";

interface MockGatewayState {
  pairedToken: string;
  serverInfo: ServerInfo;
  hosts: HostRecord[];
  sessions: SessionRecord[];
  worktrees: RepositoryOverview[];
  inbox: InboxResponse;
  approvals: ApprovalRequest[];
  secretRequests: SecretRequestItem[];
  usage: UsageResponse;
  tmuxHistory: string;
  commands: Array<{ command: string; input: Record<string, unknown>; requestId?: string }>;
  pairCalls: Array<{ code: string; name: string }>;
}

function createMockGatewayState(overrides: Partial<MockGatewayState> = {}): MockGatewayState {
  const now = Date.now();
  return {
    pairedToken: "tok-test-device-secret",
    serverInfo: {
      mode: "elo-core-serve",
      version: "0.20.0",
      domains: ["workspace", "agents", "bots", "mobile", "autopilot"],
      uptimeMs: 95_000,
    },
    hosts: [
      {
        id: "local",
        name: "Mac Studio",
        kind: "local",
        address: "127.0.0.1",
        username: "dev",
        port: 22,
        isLocal: true,
        online: true,
      },
    ],
    sessions: [
      {
        id: "sess-1",
        name: "elo-core-refactor",
        kind: "tmux",
        agentType: "claude",
        state: "working",
        hostID: "local",
        directory: "/workspace/elo-wt",
        remoteSessionID: "sess-1",
        updatedAt: now - 30_000,
      },
    ],
    worktrees: [
      {
        commonDir: "/workspace/elo/.git",
        directories: { "/workspace/elo-wt": "/workspace/elo-wt" },
        worktrees: [
          {
            path: "/workspace/elo-wt",
            head: "a".repeat(40),
            branch: "refs/heads/feat/web-remote",
            main: false,
            bare: false,
            detached: false,
            locked: false,
            prunable: false,
          },
        ],
        status: {
          "/workspace/elo-wt": {
            dirty: true,
            upstream: "origin/feat/web-remote",
            ahead: 2,
            behind: 0,
          },
        },
      },
    ],
    inbox: {
      items: [
        {
          threadKey: "bot:exec-1",
          eventId: "exec-1:1",
          source: "bot",
          state: "waiting",
          timestamp: now - 15_000,
          unread: true,
          bell: false,
          archived: false,
          bucket: "inbox",
          priority: 1,
          actions: ["open", "markRead", "markUnread", "archive", "unarchive"],
          hostId: "local",
          title: "Release Bot",
          detail: "Needs approval to deploy staging build",
          sessionId: "sess-1",
          agentType: "codex",
        },
        {
          threadKey: "session:sess-1",
          eventId: "turn-2:running",
          source: "session",
          state: "running",
          timestamp: now - 60_000,
          unread: false,
          bell: false,
          archived: false,
          bucket: "working",
          priority: 0,
          actions: ["open", "markRead", "markUnread", "archive", "unarchive"],
          hostId: "local",
          title: "elo-core-refactor",
          sessionId: "sess-1",
          directory: "/workspace/elo-wt",
          agentType: "claude",
        },
        {
          threadKey: "session:sess-old",
          eventId: "turn-0:idle",
          source: "session",
          state: "completed",
          timestamp: now - 120_000,
          unread: false,
          bell: false,
          archived: true,
          bucket: "settled",
          priority: 0,
          actions: ["open", "markRead", "markUnread", "archive", "unarchive"],
          hostId: "local",
          title: "Old Build Thread",
        },
      ],
      badgeCount: 1,
      updatedAt: new Date(now).toISOString(),
      aiSummaryEnabled: false,
    },
    approvals: [
      {
        id: "appr-1",
        threadId: "sess-1",
        turnId: "turn-9",
        method: "shell.exec",
        details: { command: "cargo test -p elo-core" },
        decisions: ["approve", "deny"],
        expiresAtMs: now + 180_000,
        state: "pending",
      },
    ],
    secretRequests: [],
    usage: {
      providers: [
        {
          provider: "claude",
          status: "unavailable",
          windows: [],
          accounts: [],
          usage: {
            tokens: {
              input: 120_000,
              output: 30_000,
              cacheRead: 80_000,
              cacheWrite: 0,
              cacheWrite1h: 0,
              reasoning: 0,
              total: 150_000,
            },
            requests: 12,
            pricedRequests: 12,
            costUsd: 1.45,
          },
        },
      ],
      report: {
        daily: [],
        byModel: [],
        byProvider: {},
        totals: {
          tokens: {
            input: 120_000,
            output: 30_000,
            cacheRead: 80_000,
            cacheWrite: 0,
            cacheWrite1h: 0,
            reasoning: 0,
            total: 150_000,
          },
          requests: 12,
          pricedRequests: 12,
          costUsd: 1.45,
        },
        skippedLines: 0,
        unreadableFiles: 0,
      },
    },
    tmuxHistory: "$ cargo check\nFinished dev profile in 1.2s",
    commands: [],
    pairCalls: [],
    ...overrides,
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function installFetchMock(state: MockGatewayState) {
  const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const parsed = new URL(url);

    if (parsed.pathname === "/v1/health") {
      return jsonResponse({ protocol: 1 });
    }

    if (parsed.pathname === "/v1/pair") {
      const body = JSON.parse(String(init?.body ?? "{}")) as { code: string; name: string };
      state.pairCalls.push(body);
      return jsonResponse({
        token: state.pairedToken,
        deviceId: "dev-1",
        name: body.name,
        protocol: 1,
        expiresAt: Math.floor(Date.now() / 1000) + 3600,
      });
    }

    if (parsed.pathname === "/v1/events") {
      const encoder = new TextEncoder();
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode(`${JSON.stringify({ type: "hello", ts: Date.now() })}\n`));
          // Keep stream open until aborted so the client stays in "live" state.
          init?.signal?.addEventListener("abort", () => {
            try {
              controller.close();
            } catch {
              // already closed
            }
          });
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { "Content-Type": "application/x-ndjson" },
      });
    }

    if (parsed.pathname === "/v1/command") {
      const payload = JSON.parse(String(init?.body ?? "{}")) as {
        command: string;
        input: Record<string, unknown>;
        requestId?: string;
      };
      state.commands.push(payload);

      const wrap = (result: unknown) =>
        jsonResponse({
          result,
          workspace: { hosts: state.hosts, sessions: state.sessions },
          sync: { instanceID: "inst-1", revision: state.commands.length },
        });

      switch (payload.command) {
        case "mobile:server-info":
          return wrap(state.serverInfo);
        case "mobile:hosts":
          return wrap(state.hosts);
        case "mobile:sessions":
          return wrap(state.sessions);
        case "mobile:worktrees":
          return wrap(state.worktrees);
        case "mobile:usage":
          return wrap(state.usage);
        case "mobile:inbox":
          return wrap(state.inbox);
        case "mobile:inbox-action": {
          const action = String(payload.input.action);
          const key = payload.input.threadKey as string | undefined;
          state.inbox = {
            ...state.inbox,
            items: state.inbox.items.map((item) => {
              if (key && item.threadKey !== key) return item;
              if (action === "markRead" || action === "markAllRead") {
                return { ...item, unread: false };
              }
              if (action === "archive" || action === "archiveAll") {
                return { ...item, unread: false, archived: true, bucket: "settled" };
              }
              if (action === "unarchive") {
                return { ...item, archived: false, bucket: "inbox" };
              }
              return item;
            }),
          };
          state.inbox.badgeCount = state.inbox.items.filter(
            (i) => !i.archived && (i.unread || i.state === "waiting"),
          ).length;
          return wrap(state.inbox);
        }
        case "mobile:approvals":
          return wrap(state.approvals);
        case "mobile:approval-resolve": {
          const id = String(payload.input.id);
          state.approvals = state.approvals.filter((a) => a.id !== id);
          return wrap({ resolved: true });
        }
        case "mobile:secret-requests":
          return wrap(state.secretRequests);
        case "mobile:secret-submit": {
          const id = String(payload.input.id);
          state.secretRequests = state.secretRequests.filter((r) => r.id !== id);
          return wrap({ resolved: true });
        }
        case "mobile:secret-cancel": {
          const id = String(payload.input.id);
          state.secretRequests = state.secretRequests.filter((r) => r.id !== id);
          return wrap({ resolved: true });
        }
        case "tmux:capture-history":
          return wrap({ content: state.tmuxHistory });
        case "mobile:session-chat-send":
          return wrap({ ok: true });
        default:
          return jsonResponse({ error: `Unsupported command ${payload.command}` }, 404);
      }
    }

    return jsonResponse({ error: "not found" }, 404);
  });

  return fetchSpy;
}

function seedPairedSession() {
  window.sessionStorage.setItem(
    SESSION_STORAGE_KEY,
    JSON.stringify({
      serverUrl: "http://127.0.0.1:7420",
      token: "tok-test-device-secret",
      deviceId: "dev-1",
      deviceName: "Test Remote",
      protocol: 1,
      expiresAt: Math.floor(Date.now() / 1000) + 3600,
    }),
  );
}

function createMemoryStorage(): Storage {
  const store = new Map<string, string>();
  return {
    get length() {
      return store.size;
    },
    clear() {
      store.clear();
    },
    getItem(key: string) {
      return store.has(key) ? (store.get(key) ?? null) : null;
    },
    key(index: number) {
      return Array.from(store.keys())[index] ?? null;
    },
    removeItem(key: string) {
      store.delete(key);
    },
    setItem(key: string, value: string) {
      store.set(key, String(value));
    },
  };
}

function serializeStorage(storage: Storage): string {
  const entries: Record<string, string> = {};
  for (let i = 0; i < storage.length; i += 1) {
    const key = storage.key(i);
    if (key !== null) {
      entries[key] = storage.getItem(key) ?? "";
    }
  }
  return JSON.stringify(entries);
}

describe("ELO Web Remote PWA", () => {
  beforeEach(() => {
    Object.defineProperty(window, "localStorage", {
      value: createMemoryStorage(),
      configurable: true,
      writable: true,
    });
    Object.defineProperty(window, "sessionStorage", {
      value: createMemoryStorage(),
      configurable: true,
      writable: true,
    });
    window.history.replaceState(null, "", "/");
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("loads only primary data and coalesces changes during an in-flight read", async () => {
    seedPairedSession();
    const state = createMockGatewayState();
    installFetchMock(state);
    let publish!: (event: { type: string }) => void;
    vi.spyOn(EloRemoteClient.prototype, "subscribeEvents").mockImplementation((options) => {
      publish = options.onEvent;
      return () => {};
    });
    let release!: () => void;
    let pending!: AbortSignal;
    const inbox = vi.spyOn(EloRemoteClient.prototype, "getInbox").mockImplementationOnce((signal) => {
      pending = signal!;
      return new Promise((resolve) => {
        release = () => resolve({ result: state.inbox });
      });
    });
    const view = render(<App />);
    await waitFor(() => expect(state.commands).toHaveLength(3));
    expect(state.commands.map(({ command }) => command).sort()).toEqual([
      "mobile:approvals", "mobile:secret-requests", "mobile:sessions",
    ]);
    for (const command of state.commands) expect(command).toMatchObject({ resultOnly: true });
    await act(async () => {
      for (let i = 0; i < 50; i++) publish({ type: "daily-chat" });
      await new Promise((resolve) => setTimeout(resolve, 250));
    });
    expect(inbox).toHaveBeenCalledTimes(1);
    await act(async () => release());
    await waitFor(() => expect(inbox).toHaveBeenCalledTimes(2));
    expect(state.commands.slice(3).map(({ command }) => command)).toEqual(["mobile:inbox"]);
    view.unmount();
    expect(pending.aborted).toBe(true);
  });

  it("polls both urgent queues during a slow Usage read and coalesces its follow-up", async () => {
    vi.useFakeTimers();
    seedPairedSession();
    const state = createMockGatewayState();
    installFetchMock(state);
    let publish!: (event: { type: string }) => void;
    vi.spyOn(EloRemoteClient.prototype, "subscribeEvents").mockImplementation((options) => {
      publish = options.onEvent;
      return () => {};
    });
    let release!: () => void;
    const usage = vi.spyOn(EloRemoteClient.prototype, "getUsage").mockImplementationOnce(
      () => new Promise((resolve) => {
        release = () => resolve({ result: state.usage });
      }),
    );
    render(<App />);
    fireEvent.click(screen.getAllByRole("button", { name: /Sessions/i })[0]);
    for (let i = 0; i < 3; i++) {
      await act(async () => {
        publish({ type: "usage" });
        await vi.advanceTimersByTimeAsync(4000);
      });
    }
    for (const name of ["mobile:approvals", "mobile:secret-requests"]) {
      expect(state.commands.filter(({ command }) => command === name)).toHaveLength(4);
    }
    expect(usage).toHaveBeenCalledTimes(1);
    await act(async () => release());
    expect(usage).toHaveBeenCalledTimes(2);
  });

  it("refreshes visible details on generic workspace events and reconnects", async () => {
    vi.useFakeTimers();
    seedPairedSession();
    const state = createMockGatewayState();
    installFetchMock(state);
    let events!: Parameters<EloRemoteClient["subscribeEvents"]>[0];
    vi.spyOn(EloRemoteClient.prototype, "subscribeEvents").mockImplementation((options) => {
      events = options;
      return () => {};
    });
    render(<App />);
    for (const [tab, expected] of [
      ["Sessions", ["mobile:hosts", "mobile:usage", "mobile:worktrees"]],
      ["Settings", ["mobile:server-info"]],
    ] as const) {
      await act(async () => {
        fireEvent.click(screen.getAllByRole("button", { name: new RegExp(tab) })[0]);
      });
      state.commands.length = 0;
      await act(async () => {
        events.onEvent({ type: "workspace" });
        await vi.advanceTimersByTimeAsync(200);
      });
      await act(async () => {
        events.onStateChange?.("reconnecting");
        events.onStateChange?.("live");
      });
      const details = state.commands.map(({ command }) => command)
        .filter((name) => !["mobile:approvals", "mobile:secret-requests", "mobile:inbox", "mobile:sessions"].includes(name));
      expect(details.sort()).toEqual([...expected, ...expected].sort());
    }
  });

  it("invalidates late session reads on approval and refreshes related data without an event", async () => {
    seedPairedSession();
    const state = createMockGatewayState();
    state.sessions[0].state = "waiting";
    installFetchMock(state);
    render(<App />);
    fireEvent.click(screen.getAllByRole("button", { name: /Approvals/i })[0]);
    const allow = await screen.findByRole("button", { name: "Allow" });
    const sync = screen.getByRole("button", { name: "Sync now" }) as HTMLButtonElement;
    await waitFor(() => expect(sync.disabled).toBe(false));
    let releaseOld!: () => void;
    let releaseNew!: () => void;
    const read = vi.spyOn(EloRemoteClient.prototype, "getSessions")
      .mockImplementationOnce(() => new Promise((resolve) => {
        releaseOld = () => resolve({ result: [{ ...state.sessions[0], name: "stale session" }] });
      }))
      .mockImplementationOnce(() => new Promise((resolve) => {
        releaseNew = () => resolve({ result: [{ ...state.sessions[0], state: "working" }] });
      }));
    fireEvent.click(sync);
    fireEvent.click(allow);
    await screen.findByText("All clear");
    await act(async () => releaseOld());
    expect(read).toHaveBeenCalledTimes(2);
    for (const name of ["mobile:approvals", "mobile:inbox"]) {
      expect(state.commands.filter(({ command }) => command === name)).toHaveLength(3);
    }
    fireEvent.click(screen.getAllByRole("button", { name: /Sessions/i })[0]);
    const card = await screen.findByTestId("session-card-sess-1");
    expect(card.textContent).not.toContain("stale session");
    await act(async () => releaseNew());
    expect(card.textContent).toContain("working");
    expect(card.textContent).not.toContain("waiting");
  });

  it("ignores a late Inbox read after a successful local archive", async () => {
    seedPairedSession();
    const state = createMockGatewayState();
    installFetchMock(state);
    render(<App />);
    const card = await screen.findByTestId("inbox-item-bot:exec-1");
    const previous = state.inbox;
    let release!: () => void;
    const read = vi.spyOn(EloRemoteClient.prototype, "getInbox").mockImplementationOnce(
      () => new Promise((resolve) => {
        release = () => resolve({ result: previous });
      }),
    );
    const sync = screen.getByRole("button", { name: "Sync now" }) as HTMLButtonElement;
    await waitFor(() => expect(sync.disabled).toBe(false));
    fireEvent.click(sync);
    expect(read).toHaveBeenCalledOnce();
    fireEvent.click(within(card).getByRole("button", { name: "Settle" }));
    await waitFor(() => expect(screen.queryByTestId("inbox-item-bot:exec-1")).toBeNull());
    await act(async () => release());
    await waitFor(() => expect(sync.disabled).toBe(false));
    expect(screen.queryByTestId("inbox-item-bot:exec-1")).toBeNull();
  });

  it("pairs via ?pair= query param, stores device token, and supports 1-click sign-out", async () => {
    window.history.replaceState(null, "", "/?pair=PAIR-CODE-999");
    const state = createMockGatewayState();
    installFetchMock(state);

    render(<App />);

    // Health badge resolves
    await waitFor(() => {
      expect(screen.getByTestId("health-badge").textContent).toContain("Gateway Ready");
    });

    // Query param auto-filled the pairing code and cleaned the URL
    const codeInput = screen.getByLabelText(/One-Time Pairing Code/i) as HTMLInputElement;
    expect(codeInput.value).toBe("PAIR-CODE-999");
    expect(window.location.search).toBe("");

    fireEvent.click(screen.getByRole("button", { name: /Pair & Connect/i }));

    await waitFor(() => {
      expect(screen.getByText("Release Bot")).toBeTruthy();
    });

    expect(state.pairCalls).toEqual([{ code: "PAIR-CODE-999", name: "ELO Web Remote" }]);
    const stored = JSON.parse(window.sessionStorage.getItem(SESSION_STORAGE_KEY) || "null");
    expect(stored?.token).toBe("tok-test-device-secret");
    expect(window.localStorage.getItem(SESSION_STORAGE_KEY)).toBeNull();

    // Navigate to Settings and verify server-info + theme toggle + sign-out
    fireEvent.click(screen.getAllByRole("button", { name: /^Settings$/i })[0]);
    await waitFor(() => {
      expect(screen.getByTestId("server-info-grid").textContent).toContain("elo-core-serve");
      expect(screen.getByTestId("server-info-grid").textContent).toContain("0.20.0");
      expect(screen.getByTestId("server-domains-list").textContent).toContain("autopilot");
    });

    fireEvent.click(screen.getByTestId("theme-toggle-btn"));
    expect(document.documentElement.dataset.theme).toBe("light");

    fireEvent.click(screen.getByTestId("sign-out-btn"));
    await waitFor(() => {
      expect(screen.getByText("Connect to ELO Core")).toBeTruthy();
    });
    expect(window.sessionStorage.getItem(SESSION_STORAGE_KEY)).toBeNull();
    expect(window.localStorage.getItem(SESSION_STORAGE_KEY)).toBeNull();
  });

  it("triages Inbox items across Inbox / Working / Settled shelves with Mark Read and Settle", async () => {
    seedPairedSession();
    const state = createMockGatewayState();
    installFetchMock(state);

    render(<App />);

    await waitFor(() => {
      expect(screen.getByTestId("inbox-item-bot:exec-1")).toBeTruthy();
    });

    // Switch to Working shelf and verify active session item
    fireEvent.click(screen.getByRole("tab", { name: /Working/i }));
    expect(screen.getByTestId("inbox-item-session:sess-1")).toBeTruthy();

    // Switch to Settled shelf
    fireEvent.click(screen.getByRole("tab", { name: /Settled/i }));
    expect(screen.getByTestId("inbox-item-session:sess-old")).toBeTruthy();

    // Back to Inbox -> click Mark Read, then Settle
    fireEvent.click(screen.getByRole("tab", { name: /Inbox/i }));
    const botCard = screen.getByTestId("inbox-item-bot:exec-1");
    fireEvent.click(within(botCard).getByRole("button", { name: "Mark Read" }));

    await waitFor(() => {
      expect(
        state.commands.some(
          (c) =>
            c.command === "mobile:inbox-action" &&
            c.input.action === "markRead" &&
            c.input.threadKey === "bot:exec-1" &&
            c.input.eventId === "exec-1:1",
        ),
      ).toBe(true);
    });

    fireEvent.click(within(screen.getByTestId("inbox-item-bot:exec-1")).getByRole("button", { name: "Settle" }));

    await waitFor(() => {
      expect(
        state.commands.some(
          (c) =>
            c.command === "mobile:inbox-action" &&
            c.input.action === "archive" &&
            c.input.threadKey === "bot:exec-1",
        ),
      ).toBe(true);
    });

    // Item moved to Settled shelf
    fireEvent.click(screen.getByRole("tab", { name: /Settled/i }));
    await waitFor(() => {
      expect(screen.getByTestId("inbox-item-bot:exec-1")).toBeTruthy();
    });
  });

  it("renders grouped Sessions & Worktrees, Usage pill, and interactive terminal scrollback viewer", async () => {
    seedPairedSession();
    const state = createMockGatewayState();
    installFetchMock(state);

    render(<App />);

    fireEvent.click(screen.getAllByRole("button", { name: /Sessions/i })[0]);

    await waitFor(() => {
      expect(screen.getByTestId("host-group-local")).toBeTruthy();
      expect(screen.getByTestId("session-card-sess-1")).toBeTruthy();
    });

    // Branch badge from matched worktree + usage summary pill
    expect(screen.getByTestId("session-card-sess-1").textContent).toContain("feat/web-remote");
    const usagePill = screen.getByTestId("usage-summary-pill");
    expect(usagePill.textContent).toContain("150.0K tok");
    expect(usagePill.textContent).toContain("$1.45");
    fireEvent.click(usagePill);
    expect(screen.getByTestId("usage-detail-panel")).toBeTruthy();

    // Open terminal scrollback viewer and send a command
    fireEvent.click(screen.getByRole("button", { name: /Inspect Console/i }));

    await waitFor(() => {
      expect(screen.getByTestId("terminal-scrollback").textContent).toContain(
        "Finished dev profile in 1.2s",
      );
    });

    const cmdInput = screen.getByLabelText("Session command input") as HTMLInputElement;
    fireEvent.change(cmdInput, { target: { value: "git status" } });
    fireEvent.click(screen.getByRole("button", { name: /^Send$/i }));

    await waitFor(() => {
      expect(
        state.commands.some(
          (c) =>
            c.command === "mobile:session-chat-send" &&
            c.input.sessionId === "sess-1" &&
            c.input.text === "git status",
        ),
      ).toBe(true);
    });
    expect(cmdInput.value).toBe("");
  });

  it("displays pending Approvals and resolves Allow / Deny via mobile:approval-resolve", async () => {
    seedPairedSession();
    const state = createMockGatewayState();
    installFetchMock(state);

    render(<App />);

    fireEvent.click(screen.getAllByRole("button", { name: /Approvals/i })[0]);

    await waitFor(() => {
      expect(screen.getByTestId("approval-card-appr-1")).toBeTruthy();
      expect(screen.getByTestId("approvals-urgent-count").textContent).toContain("1 urgent");
    });

    fireEvent.click(screen.getByRole("button", { name: /^Allow$/i }));

    await waitFor(() => {
      expect(
        state.commands.some(
          (c) =>
            c.command === "mobile:approval-resolve" &&
            c.input.id === "appr-1" &&
            c.input.allowed === true,
        ),
      ).toBe(true);
    });

    await waitFor(() => {
      expect(screen.getByText("All clear")).toBeTruthy();
    });
  });

  it("surfaces SecretRequestModal automatically, submits securely, and zeroes state with zero persistence", async () => {
    seedPairedSession();
    const pendingSecret: SecretRequestItem = {
      id: "sec-42",
      name: "openai-api-key",
      label: "OpenAI API Key",
      callerLabel: "Deploy Agent",
      delivery: "file",
      ttlSeconds: 180,
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 240_000).toISOString(),
      savedKeychainAvailable: false,
      envVar: "OPENAI_API_KEY",
      reason: "Needed to run integration smoke tests",
    };

    const state = createMockGatewayState({ secretRequests: [pendingSecret] });
    installFetchMock(state);

    render(<App />);

    await waitFor(() => {
      expect(screen.getByTestId("secret-request-modal")).toBeTruthy();
    });

    // Verify metadata chips and TTL countdown
    const chips = screen.getByTestId("secret-metadata-chips");
    expect(chips.textContent).toContain("Deploy Agent");
    expect(chips.textContent).toContain("OPENAI_API_KEY");
    expect(chips.textContent).toContain("delivery: file");
    expect(screen.getByTestId("secret-ttl-countdown").textContent).toMatch(/TTL \d+:\d{2}/);

    // Verify password-masked input security attributes
    const input = screen.getByLabelText("Secret value") as HTMLInputElement;
    expect(input.type).toBe("password");
    expect(input.getAttribute("autocomplete")).toBe("off");
    expect(input.getAttribute("spellcheck")).toBe("false");

    const sensitiveSecret = "sk-live-ephemeral-secret-987654";
    fireEvent.change(input, { target: { value: sensitiveSecret } });
    expect(input.value).toBe(sensitiveSecret);

    fireEvent.click(screen.getByRole("button", { name: /Submit Securely/i }));

    // Input value is immediately cleared BEFORE/UPON submit
    expect(input.value).toBe("");

    await waitFor(() => {
      expect(screen.queryByTestId("secret-request-modal")).toBeNull();
    });

    expect(
      state.commands.some(
        (c) =>
          c.command === "mobile:secret-submit" &&
          c.input.id === "sec-42" &&
          c.input.value === sensitiveSecret,
      ),
    ).toBe(true);

    // Assert ZERO persistence of secret value in localStorage, sessionStorage, or DOM
    expect(serializeStorage(window.localStorage)).not.toContain(sensitiveSecret);
    expect(serializeStorage(window.sessionStorage)).not.toContain(sensitiveSecret);
    expect(document.body.textContent).not.toContain(sensitiveSecret);
  });

  it("wipes SecretRequestModal input immediately on Decline and on unmount", async () => {
    const onSubmit = vi.fn(async () => {});
    const onDecline = vi.fn(async () => {});
    const req: SecretRequestItem = {
      id: "sec-decline-1",
      name: "stripe-key",
      label: "Stripe Key",
      callerLabel: "Billing Bot",
      delivery: "file",
      ttlSeconds: 120,
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 120_000).toISOString(),
      savedKeychainAvailable: false,
      envVar: "STRIPE_SECRET_KEY",
    };

    const { unmount } = render(
      <SecretRequestModal requests={[req]} onSubmit={onSubmit} onDecline={onDecline} />,
    );

    const input = screen.getByLabelText("Secret value") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "rk_test_sensitive_value" } });
    expect(input.value).toBe("rk_test_sensitive_value");

    fireEvent.click(screen.getByRole("button", { name: /^Decline$/i }));
    expect(input.value).toBe("");

    await waitFor(() => {
      expect(onDecline).toHaveBeenCalledWith("sec-decline-1", "Declined by user.");
    });

    // Type again and unmount to verify unmount cleanup clears DOM input value
    fireEvent.change(input, { target: { value: "unmount-secret" } });
    unmount();
    expect(input.value).toBe("");
    expect(serializeStorage(window.localStorage)).not.toContain("unmount-secret");
  });

  it("enforces HTTPS for non-loopback hosts and defaults bare hostnames safely", () => {
    // Bare loopback hosts default to http://
    expect(normalizeServerUrl("localhost")).toBe("http://localhost");
    expect(normalizeServerUrl("localhost:7420")).toBe("http://localhost:7420");
    expect(normalizeServerUrl("localhost:443")).toBe("http://localhost:443");
    expect(normalizeServerUrl("127.0.0.1:7420")).toBe("http://127.0.0.1:7420");
    expect(normalizeServerUrl("[::1]:7420")).toBe("http://[::1]:7420");

    // Bare non-loopback hosts default to https://
    expect(normalizeServerUrl("elo.example.com")).toBe("https://elo.example.com");
    expect(normalizeServerUrl("elo.example.com:8443")).toBe("https://elo.example.com:8443");
    expect(normalizeServerUrl("192.168.1.25:7420")).toBe("https://192.168.1.25:7420");

    // Explicit http:// is allowed ONLY for loopback hosts
    expect(normalizeServerUrl("http://localhost:7420")).toBe("http://localhost:7420");
    expect(normalizeServerUrl("http://127.0.0.1:7420")).toBe("http://127.0.0.1:7420");
    expect(normalizeServerUrl("http://[::1]:7420")).toBe("http://[::1]:7420");
    expect(normalizeServerUrl("https://elo.example.com")).toBe("https://elo.example.com");
    expect(normalizeServerUrl("https://127.0.0.1:7420")).toBe("https://127.0.0.1:7420");

    // Explicit http:// is rejected for non-loopback hosts
    expect(() => normalizeServerUrl("http://elo.example.com")).toThrow(/HTTPS is required/i);
    expect(() => normalizeServerUrl("http://192.168.1.25:7420")).toThrow(/HTTPS is required/i);
    expect(() => normalizeServerUrl("http://localhost.evil.example")).toThrow(/HTTPS is required/i);
    expect(() => normalizeServerUrl("http://0.0.0.0:7420")).toThrow(/HTTPS is required/i);

    // Unsupported schemes are rejected
    expect(() => normalizeServerUrl("ftp://elo.example.com")).toThrow(/https:\/\//i);
    expect(() => normalizeServerUrl("ws://127.0.0.1:7420")).toThrow(/https:\/\//i);
  });

  it("blocks plain http:// non-loopback gateway URLs in ConnectScreen without making network requests", async () => {
    window.history.replaceState(null, "", "/?pair=PAIR-CODE-1&server=http://remote.example.com:7420");
    const fetchSpy = vi.spyOn(globalThis, "fetch");

    render(<App />);

    await waitFor(() => {
      expect(screen.getByText(/HTTPS is required for non-loopback gateways/i)).toBeTruthy();
    });

    fireEvent.click(screen.getByRole("button", { name: /Pair & Connect/i }));

    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toMatch(/HTTPS is required/i);
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("persists session tokens in sessionStorage only and scrubs legacy localStorage tokens", () => {
    const legacyPayload = JSON.stringify({
      serverUrl: "http://127.0.0.1:7420",
      token: "legacy-local-storage-token",
      deviceId: "dev-legacy",
      deviceName: "Legacy Browser",
      protocol: 1,
      expiresAt: Math.floor(Date.now() / 1000) + 3600,
    });
    window.localStorage.setItem(SESSION_STORAGE_KEY, legacyPayload);

    // Loading scrubs legacy localStorage and does not restore tokens from localStorage
    expect(loadSavedSession()).toBeNull();
    expect(window.localStorage.getItem(SESSION_STORAGE_KEY)).toBeNull();

    // Saving stores in sessionStorage only and scrubs any legacy localStorage key
    window.localStorage.setItem(SESSION_STORAGE_KEY, legacyPayload);
    saveSession({
      serverUrl: "https://elo.example.com",
      token: "tok-session-only",
      deviceId: "dev-2",
      deviceName: "Session Remote",
      protocol: 1,
      expiresAt: Math.floor(Date.now() / 1000) + 3600,
    });

    expect(window.localStorage.getItem(SESSION_STORAGE_KEY)).toBeNull();
    expect(loadSavedSession()?.token).toBe("tok-session-only");

    // Clearing removes both sessionStorage and any legacy localStorage key
    window.localStorage.setItem(SESSION_STORAGE_KEY, legacyPayload);
    clearSavedSession();
    expect(window.sessionStorage.getItem(SESSION_STORAGE_KEY)).toBeNull();
    expect(window.localStorage.getItem(SESSION_STORAGE_KEY)).toBeNull();

    // Rejects tampered sessionStorage entries pointing to non-loopback plain http://
    window.sessionStorage.setItem(
      SESSION_STORAGE_KEY,
      JSON.stringify({
        serverUrl: "http://remote.example.com:7420",
        token: "tok-tampered",
        deviceId: "dev-3",
        deviceName: "Tampered",
        protocol: 1,
        expiresAt: Math.floor(Date.now() / 1000) + 3600,
      }),
    );
    expect(loadSavedSession()).toBeNull();
  });
});
