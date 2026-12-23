import { mkdir, mkdtemp, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir, userInfo } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AppSnapshot, HostRecord } from "../../shared/contracts";
import { setAgentSandboxSettingsStore } from "../sessions/agent-launch";
import { SessionBackends } from "../sessions/SessionBackends";
import type { SessionBackend } from "../sessions/session-backend";
import { MobileAgentHistory, scanMobileAgentHistory } from "./mobile-agent-history";
import { MobileServer, type MobileServerOptions } from "./mobile-server";
import { MobileSessionChat } from "./mobile-session-chat";
import { mobileCommands, mobileReadCommands, publicResult } from "./protocol";

const roots: string[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});
const claude = "0f0e0d0c-1111-4222-8333-444455556666";
const codex = "019ac865-abe2-7000-b1c0-a2622e4fa441";
const agy = "1d35227f-1096-41f3-a511-331ef87bffd9";
const local = { id: "mac", address: "127.0.0.1", sshPort: 22, username: userInfo().username } as HostRecord;
const remote = { ...local, id: "remote", sshPort: 2_222 };
const stamp = (day: number) => new Date(Date.UTC(2026, 11, day));

async function fixture() {
  const home = await mkdtemp(join(tmpdir(), "moshi-mobile-history-"));
  roots.push(home);
  const directory = join(home, "work ' $(literal)"), second = join(home, "other");
  await Promise.all([mkdir(directory), mkdir(second)]);
  const file = async (path: string, day: number, ...rows: object[]) => {
    const full = join(home, path);
    await mkdir(dirname(full), { recursive: true });
    await writeFile(full, rows.map((row) => JSON.stringify(row) + "\n").join(""));
    await utimes(full, stamp(day), stamp(day));
    return full;
  };
  const claudePath = await file(`.claude/projects/project/${claude}.jsonl`, 8,
    { type: "user", sessionId: claude, cwd: directory, message: { content: [{ type: "text", text: "First question" }] } },
    { type: "custom-title", customTitle: "Claude title" });
  const codexPath = await file(`.codex/sessions/2026/12/03/rollout-2026-12-03T01-02-03-${codex}.jsonl`, 7,
    { type: "session_meta", payload: { id: codex, cwd: second } },
    { type: "response_item", payload: { role: "user", type: "message", content: [{ type: "input_text", text: "<environment_context>generated" }] } },
    { type: "event_msg", payload: { type: "user_message", message: "  Codex   question  " } });
  const agyBase = ".gemini/antigravity-cli", logs = `${agyBase}/brain/${agy}/.system_generated/logs`;
  const agyPath = await file(`${logs}/transcript.jsonl`, 9, { type: "USER_INPUT", content: "<USER_REQUEST>Antigravity question</USER_REQUEST>" });
  const db = new DatabaseSync(join(home, agyBase, "conversation_summaries.db"));
  db.exec("CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT, workspace_uris TEXT)");
  db.prepare("INSERT INTO conversation_summaries VALUES (?, ?, ?)").run(agy, "Antigravity title", JSON.stringify([pathToFileURL(directory).href]));
  db.close();
  return { home, env: {}, file, directory, second, claudePath, codexPath, agyPath, logs };
}

