import { describe, expect, it, vi } from "vitest";
import { execFile, execFileSync } from "node:child_process";
import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { promisify } from "node:util";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { request } from "node:https";
import { spawn } from "node-pty";
import { TerminalManager } from "../terminal/TerminalManager";
import { MobileServer } from "./mobile-server";
import { TmuxService } from "../sessions/TmuxService";
import { sessionTarget } from "../sessions/session-backend";
import { VoiceService } from "../voice/voice-service";
import { ProjectReader } from "../voice/project-reader";
import { MobileDiscussions } from "./mobile-discussions";
import type { AppSnapshot } from "../../shared/contracts";

describe("isolated native PTY and tmux", () => {
  it.runIf(process.env.MOSHI_PTY_INTEGRATION)("captures changing detached tmux context and never falls back to a similarly named session", async () => {
    const directory = await realpath(await mkdtemp(join(tmpdir(), "moshi-context-")));
    const socket = join(directory, "tmux.sock"); const executable = "/opt/homebrew/bin/tmux";
    const invoke = (...args: string[]) => execFileSync(executable, ["-S", socket, ...args], { env: { ...process.env, TMUX: "" }, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    let service: VoiceService | undefined;
    try {
      invoke("-f", "/dev/null", "new-session", "-d", "-s", "context", "-c", directory, "/bin/sh");
      invoke("new-session", "-d", "-s", "context-other", "-c", directory, "/bin/sh");
      const tmux = new TmuxService({ run: async (host, argv) => {
        if (host.id !== "temporary-host" || argv[0] !== "env") throw new Error("Only isolated context commands are permitted");
        if (argv[2] === "tmux") {
          if (!["capture-pane", "display-message"].includes(argv[3]!)) throw new Error("Only read-only tmux operations are permitted");
          const result = await promisify(execFile)(executable, ["-S", socket, ...argv.slice(3)], { timeout: 8_000, env: { ...process.env, TMUX: "" } });
          return { ...result, exitCode: 0 };
        }
        if (argv[2] !== "git" || argv[3] !== "-C" || argv[4] !== directory) throw new Error("Path escapes isolated context fixture");
        throw new Error("Temporary directory is not a Git project");
      } });
      const state: AppSnapshot = { language: "zh-CN", tasks: [], stages: [], hosts: [{ host: { id: "temporary-host", displayName: "Temporary context", address: "127.0.0.1", username: "test", sshPort: 22, authKind: "ssh-agent", preferredTransport: "ssh", createdAt: "now", updatedAt: "now" }, runtimeState: "online", sessions: [{ id: "temporary-session", hostId: "temporary-host", provider: "tmux", remoteSessionId: "context", runtimeState: "working" }] }] };
      const host = state.hosts[0]!.host;
      const send = (marker: string) => invoke("send-keys", "-t", "=context:", `printf '${marker}\\n'`, "Enter");
      send("CTX_FIRST"); await vi.waitFor(async () => expect(await tmux.captureContext(host, "context")).toContain("CTX_FIRST"));
      const subscription: NonNullable<ConstructorParameters<typeof VoiceService>[0]["subscription"]> = { account: vi.fn(), voices: vi.fn(), models: vi.fn(), login: vi.fn(), live: vi.fn(), text: vi.fn(), speak: vi.fn(), stop: vi.fn(), dispose: vi.fn(), chat: vi.fn(async (input) => {
        expect(await input.runTool("read_terminal", {})).toMatchObject({ available: true, projectPath: directory, terminalSnapshot: expect.stringContaining("CTX_FIRST") });
        send("CTX_SECOND"); await vi.waitFor(async () => expect(await tmux.captureContext(host, "context")).toContain("CTX_SECOND"));
        expect(await input.runTool("read_terminal", {})).toMatchObject({ available: true, terminalSnapshot: expect.stringContaining("CTX_SECOND") });
        return "Reply from fixture using the second terminal capture";
      }) };
      service = new VoiceService({ dataDirectory: directory, snapshot: () => state,
        projects: new ProjectReader({ run: vi.fn(async () => { throw new Error("No project commands in this fixture"); }) }),
        keychainService: "temporary-context", keychain: { getSecret: vi.fn(), setSecret: vi.fn(), deleteSecret: vi.fn() }, subscription,
        fetch: vi.fn(async () => { throw new Error("No supplier access in this fixture"); }), environmentKey: () => "",
        terminalProjectPath: (host, session) => tmux.currentProjectPath(host, sessionTarget(session)), terminalCapture: (host, session) => tmux.captureContext(host, sessionTarget(session)),
      });
      const discussion = await service.create({ hostId: host.id, sessionId: "temporary-session" });
      const mobile = new MobileDiscussions(service, { agentText: vi.fn(), cancel: vi.fn() }, () => true);
      const reply = await mobile.send({ id: discussion.id, requestId: "temporary-capture", text: "Read the latest context" });
      expect(reply?.context).toMatchObject({ terminalStatus: "live", terminalSnapshot: expect.stringContaining("CTX_SECOND") });
      expect(reply?.messages).toHaveLength(2);
      invoke("kill-session", "-t", "=context:");
      invoke("has-session", "-t", "=context-other:");
      const unavailable = await service.refreshContext(discussion.id, { hostId: host.id, sessionId: "temporary-session", refreshProjectPath: true });
      expect(unavailable).toMatchObject({ terminalStatus: "unavailable", projectPathStatus: "unavailable", terminalSnapshot: expect.stringContaining("CTX_SECOND") });
      expect(await readFile(join(directory, "voice-discussions.json"), "utf8")).toContain("CTX_SECOND");
    } finally {
      service?.dispose();
      try { invoke("kill-server"); } catch { /* Only the fixture socket. */ }
      await rm(directory, { recursive: true, force: true });
    }
  }, 30_000);
  it.runIf(process.env.MOSHI_PTY_INTEGRATION)("preserves tmux output across HTTPS client detach and reconnect", async () => {
    const directory = await mkdtemp(join(tmpdir(), "moshi-pty-"));
    const socket = join(directory, "tmux.sock"); const tmux = "/opt/homebrew/bin/tmux";
    let server: MobileServer | undefined; let manager: TerminalManager | undefined;
    try {
      execFileSync(tmux, ["-S", socket, "-f", "/dev/null", "new-session", "-d", "-s", "test", "-c", directory, "/bin/sh"], { env: { ...process.env, TMUX: "" } });
      execFileSync("/usr/bin/openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-sha256", "-keyout", join(directory, "key.pem"), "-out", join(directory, "cert.pem"), "-days", "1", "-subj", "/CN=test"], { stdio: "ignore" });
      manager = new TerminalManager({
        // Only the process launcher is replaced: a dedicated local tmux socket, never user SSH/tmux.
        spawn: (_executable, _args, options) => spawn(tmux, ["-S", socket, "attach-session", "-t", "test"], { ...options, cwd: directory, env: { ...options.env, TMUX: "" } }),
        resolveTarget: () => ({ host: { id: "h", address: "localhost", sshPort: 22, username: "test", authKind: "ssh-agent", preferredTransport: "ssh" }, session: { id: "s", provider: "tmux", remoteSessionId: "test" } }),
      });
      server = new MobileServer({ dataDirectory: join(directory, "mobile"), certificate: await readFile(join(directory, "cert.pem"), "utf8"), privateKey: await readFile(join(directory, "key.pem"), "utf8"), address: "127.0.0.1", port: 0, name: "test", version: "test", snapshot: () => ({}), commands: new Map(), terminal: manager });
      await server.start(); let token = "";
      async function call(path: string, body: unknown): Promise<any> {
        return new Promise((resolve, reject) => {
          const req = request(server!.url + path, { method: "POST", rejectUnauthorized: false, headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) } }, (response) => {
            const chunks: Buffer[] = []; response.on("data", (data) => chunks.push(data));
            response.on("end", () => { const data = JSON.parse(Buffer.concat(chunks).toString()); if (response.statusCode === 200) resolve(data); else reject(new Error(data.error)); });
          }); req.on("error", reject); req.end(JSON.stringify(body));
        });
      }
      const code = new URL(server.createPairing()).searchParams.get("code");
      token = (await call("/v1/pair", { code, name: "temporary native PTY" })).token;
      const first = await call("/v1/terminal/open", { requestId: "first", hostID: "h", sessionID: "s", columns: 80, rows: 24 });
      await call("/v1/terminal/write", { requestId: "input", connectionID: first.connectionId, data: "printf 'MOSHI_%s\\n' '世界'\r" });
      async function until(id: string, expected: string): Promise<void> {
        let cursor = 0; let text = "";
        for (let attempt = 0; attempt < 20 && !text.includes(expected); attempt++) {
          const chunk = await call("/v1/terminal/poll", { connectionID: id, cursor });
          cursor = chunk.cursor; text += chunk.data;
        }
        expect(text).toContain(expected);
      }
      await until(first.connectionId, "MOSHI_世界");
      await call("/v1/terminal/resize", { connectionID: first.connectionId, columns: 100, rows: 30 });
      await call("/v1/terminal/close", { connectionID: first.connectionId });
      expect(manager.has(first.connectionId)).toBe(false);
      execFileSync(tmux, ["-S", socket, "has-session", "-t", "test"]);
      const second = await call("/v1/terminal/open", { requestId: "second", hostID: "h", sessionID: "s", columns: 100, rows: 30 });
      await until(second.connectionId, "MOSHI_世界");
      await server.revokeAll(); expect(manager.has(second.connectionId)).toBe(false);
      execFileSync(tmux, ["-S", socket, "has-session", "-t", "test"]);
    } finally {
      await server?.stop(); manager?.closeAll();
      try { execFileSync(tmux, ["-S", socket, "kill-server"], { stdio: "ignore" }); } catch { /* Only this test socket. */ }
      await rm(directory, { recursive: true, force: true });
    }
  }, 45_000);
});
