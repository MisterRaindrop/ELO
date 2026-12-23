// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  EloRemoteClient,
  SESSION_STORAGE_KEY,
  type CheckpointDiffResult,
  type CheckpointRecord,
  type CheckpointRestoreResult,
} from "../api";
import { App } from "../App";
import type { SessionRecord } from "../types";
import { CheckpointReviewDrawer } from "./CheckpointReviewDrawer";

interface RecordedCommand {
  command: string;
  input: Record<string, unknown>;
}

const BASE_SESSION: SessionRecord = {
  id: "sess-cp-1",
  name: "elo-checkpoints",
  kind: "tmux",
  agentType: "claude",
  state: "working",
  hostID: "local",
  directory: "/workspace/elo-wt",
  remoteSessionID: "sess-cp-1",
  updatedAt: Date.now() - 10_000,
};

function makeCheckpoint(overrides: Partial<CheckpointRecord> = {}): CheckpointRecord {
  return {
    id: "11111111-1111-1111-1111-111111111111",
    sessionId: BASE_SESSION.id,
    hostId: BASE_SESSION.hostID,
    directory: BASE_SESSION.directory,
    repositoryRoot: BASE_SESSION.directory,
    label: "Initial snapshot",
    createdAt: Date.now() - 120_000,
    treeHash: "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2",
    branch: "feat/checkpoints",
    summary: "2 files modified",
    ...overrides,
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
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

describe("CheckpointReviewDrawer", () => {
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
    vi.restoreAllMocks();
  });

  it("loads checkpoints in reverse-chronological order and creates a new checkpoint with label", async () => {
    const older = makeCheckpoint({
      id: "cp-older",
      label: "Before refactor",
      createdAt: Date.now() - 300_000,
      treeHash: "1111111100000000000000000000000000000000",
    });
    const newer = makeCheckpoint({
      id: "cp-newer",
      label: "After API wiring",
      createdAt: Date.now() - 60_000,
      treeHash: "2222222200000000000000000000000000000000",
    });
    const created = makeCheckpoint({
      id: "cp-created",
      label: "Before UI polish",
      createdAt: Date.now(),
      treeHash: "3333333300000000000000000000000000000000",
      summary: "3 files modified",
    });

    const commands: RecordedCommand[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as RecordedCommand;
      commands.push(body);
      const wrap = (result: unknown) =>
        jsonResponse({
          result,
          workspace: { hosts: [], sessions: [BASE_SESSION] },
          sync: { instanceID: "inst-1", revision: commands.length },
        });
      if (body.command === "mobile:checkpoint-list") {
        // Deliberately return older first to confirm client sorts newest-first
        return wrap({ checkpoints: [older, newer] });
      }
      if (body.command === "mobile:checkpoint-create") {
        return wrap({ checkpoint: created });
      }
      return jsonResponse({ error: `Unexpected ${body.command}` }, 404);
    });

    const client = new EloRemoteClient("http://127.0.0.1:7420", "tok-secret");
    const onNotify = vi.fn();

    render(
      <CheckpointReviewDrawer
        client={client}
        sessions={[BASE_SESSION]}
        selectedSessionId={BASE_SESSION.id}
        onClose={vi.fn()}
        onNotify={onNotify}
      />,
    );

    await waitFor(() => {
      expect(screen.getByTestId("checkpoint-item-cp-newer")).toBeTruthy();
      expect(screen.getByTestId("checkpoint-item-cp-older")).toBeTruthy();
    });

    // Verify mobile:checkpoint-list payload
    expect(commands[0]).toEqual({
      command: "mobile:checkpoint-list",
      input: {
        sessionId: BASE_SESSION.id,
        hostId: BASE_SESSION.hostID,
        directory: BASE_SESSION.directory,
      },
      requestId: expect.any(String),
    });

    // Verify reverse-chronological DOM order and short tree hash rendering
    const listEl = screen.getByTestId("checkpoints-list");
    const cards = listEl.querySelectorAll("[data-testid^='checkpoint-item-']");
    expect(cards[0]?.getAttribute("data-testid")).toBe("checkpoint-item-cp-newer");
    expect(cards[1]?.getAttribute("data-testid")).toBe("checkpoint-item-cp-older");
    expect(screen.getByTestId("checkpoint-hash-cp-newer").textContent).toBe("22222222");

    // Create a new checkpoint with an optional label
    const labelInput = screen.getByLabelText("Checkpoint label") as HTMLInputElement;
    fireEvent.change(labelInput, { target: { value: "  Before UI polish  " } });
    fireEvent.click(screen.getByRole("button", { name: /Create Checkpoint/i }));

    await waitFor(() => {
      expect(screen.getByTestId("checkpoint-item-cp-created")).toBeTruthy();
    });

    expect(commands[1]).toEqual({
      command: "mobile:checkpoint-create",
      input: {
        hostId: BASE_SESSION.hostID,
        directory: BASE_SESSION.directory,
        sessionId: BASE_SESSION.id,
        label: "Before UI polish",
      },
      requestId: expect.any(String),
    });

    expect(labelInput.value).toBe("");
    expect(screen.getByTestId("checkpoint-feedback").textContent).toContain("Before UI polish");
    expect(onNotify).toHaveBeenCalledWith(expect.stringContaining("33333333"));
  });

  it("loads unified diff with stats, syntax coloring, and truncated badge", async () => {
    const cp = makeCheckpoint({
      id: "cp-diff-1",
      label: "Pre-migration",
      treeHash: "deadbeef1234567890abcdef1234567890abcdef",
    });

    const diffPayload: CheckpointDiffResult = {
      checkpoint: cp,
      filesChanged: 2,
      insertions: 14,
      deletions: 5,
      truncated: true,
      diff: [
        "diff --git a/src/app.ts b/src/app.ts",
        "--- a/src/app.ts",
        "+++ b/src/app.ts",
        "@@ -10,4 +10,5 @@ export function boot() {",
        " const ok = true;",
        "-console.log('old');",
        "+console.log('new');",
        "+return ok;",
      ].join("\n"),
    };

    const commands: RecordedCommand[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as RecordedCommand;
      commands.push(body);
      const wrap = (result: unknown) =>
        jsonResponse({
          result,
          workspace: { hosts: [], sessions: [BASE_SESSION] },
          sync: { instanceID: "inst-1", revision: commands.length },
        });
      if (body.command === "mobile:checkpoint-list") {
        return wrap({ checkpoints: [cp] });
      }
      if (body.command === "mobile:checkpoint-diff") {
        return wrap(diffPayload);
      }
      return jsonResponse({ error: `Unexpected ${body.command}` }, 404);
    });

    const client = new EloRemoteClient("http://127.0.0.1:7420", "tok-secret");
    render(
      <CheckpointReviewDrawer
        client={client}
        sessions={[BASE_SESSION]}
        selectedSessionId={BASE_SESSION.id}
        onClose={vi.fn()}
      />,
    );

    const card = await screen.findByTestId("checkpoint-item-cp-diff-1");
    fireEvent.click(within(card).getByRole("button", { name: /View Diff/i }));

    await waitFor(() => {
      expect(screen.getByTestId("checkpoint-diff-stats")).toBeTruthy();
    });

    expect(commands).toContainEqual({
      command: "mobile:checkpoint-diff",
      input: { checkpointId: "cp-diff-1" },
      requestId: expect.any(String),
    });

    const stats = screen.getByTestId("checkpoint-diff-stats");
    expect(stats.textContent).toContain("2 files changed");
    expect(stats.textContent).toContain("+14");
    expect(stats.textContent).toContain("-5");
    expect(screen.getByTestId("diff-truncated-badge").textContent).toContain("Truncated");

    const viewer = screen.getByTestId("checkpoint-diff-viewer");
    const hunkLine = viewer.querySelector("[data-diff-kind='hunk']");
    const addLines = viewer.querySelectorAll("[data-diff-kind='add']");
    const delLines = viewer.querySelectorAll("[data-diff-kind='del']");

    expect(hunkLine?.className).toContain("diff-line-hunk");
    expect(hunkLine?.textContent).toContain("@@ -10,4 +10,5 @@");
    expect(addLines.length).toBe(2);
    expect(addLines[0]?.className).toContain("diff-line-add");
    expect(delLines.length).toBe(1);
    expect(delLines[0]?.className).toContain("diff-line-del");
  });

  it("enforces two-step restore confirmation, calls mobile:checkpoint-restore, and reports success/errors", async () => {
    const cp = makeCheckpoint({
      id: "cp-restore-1",
      label: "Known good build",
      treeHash: "cafebabe00000000000000000000000000000000",
    });
    const backup = makeCheckpoint({
      id: "cp-backup-1",
      label: "回滚前自动备份",
      createdAt: Date.now() + 1_000,
      treeHash: "feedface00000000000000000000000000000000",
    });

    let failNextRestore = false;
    const commands: RecordedCommand[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as RecordedCommand;
      commands.push(body);
      const wrap = (result: unknown) =>
        jsonResponse({
          result,
          workspace: { hosts: [], sessions: [BASE_SESSION] },
          sync: { instanceID: "inst-1", revision: commands.length },
        });
      if (body.command === "mobile:checkpoint-list") {
        return wrap({ checkpoints: [cp] });
      }
      if (body.command === "mobile:checkpoint-restore") {
        if (failNextRestore) {
          return jsonResponse(
            { error: "Restore would overwrite a file outside the current checkpoint." },
            409,
          );
        }
        const restoreRes: CheckpointRestoreResult = {
          restored: cp,
          safetyBackup: backup,
        };
        return wrap(restoreRes);
      }
      return jsonResponse({ error: `Unexpected ${body.command}` }, 404);
    });

    const client = new EloRemoteClient("http://127.0.0.1:7420", "tok-secret");
    const onNotify = vi.fn();

    render(
      <CheckpointReviewDrawer
        client={client}
        sessions={[BASE_SESSION]}
        selectedSessionId={BASE_SESSION.id}
        onClose={vi.fn()}
        onNotify={onNotify}
      />,
    );

    const card = await screen.findByTestId("checkpoint-item-cp-restore-1");
    fireEvent.click(within(card).getByRole("button", { name: /^Restore$/i }));

    // Step 1: confirmation appears and restore command has NOT been called yet
    const confirmBox = screen.getByTestId("restore-confirm-panel");
    expect(confirmBox.textContent).toContain(
      "Restore this checkpoint? A safety backup will be created automatically.",
    );
    expect(commands.some((c) => c.command === "mobile:checkpoint-restore")).toBe(false);

    // Clicking Cancel dismisses without calling restore
    fireEvent.click(within(confirmBox).getByRole("button", { name: /^Cancel$/i }));
    expect(screen.queryByTestId("restore-confirm-panel")).toBeNull();
    expect(commands.some((c) => c.command === "mobile:checkpoint-restore")).toBe(false);

    // Step 2: reopen confirmation and click Confirm
    fireEvent.click(within(card).getByRole("button", { name: /^Restore$/i }));
    fireEvent.click(screen.getByTestId("confirm-restore-btn"));

    await waitFor(() => {
      expect(screen.getByTestId("checkpoint-feedback").textContent).toContain("Known good build");
      expect(screen.getByTestId("checkpoint-feedback").textContent).toContain("feedface");
    });

    expect(commands).toContainEqual({
      command: "mobile:checkpoint-restore",
      input: { checkpointId: "cp-restore-1" },
      requestId: expect.any(String),
    });
    expect(screen.queryByTestId("restore-confirm-panel")).toBeNull();
    expect(screen.getByTestId("checkpoint-item-cp-backup-1")).toBeTruthy();
    expect(onNotify).toHaveBeenCalledWith(expect.stringContaining("Known good build"));

    // Error path: restore failure displays alert banner
    failNextRestore = true;
    fireEvent.click(
      within(screen.getByTestId("checkpoint-item-cp-restore-1")).getByRole("button", {
        name: /^Restore$/i,
      }),
    );
    fireEvent.click(screen.getByTestId("confirm-restore-btn"));

    await waitFor(() => {
      expect(screen.getByTestId("checkpoint-error").textContent).toContain(
        "Restore would overwrite a file outside the current checkpoint.",
      );
    });
  });

  it("mounts from the authenticated App header Checkpoints button and closes cleanly", async () => {
    window.sessionStorage.setItem(
      SESSION_STORAGE_KEY,
      JSON.stringify({
        serverUrl: "http://127.0.0.1:7420",
        token: "tok-app-test",
        deviceId: "dev-1",
        deviceName: "Test Remote",
        protocol: 1,
        expiresAt: Math.floor(Date.now() / 1000) + 3600,
      }),
    );

    const cp = makeCheckpoint({ id: "cp-header-1", label: "Header trigger test" });
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const parsed = new URL(url);
      if (parsed.pathname === "/v1/events") {
        const encoder = new TextEncoder();
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode(`${JSON.stringify({ type: "hello" })}\n`));
            init?.signal?.addEventListener("abort", () => {
              try {
                controller.close();
              } catch {
                // ignore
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
        const body = JSON.parse(String(init?.body ?? "{}")) as RecordedCommand;
        const wrap = (result: unknown) =>
          jsonResponse({
            result,
            workspace: { hosts: [], sessions: [BASE_SESSION] },
            sync: { instanceID: "inst-1", revision: 1 },
          });
        switch (body.command) {
          case "mobile:server-info":
            return wrap({ mode: "elo-core-serve", version: "0.20.0", domains: [], uptimeMs: 1000 });
          case "mobile:hosts":
            return wrap([]);
          case "mobile:sessions":
            return wrap([BASE_SESSION]);
          case "mobile:worktrees":
            return wrap([]);
          case "mobile:usage":
            return wrap({ providers: [], report: { daily: [], byModel: [], byProvider: {}, totals: { tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, reasoning: 0, total: 0 }, requests: 0, pricedRequests: 0 }, skippedLines: 0, unreadableFiles: 0 } });
          case "mobile:inbox":
            return wrap({ items: [], badgeCount: 0, updatedAt: new Date().toISOString(), aiSummaryEnabled: false });
          case "mobile:approvals":
          case "mobile:secret-requests":
            return wrap([]);
          case "mobile:checkpoint-list":
            return wrap({ checkpoints: [cp] });
          default:
            return jsonResponse({ error: `Unexpected ${body.command}` }, 404);
        }
      }
      return jsonResponse({ error: "not found" }, 404);
    });

    render(<App />);

    const openBtn = await screen.findByTestId("open-checkpoints-btn");
    fireEvent.click(openBtn);

    await waitFor(() => {
      expect(screen.getByTestId("checkpoint-review-drawer")).toBeTruthy();
      expect(screen.getByTestId("checkpoint-item-cp-header-1")).toBeTruthy();
    });

    fireEvent.click(screen.getByRole("button", { name: /Close checkpoints drawer/i }));
    expect(screen.queryByTestId("checkpoint-review-drawer")).toBeNull();
  });
});
