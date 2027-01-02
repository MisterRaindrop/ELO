import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { Agent, request } from "node:http";
import type { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { HostRecord } from "../../shared/contracts";
import { CodexCloudAutoReconnect } from "../sessions/codex-cloud-auto-reconnect";
import { MobileServer, type MobileServerOptions, type MobileTerminal } from "./mobile-server";
import { MuxStreamSocket } from "./relay/mux-stream-socket";
import { muxPair } from "./relay/mux-test-support";

// Exercise the real authenticated HTTP handler over the in-memory phone relay.
describe("phone input during desktop Codex Cloud recovery", () => {
  const terminalInput = { hostID: "h", sessionID: "s", columns: 80, rows: 24 };
  const token = (deviceId: string) => "test-" + deviceId;
  let directory: string;
  let terminal: MobileTerminal;
  let exited: Parameters<MobileTerminal["onExit"]>[0];
  let serverOptions: MobileServerOptions;
  let server: MobileServer;

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), "elo-cloud-input-"));
    const fingerprint = "a".repeat(64);
    await writeFile(
      join(directory, "relay-devices.json"),
      JSON.stringify(["phone-1", "phone-2"].map((id) => ({
        id,
        name: id,
        hash: createHash("sha256").update(token(id)).digest("hex"),
        identityScope: fingerprint,
        relayAccessHash: createHash("sha256").update("relay-" + id).digest("hex"),
        expiresAt: Date.now() + 60_000,
      }))),
    );
    let next = 0;
    terminal = {
      open: async () => ({ connectionId: "stream-" + ++next, transport: "ssh" }),
      ready: vi.fn(),
      write: vi.fn(),
      resize: vi.fn(),
      close: vi.fn(),
      onData: () => () => undefined,
      onExit: (listener) => {
        exited = listener;
        return () => undefined;
      },
    };
    serverOptions = {
      dataDirectory: directory,
      name: "Test Mac",
      version: "test",
      commands: new Map(),
      terminal,
      relayFingerprint: fingerprint,
      snapshot: () => ({ sessions: [{ hostID: "h", id: "s", kind: "tmux", cloudProvider: "codex" }] }),
    };
  });

  afterEach(async () => {
    await server?.stop();
    await rm(directory, { recursive: true, force: true });
  });

  function call(agent: Agent, deviceId: string, path: string, body: object) {
    const payload = JSON.stringify(body);
    return new Promise<{ status: number; body: { connectionId: string; code?: string } }>((resolve, reject) => {
      const req = request(
        {
          agent,
          path,
          method: "POST",
          headers: {
            Host: "moshi.local",
            Authorization: "Bearer " + token(deviceId),
            "Content-Type": "application/json",
            "Content-Length": Buffer.byteLength(payload),
          },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (chunk) => chunks.push(chunk));
          res.once("error", reject);
          res.once("end", () =>
            resolve({ status: res.statusCode!, body: JSON.parse(Buffer.concat(chunks).toString()) }),
          );
        },
      );
      req.once("error", reject);
      req.end(payload);
    });
  }

  async function openPhone(deviceId: string) {
    const pair = muxPair();
    server.attachRelaySession(pair.server, { kind: "interactive", deviceId, connectionId: "relay-" + deviceId });
    const agent = new Agent();
    agent.createConnection = () => new MuxStreamSocket(pair.client.open(), "phone-input") as unknown as Socket;
    onTestFinished(() => {
      agent.destroy();
      pair.client.close();
    });
    const opened = await call(agent, deviceId, "/v1/terminal/open", { ...terminalInput, requestId: "cloud-open" });
    expect(opened.status).toBe(200);
    const { connectionId } = opened.body;
    const send = (data: string, requestId = "phone") =>
      call(agent, deviceId, "/v1/terminal/write", { connectionID: connectionId, requestId, data, sessionID: "ignored" });
    const endStream = async (end: "close" | "exit") => {
      if (end === "exit") exited({ connectionId, exitCode: 0 });
      else expect((await call(agent, deviceId, "/v1/terminal/close", { connectionID: connectionId })).status).toBe(200);
    };
    return { connectionId, send, endStream };
  }

  async function openDuringRecovery(stage: "idle" | "probe" | "shell" | "launch", result: "sent" | "busy" | "failed" = "sent") {
    const host: HostRecord = {
      id: "h",
      displayName: "Mac",
      username: "me",
      address: "127.0.0.1",
      sshPort: 22,
      authKind: "ssh-agent",
      preferredTransport: "ssh",
      createdAt: "",
      updatedAt: "",
    };
    const payload = Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 3600 })).toString("base64url");
    await writeFile(
      join(directory, "auth.json"),
      JSON.stringify({
        auth_mode: "chatgpt",
        tokens: { access_token: "e30." + payload + ".test" },
      }),
    );
    const eof = vi.fn(async () => "sent" as const);
    const sendCancel = vi.fn(async () => "sent" as const);
    let shellReady!: () => void;
    const shell = new Promise<void>((resolve) => {
      shellReady = resolve;
    });
    const getForegroundCommand = vi.fn(async () => {
      const atShell = eof.mock.calls.length > 0;
      if (!atShell && stage === "probe") return new Promise<string>(() => {});
      if (atShell && stage === "shell") await shell;
      return atShell ? "zsh" : "codex";
    });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const startup = vi.fn(async () => "codex");
    const typeCommand = vi.fn(async () => {
      await gate;
      if (result === "sent") getForegroundCommand.mockImplementation(startup);
      return result;
    });
    const auto = new CodexCloudAutoReconnect({
      resolve: async () => ({
        host,
        codexHome: directory,
        pane: { paneId: "%1", currentCommand: "codex" },
        sendEof: eof,
        sendCancel,
        captureNormalScreen: async () => "",
        backend: {
          getForegroundCommand,
          panes: async () => [],
          capture: async () =>
            eof.mock.calls.length
              ? "Session ID: saved\n$ "
              : "■ Cloud stream ended. Reopen the conversation to reconnect.\n› ",
        },
        resume: typeCommand,
      }),
    });
    serverOptions.terminalInput = auto;
    server = new MobileServer(serverOptions);
    await server.start();
    const phone = await openPhone("phone-1");
    // Both managers can use the same connection ID. The streams still have separate lifetimes.
    auto.open(phone.connectionId, { hostId: "h", sessionId: "s" });
    const pending = stage === "idle" ? Promise.resolve() : auto.focus(phone.connectionId);
    onTestFinished(async () => {
      auto.dispose();
      shellReady();
      release();
      await pending;
    });
    if (stage === "idle") release();
    else await vi.waitFor(
      () => {
        if (stage === "launch") expect(typeCommand).toHaveBeenCalledOnce();
        else expect(getForegroundCommand).toHaveBeenCalledTimes(stage === "probe" ? 1 : 2);
      },
      { interval: 5 },
    );
    const guarded = vi.spyOn(auto, "writeForSession");
    return { auto, guarded, ...phone, sendCancel, eof, typeCommand, pending, shellReady, release, startup };
  }

  it("delivers phone typing immediately and cancels a desktop probe before EOF", async () => {
    const { guarded, send, pending, eof, typeCommand, connectionId } = await openDuringRecovery("probe");
    expect((await send("/tmp/local.png", "image")).status).toBe(403);
    expect(guarded).not.toHaveBeenCalled();
    expect(terminal.write).not.toHaveBeenCalled();
    expect((await send("hello")).status).toBe(200);
    expect(terminal.write).toHaveBeenCalledExactlyOnceWith(connectionId, "hello");
    await pending;
    expect(eof).not.toHaveBeenCalled();
    expect(typeCommand).not.toHaveBeenCalled();
  });

  it.each(["close", "exit"] as const)("isolates split paste markers and clears only the ending phone's paste on %s", async (end) => {
    const first = await openDuringRecovery("idle");
    const second = await openPhone("phone-2");
    const { auto, connectionId, eof, typeCommand } = first;

    expect((await first.send("\x1b[", "prefix")).status).toBe(200);
    expect((await second.send("x", "typing")).status).toBe(200);
    expect((await first.send("200~draft", "body")).status).toBe(200);
    await auto.focus(connectionId);
    expect(eof).not.toHaveBeenCalled();

    expect((await second.send("\x1b[200~other draft", "paste")).status).toBe(200);
    await first.endStream(end);
    await auto.focus(connectionId);
    expect(eof).not.toHaveBeenCalled();

    await second.endStream(end);
    await auto.focus(connectionId);
    expect(eof).toHaveBeenCalledExactlyOnceWith("codex");
    expect(typeCommand).toHaveBeenCalledOnce();
  });

  it.each(["close", "exit"] as const)("clears a phone's partial opener on %s without clearing a desktop paste with the same ID", async (end) => {
    const { auto, send, endStream, connectionId, eof } = await openDuringRecovery("idle");
    expect((await send("\x1b[20")).status).toBe(200);
    auto.writeDesktop(connectionId, "\x1b[200~desktop draft", vi.fn(), true);
    await endStream(end);
    await auto.focus(connectionId);
    expect(eof).not.toHaveBeenCalled();

    auto.close(connectionId);
    auto.open("mirror", { hostId: "h", sessionId: "s" });
    await auto.focus("mirror");
    expect(eof).toHaveBeenCalledOnce();
  });

  it("refuses phone input immediately at the shell, during launch and until Codex owns the foreground", async () => {
    const { send, connectionId, eof, typeCommand, pending, shellReady, release, startup } =
      await openDuringRecovery("shell");
    const blocked = { status: 400, body: { error: expect.stringContaining("reconnecting") } };
    expect(eof).toHaveBeenCalledExactlyOnceWith("codex");
    expect(await send("before launch\r", "before")).toMatchObject(blocked);
    expect(typeCommand).not.toHaveBeenCalled();
    shellReady();
    await vi.waitFor(() => expect(typeCommand).toHaveBeenCalledOnce());
    expect(await send("during launch\r", "during")).toMatchObject(blocked);
    startup.mockResolvedValue("zsh");
    release();
    await vi.waitFor(() => expect(startup).toHaveBeenCalled());
    expect(await send("during startup\r", "startup")).toMatchObject(blocked);
    expect(terminal.write).not.toHaveBeenCalled();

    startup.mockResolvedValue("codex");
    await pending;
    expect(terminal.write).not.toHaveBeenCalled();
    expect((await send("fresh\r", "new")).status).toBe(200);
    expect((await send("fresh\r", "new")).status).toBe(200);
    expect(terminal.write).toHaveBeenCalledExactlyOnceWith(connectionId, "fresh\r");
  });

  it("ignores phone focus reports and blocks mouse input while reconnecting", async () => {
    const { send, pending, release } = await openDuringRecovery("launch");
    for (const [index, data] of ["\x1b[I", "\x1b[O", "\x1b[12;34R"].entries()) {
      expect((await send(data, "report-" + index)).status).toBe(200);
    }
    for (const [index, data] of ["\x1b[<0;1;2M", "\x1b[<0;1;2m", "\x1b[M !!"].entries()) {
      expect(await send(data, "mouse-" + index)).toMatchObject({
        status: 400,
        body: { error: expect.stringContaining("reconnecting") },
      });
    }
    release();
    await pending;
    expect(terminal.write).not.toHaveBeenCalled();
  });

  it("rejects late phone input, including phone Ctrl+C, until the desktop accepts the shell", async () => {
    const { auto, send, sendCancel, connectionId, pending, release } = await openDuringRecovery("launch", "failed");
    release();
    await pending;
    for (const data of ["suffix", "\x03", "\r"]) {
      expect(await send(data, "late-" + data.charCodeAt(0))).toMatchObject({
        status: 400,
        body: { error: expect.stringContaining("Ctrl+C") },
      });
    }
    expect(terminal.write).not.toHaveBeenCalled();
    const cancel = vi.fn();
    auto.writeDesktop(connectionId, "\x03", cancel, true);
    expect(sendCancel).toHaveBeenCalledOnce();
    expect(cancel).not.toHaveBeenCalled();
    expect((await send("new", "new")).status).toBe(200);
    expect(terminal.write).toHaveBeenCalledExactlyOnceWith(connectionId, "new");
  });

  it("accepts fresh phone input after Codex returns even if the only desktop view closes during launch", async () => {
    const { auto, send, release, pending, connectionId, startup } = await openDuringRecovery("launch");
    auto.close(connectionId);
    expect(await send("never run this\r")).toMatchObject({
      status: 400,
      body: { error: expect.stringContaining("reconnecting") },
    });
    release();
    await pending;
    expect(startup).toHaveBeenCalledOnce();
    expect((await send("fresh\r", "fresh")).status).toBe(200);
    expect(terminal.write).toHaveBeenCalledExactlyOnceWith(connectionId, "fresh\r");
  });

  it("keeps phone input blocked after desktop disposal even if the launch later reports sent", async () => {
    const { auto, send, release, pending } = await openDuringRecovery("launch");
    auto.dispose();
    await pending;
    release();
    expect(await send("late\r")).toMatchObject({
      status: 400,
      body: { error: expect.stringContaining("closed") },
    });
    expect(terminal.write).not.toHaveBeenCalled();
  });

  it("keeps the phone locked if another program takes over after the launch", async () => {
    const { send, release, pending, startup } = await openDuringRecovery("launch");
    startup.mockResolvedValue("vim");
    vi.useFakeTimers();
    try {
      release();
      await vi.waitFor(() => expect(startup).toHaveBeenCalled());
      await vi.advanceTimersByTimeAsync(4_500);
      await pending;
    } finally {
      vi.useRealTimers();
    }
    expect(await send("explain this\r")).toMatchObject({
      status: 400,
      body: { error: expect.stringContaining("Ctrl+C") },
    });
    expect(terminal.write).not.toHaveBeenCalled();
  });

  it.each(["close", "exit"] as const)(
    "rejects a phone write after stream %s without cancelling the desktop launch",
    async (end) => {
      const { auto, send, endStream, release, pending, connectionId } = await openDuringRecovery("launch");
      await endStream(end);
      expect(await send("closed")).toMatchObject({ status: 404, body: { code: "terminal_attachment_expired" } });
      const desktopWrite = vi.fn();
      expect(() => auto.writeDesktop(connectionId, "blocked", desktopWrite, true)).toThrow("reconnecting");
      release();
      await pending;
      auto.writeDesktop(connectionId, "fresh", desktopWrite, true);
      expect(desktopWrite).toHaveBeenCalledOnce();
      expect(terminal.write).not.toHaveBeenCalled();
    },
  );

  it("checks current cloud permissions before allowing a new phone write", async () => {
    const { send, guarded, release, pending } = await openDuringRecovery("launch");
    release();
    await pending;
    serverOptions.snapshot = () => ({ sessions: [{ hostID: "h", id: "s", kind: "tmux", cloudProvider: "unknown" }] });
    expect(await send("blocked")).toMatchObject({ status: 403, body: { code: "cloud_session_read_only" } });
    expect(guarded).not.toHaveBeenCalled();
    expect(terminal.write).not.toHaveBeenCalled();
  });
});
