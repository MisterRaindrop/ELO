import { mkdtemp, rm, writeFile } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { HostRecord } from "../../shared/contracts";
import {
  AgentRelayClient,
  AgentRelayRpcError,
  resolveAgentRelayEndpoint,
  type AgentRelaySummary,
} from "./agent-relay-client";
import { StructuredChatLedger } from "./structured-chat-ledger";
import { StructuredChatService } from "./structured-chat-service";
import { StructuredChatStore } from "./structured-chat-store";

const cleanupDirs: string[] = [];
const cleanupServers: net.Server[] = [];

afterEach(async () => {
  for (const server of cleanupServers.splice(0)) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  while (cleanupDirs.length) {
    await rm(cleanupDirs.pop()!, { recursive: true, force: true });
  }
});

const MAC = { id: "mac", displayName: "Mac", address: "127.0.0.1", sshPort: 22, username: "me" } as HostRecord;

describe("AgentRelayClient & RFC 0005 reconciliation", () => {
  it("computes isolated agent-relay paths and enforces token auth + multi-chunk writes over Unix socket", async () => {
    const dir = await mkdtemp(join(tmpdir(), "relay-cli-"));
    cleanupDirs.push(dir);
    const computed = resolveAgentRelayEndpoint(dir, "0.23.0");
    expect(computed.tokenPath).toContain("agent-relay");
    expect(computed.socketPath).toMatch(/\.sock$/u);

    const sockPath = join(dir, "relay.sock");
    const tokenPath = join(dir, "relay.token");
    await writeFile(tokenPath, "secret-relay-token-123", { mode: 0o600 });

    const receivedChunks: Array<{ chunkIndex: number; length: number; eof: boolean }> = [];
    const server = net.createServer((socket) => {
      let buf = "";
      let authed = false;
      socket.setEncoding("utf8");
      socket.on("data", (chunk: string) => {
        buf += chunk;
        while (true) {
          const nl = buf.indexOf("\n");
          if (nl === -1) break;
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line) continue;
          const msg = JSON.parse(line) as Record<string, unknown>;
          if (!authed) {
            if (msg.type === "relay.hello" && msg.token === "secret-relay-token-123") {
              authed = true;
              socket.write(`${JSON.stringify({ type: "relay.hello_ok", version: 1, capability: "agent_relay_v1" })}\n`);
            } else {
              socket.write(`${JSON.stringify({ type: "relay.hello_error", code: "PERMISSION_DENIED", message: "bad token" })}\n`);
              socket.end();
            }
            continue;
          }
          const params = (msg.params ?? {}) as Record<string, unknown>;
          if (msg.method === "relay.write_chunk") {
            receivedChunks.push({
              chunkIndex: Number(params.chunkIndex),
              length: String(params.data ?? "").length,
              eof: params.eof === true,
            });
            socket.write(`${JSON.stringify({ type: "relay.response", id: msg.id, ok: true, result: { enqueued: params.eof === true } })}\n`);
          } else if (msg.method === "relay.attach") {
            socket.write(`${JSON.stringify({
              type: "relay.response",
              id: msg.id,
              ok: true,
              result: {
                relayId: params.relayId,
                attachmentId: "att-1",
                ownershipGen: 1,
                live: true,
                stdoutEnded: false,
                replayEndSeq: 1,
                ackedSeq: 0,
                truncated: false,
                exitCode: null,
                exitSignal: null,
                handshakeMeta: {},
                pendingRequests: [],
              },
            })}\n`);
            socket.write(`${JSON.stringify({ type: "relay.frame", relayId: params.relayId, seq: 1, line: "{\"ok\":true}" })}\n`);
          } else if (msg.method === "relay.ack") {
            socket.write(`${JSON.stringify({ type: "relay.response", id: msg.id, ok: true, result: { ackedSeq: params.seq } })}\n`);
          }
        }
      });
    });
    cleanupServers.push(server);
    await new Promise<void>((resolve) => server.listen(sockPath, resolve));

    // Wrong token is rejected with PERMISSION_DENIED.
    const wrongTokenPath = join(dir, "wrong.token");
    await writeFile(wrongTokenPath, "wrong-pty-token", { mode: 0o600 });
    const badClient = new AgentRelayClient(() => ({ socketPath: sockPath, tokenPath: wrongTokenPath }));
    await expect(badClient.connect()).rejects.toMatchObject({ code: "PERMISSION_DENIED" } satisfies Partial<AgentRelayRpcError>);
    badClient.close();

    // Valid client attaches, receives live frame, acks, and sends a >1 MiB payload across 3 chunks.
    const client = new AgentRelayClient(() => ({ socketPath: sockPath, tokenPath }));
    const frames: string[] = [];
    client.onFrame("r-1", (f) => frames.push(f.line));
    const attached = await client.attach("r-1", 0);
    expect(attached.attachmentId).toBe("att-1");
    await vi.waitFor(() => expect(frames).toEqual(['{"ok":true}']));
    expect(await client.ack("r-1", "att-1", 1)).toBe(1);

    const bigPayload = `${"A".repeat(1_200_000)}\n`;
    await client.writeLine("r-1", "att-1", bigPayload);
    expect(receivedChunks.length).toBe(3);
    expect(receivedChunks.map((c) => c.eof)).toEqual([false, false, true]);
    expect(receivedChunks.reduce((sum, c) => sum + c.length, 0)).toBe(bigPayload.length);
    client.close();
  });

  it("reconciles live, exited, gone, and ownership_unknown relay placements fail-closed before resumeAfterRestart", async () => {
    const dir = await mkdtemp(join(tmpdir(), "relay-reconcile-"));
    cleanupDirs.push(dir);
    const store = new StructuredChatStore({ dataDirectory: dir });
    const ledger = new StructuredChatLedger(join(dir, "structured-chat-ledger.sqlite"));

    const now = "2026-12-22T15:00:00.000Z";
    for (const id of ["chat-live", "chat-exited", "chat-gone"]) {
      await store.put({
        id,
        hostId: MAC.id,
        cwd: dir,
        agent: "codex",
        title: id,
        createdAt: now,
        turn: { startedAt: now },
      });
      ledger.setRelayPlacement(id, {
        relayId: `relay-${id}`,
        operationId: `op-${id}`,
        agent: "codex",
        segmentSeq: 1,
        updatedAt: now,
      });
    }

    // 1. Unreachable relay daemon -> fails closed (ownershipUnknown), blocks send & resumeAfterRestart!
    const connectSpy = vi.fn();
    const offlineService = new StructuredChatService({
      store,
      ledger,
      host: async (id) => (id === MAC.id ? MAC : undefined),
      isLocal: () => true,
      records: { run: async () => ({ stdout: JSON.stringify({ available: false }), stderr: "", exitCode: 0 }) },
      localEnvironment: async () => ({}),
      findExecutable: async () => "/usr/local/bin/codex",
      connect: connectSpy,
      recovery: () => ({ resumeWorkOnRestart: true, autoContinueAfterUsageLimit: false }),
      agentRelay: {
        list: async () => { throw new Error("ENOENT socket"); },
        attach: vi.fn(),
        detach: vi.fn(),
        ack: vi.fn(),
        stop: vi.fn(),
        close: vi.fn(),
      },
      patchIntervalMs: 1,
    });

    expect(await offlineService.resumeAfterRestart()).toBe(0);
    expect(connectSpy).not.toHaveBeenCalled();
    await expect(offlineService.send({ chatId: "chat-live", text: "dup?" })).rejects.toThrow("后台 Agent 进程状态待确认");
    const snapUnknown = await offlineService.snapshot({ chatId: "chat-live" });
    expect(snapUnknown.snapshot.cannotSend).toContain("后台 Agent 进程状态待确认");

    // 2. Reachable relay daemon -> distinguishes live, exited_replayed (ACKs & clears), and confirmed_gone!
    const ackSpy = vi.fn().mockResolvedValue(42);
    const detachSpy = vi.fn().mockResolvedValue(undefined);
    const onlineService = new StructuredChatService({
      store,
      ledger,
      host: async (id) => (id === MAC.id ? MAC : undefined),
      isLocal: () => true,
      records: { run: async () => ({ stdout: JSON.stringify({ available: false }), stderr: "", exitCode: 0 }) },
      localEnvironment: async () => ({}),
      findExecutable: async () => "/usr/local/bin/codex",
      connect: connectSpy,
      agentRelay: {
        list: async (): Promise<AgentRelaySummary[]> => [
          {
            relayId: "relay-chat-live",
            chatId: "chat-live",
            operationId: "op-chat-live",
            pid: 1001,
            startedAtMs: Date.now(),
            live: true,
            stdoutEnded: false,
            attached: false,
            ownershipGen: 1,
            nextSeq: 5,
            ackedSeq: 3,
            unackedBytes: 120,
            pendingCount: 0,
            exitCode: null,
            exitSignal: null,
            handshakeMeta: {},
          },
          {
            relayId: "relay-chat-exited",
            chatId: "chat-exited",
            operationId: "op-chat-exited",
            pid: 1002,
            startedAtMs: Date.now(),
            live: false,
            stdoutEnded: true,
            attached: false,
            ownershipGen: 1,
            nextSeq: 43,
            ackedSeq: 10,
            unackedBytes: 200,
            pendingCount: 0,
            exitCode: 0,
            exitSignal: null,
            handshakeMeta: {},
          },
        ],
        attach: async (relayId) => ({
          relayId,
          attachmentId: "att-settle",
          ownershipGen: 2,
          live: false,
          stdoutEnded: true,
          replayEndSeq: 42,
          ackedSeq: 10,
          truncated: false,
          exitCode: 0,
          exitSignal: null,
          handshakeMeta: {},
          pendingRequests: [],
        }),
        ack: ackSpy,
        detach: detachSpy,
        stop: vi.fn(),
        close: vi.fn(),
      },
      patchIntervalMs: 1,
    });

    const summary = await onlineService.reconcileRelays();
    expect(summary).toEqual({ live: 1, replayed: 1, cleared: 1, unknown: 0 });
    expect(ackSpy).toHaveBeenCalledWith("relay-chat-exited", "att-settle", 42);
    expect(ledger.getState("chat-live")?.relayPlacement?.relayId).toBe("relay-chat-live");
    expect(ledger.getState("chat-exited")?.relayPlacement).toBeUndefined();
    expect(ledger.getState("chat-gone")?.relayPlacement).toBeUndefined();

    await onlineService.closeAll(50);
    await offlineService.closeAll(50);
    ledger.close();
  });
});