describe("mobile agent history", () => {
  it("reads bounded metadata for all three agents, newest first, and filters by directory", async () => {
    const f = await fixture();
    const history = new MobileAgentHistory(() => [local, remote], undefined, f);
    expect(publicResult(await history.list({}))).toEqual({ sessions: [
      { id: agy, agent: "antigravity", title: "Antigravity title", directory: f.directory, updatedAt: stamp(9).toISOString(), sessionFile: f.agyPath },
      { id: claude, agent: "claude", title: "Claude title", directory: f.directory, updatedAt: stamp(8).toISOString(), sessionFile: f.claudePath },
      { id: codex, agent: "codex", title: "Codex question", directory: f.second, updatedAt: stamp(7).toISOString(), sessionFile: f.codexPath },
    ] });
    expect((await history.list({ hostId: "mac", directory: f.directory + "/", limit: 1 })).sessions.map(({ id }) => id)).toEqual([agy]);
    expect((await history.list({ directory: f.second })).sessions.map(({ id }) => id)).toEqual([codex]);
    await expect(history.list({ hostId: "remote" })).rejects.toThrow(/available on this Mac/iu);
    await expect(history.list({ directory: "../work" })).rejects.toThrow(/absolute directory/iu);
    await expect(history.list({ limit: 0 })).rejects.toThrow(/invalid agent history limit/iu);
  });

  it("prefers the full Antigravity transcript and ignores symlinks, child transcripts, and missing roots", async () => {
    const f = await fixture();
    const full = await f.file(`${f.logs}/transcript_full.jsonl`, 10, { type: "USER_INPUT", content: "Full" });
    const child = "ffffffff-1111-4222-8333-444455556666";
    await f.file(`.claude/projects/project/${claude}/subagents/${child}.jsonl`, 11, { type: "user", message: { content: "child" } });
    await symlink(f.claudePath, join(dirname(f.claudePath), `${child}.jsonl`));
    await rm(f.codexPath);
    expect(await scanMobileAgentHistory({ home: f.home, env: f.env, limit: 10 })).toMatchObject([
      { agent: "antigravity", sessionFile: full, updatedAt: stamp(10).toISOString() }, { id: claude },
    ]);
    expect(await scanMobileAgentHistory({ home: join(f.home, "empty"), env: {}, limit: 10 })).toEqual([]);
  });

  it("caps the result and ignores non-matching transcript identifiers", async () => {
    const f = await fixture();
    await Promise.all(Array.from({ length: 105 }, (_, i) => f.file(`.claude/projects/project/conversation-${i}.jsonl`, 5,
      { type: "user", cwd: f.directory, message: { content: "Fixture question" } })));
    const history = new MobileAgentHistory(() => [], undefined, f);
    expect((await history.list(undefined)).sessions).toHaveLength(40);
    expect((await history.list({ limit: 999 })).sessions).toHaveLength(100);
    await f.file(`.codex/sessions/2026/12/10/rollout-2026-12-10T11-22-33-${codex}.jsonl`, 10,
      { type: "session_meta", payload: { id: claude, cwd: f.directory } });
    expect(await scanMobileAgentHistory({ home: f.home, env: f.env, agent: "codex", id: codex, limit: 1 })).toMatchObject([{ sessionFile: f.codexPath }]);
  });

  it("looks up trusted paths and constructs native resume/fork argv", async () => {
    const f = await fixture();
    const launch = vi.fn(async ({ entry }) => ({ ok: true, launch: "sent" as const, sessionId: "kept", agent: entry.agent, directory: entry.directory }));
    const history = new MobileAgentHistory(() => [local, remote], launch, f);
    for (const [agent, sessionId, resume, fork] of [
      ["claude", claude, ["claude", "--resume", claude], ["claude", "--resume", claude, "--fork-session"]],
      ["codex", codex, ["codex", "resume", codex], ["codex", "fork", codex]],
      ["agy", agy, ["agy", "--conversation", agy], ["agy"]],
    ] as const) {
      await expect(history.start({ agent, sessionId, directory: "/ignored", command: "ignored" }, "resume")).resolves.toMatchObject({ sessionId: "kept", launch: "sent" });
      expect(launch).toHaveBeenLastCalledWith(expect.objectContaining({ host: local, argv: resume, entry: expect.objectContaining({ directory: agent === "codex" ? f.second : f.directory }) }));
      await history.start({ agent, sessionId, hostId: local.id }, "fork");
      expect(launch).toHaveBeenLastCalledWith(expect.objectContaining({ argv: fork }));
    }
    await expect(history.start({ agent: "claude", sessionId: "../$(touch unsafe)" }, "resume")).rejects.toThrow(/invalid historical session/iu);
    await expect(history.start({ agent: "codex", sessionId: claude }, "resume")).rejects.toThrow(/history session not found/iu);
    await expect(history.start({ hostId: remote.id, agent: "codex", sessionId: codex }, "resume")).rejects.toThrow(/available on this Mac/iu);
    await rm(f.second, { recursive: true });
    await expect(history.start({ agent: "codex", sessionId: codex }, "fork")).rejects.toThrow(/directory is unavailable/iu);
    expect(launch).toHaveBeenCalledTimes(6);
  });

  it("registers the capabilities and launches through the existing terminal and session handlers", async () => {
    const f = await fixture();
    vi.stubEnv("CLAUDE_CONFIG_DIR", join(f.home, ".claude"));
    vi.stubEnv("CODEX_HOME", join(f.home, ".codex"));
    vi.stubEnv("ANTIGRAVITY_HOME", join(f.home, ".gemini/antigravity-cli"));
    const snapshot = () => ({ hosts: [{ host: local, sessions: [] }] }) as unknown as AppSnapshot;
    const typeCommand = vi.fn(async () => "sent");
    const backend = {
      id: "tmux", listSessions: async () => [], cachedPanes: () => [],
      panes: async () => [{ paneId: "%8" }], resolveTarget: () => ({ paneId: "%8" }),
      capture: async () => "login shell ready", typeCommand,
    } as unknown as SessionBackend;
    const chat = new MobileSessionChat(snapshot, new SessionBackends([backend]), { run: vi.fn() });
    const createTerminal = vi.fn((input: { name: string }) => ({ name: input.name, backend: "tmux" }));
    const save = vi.fn((input) => ({ createdSessionId: "started", hosts: [{ host: local, sessions: [{ ...input, id: "started" }] }] }));
    const commands: MobileServerOptions["commands"] = new Map<string, (value: unknown) => unknown>([
      ["mobile:session-chat", (value) => chat.read(value)],
      ["tmux:create", (value) => createTerminal(value as { name: string })],
      ["session:create", save],
    ]);
    const server = new MobileServer({ name: "fixture", version: "test", dataDirectory: join(f.home, "bridge"), snapshot, commands,
      terminal: { open: vi.fn(), ready: vi.fn(), write: vi.fn(), resize: vi.fn(), close: vi.fn(),
        onData: () => () => undefined, onExit: () => () => undefined } });
    await server.start();
    await server.stop();
    const writes = ["remote-git:commit", "remote-git:push", "remote-git:create-pr", "mobile:session-resume", "mobile:session-fork"];
    for (const name of ["mobile:agent-history", ...writes]) {
      expect(mobileCommands.has(name)).toBe(true);
      expect(commands.has(name)).toBe(true);
      expect(mobileReadCommands.has(name)).toBe(name === "mobile:agent-history");
    }
    expect(await commands.get("mobile:agent-history")!({ hostId: local.id, limit: 1 })).toMatchObject({ sessions: [{ id: agy }] });
    expect(await commands.get("mobile:session-resume")!({ sessionId: codex, agent: "codex" })).toEqual({
      ok: true, sessionId: "started", agent: "codex", directory: f.second, launch: "sent",
    });
    expect(createTerminal).toHaveBeenCalledWith(expect.objectContaining({ hostId: local.id, cwd: f.second, exclusive: true }));
    expect(save).toHaveBeenCalledWith(expect.objectContaining({ hostId: local.id, kind: "tmux", agentType: "codex" }));
    expect(typeCommand).toHaveBeenCalledExactlyOnceWith(local, "%8", `codex resume ${codex}`);

    // A damaged policy must fail closed before any resume or fork reaches a terminal.
    setAgentSandboxSettingsStore({ get: vi.fn().mockRejectedValue(new Error("Sandbox settings unavailable")) });
    try {
      await expect(commands.get("mobile:session-resume")!({ sessionId: codex, agent: "codex" }))
        .rejects.toThrow("Sandbox settings unavailable");
      await expect(commands.get("mobile:session-fork")!({ sessionId: agy, agent: "antigravity" }))
        .rejects.toThrow("Sandbox settings unavailable");
      expect(createTerminal).toHaveBeenCalledOnce();
      expect(typeCommand).toHaveBeenCalledOnce();
    } finally {
      setAgentSandboxSettingsStore();
    }
  });
});
