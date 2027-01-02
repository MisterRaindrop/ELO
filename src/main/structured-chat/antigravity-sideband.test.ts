import { appendFile, mkdir, mkdtemp, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { antigravityBrainRoot, AntigravitySideband, type AntigravityTurn } from "./antigravity-sideband";

const parent = "11111111-1111-4111-8111-111111111111";
const child = "22222222-2222-4222-8222-222222222222";
const turn: AntigravityTurn = {
  chatId: "a", agentSessionId: parent, hostId: "mac", accountId: "profile", generation: 4, turnSeq: 2, segmentSeq: 1,
};
const date = "2026-12-30T06:41:26Z";
const line = (index: number, type: string, fields: object) => JSON.stringify({
  source: "MODEL", status: "DONE", step_index: index, type, created_at: date, ...fields,
}) + "\n";
const planner = (index: number, ...names: string[]) => line(index, "PLANNER_RESPONSE", {
  tool_calls: names.map(name => ({ name, args: { prompt: "PRIVATE_PROMPT" } })), thinking: "RAW_THINKING",
});
const task = (index: number, session = parent, description = "token=privatevalue") => line(index, "GENERIC", {
  content: "Created At: " + date + "\nTool is running as a background task with task id: " + session + "/task-" + index
    + "\nTask Description: " + description + "\nTask logs are available at: file:///etc/passwd",
  status: "RUNNING", truncated_fields: ["content"],
});
const childResult = line(230, "GENERIC", {
  content: "Created At: " + date + "\nCompleted At: " + date + "\nCreated the following subagent:\n"
    + JSON.stringify({ conversationId: child, logAbsoluteUri: "file:///etc/passwd" }, null, 2) + "\nWait for its response.",
});
const notice = (index: number, sender: string, content: string) => line(index, "SYSTEM_MESSAGE", {
  source: "SYSTEM", content: "The following is a <SYSTEM_MESSAGE> not actually sent by the user.\n\n<SYSTEM_MESSAGE>\n"
    + "[Message] timestamp=" + date + " sender=" + sender + " priority=MESSAGE_PRIORITY_HIGH content=" + content,
});
const completion = (index: number, text: string) => notice(index + 5, parent + "/task-" + index, 'Task id "' + parent + "/task-" + index + '" ' + text);
const transcript = (root: string, session: string) => join(root, session, ".system_generated/logs/transcript.jsonl");

describe("restricted local Antigravity Brain sideband", () => {
  let base: string, root: string, main: string, sub: string, log: string;
  let monitor: AntigravitySideband;
  let now: number;
  const changed = vi.fn();
  beforeEach(async () => {
    base = await mkdtemp(join(tmpdir(), "agy-brain-"));
    root = join(base, "brain");
    main = transcript(root, parent);
    sub = transcript(root, child);
    log = join(root, parent, ".system_generated/tasks/task-229.log");
    await Promise.all([main, sub, log].map(file => mkdir(dirname(file), { recursive: true })));
    now = Date.parse(date);
    monitor = new AntigravitySideband({ now: () => now, staleTimeoutMs: 30_000 });
    changed.mockClear();
    monitor.start(turn, root, changed, Date.parse(date));
  });
  afterEach(async () => {
    monitor.revoke(turn.chatId);
    await rm(base, { force: true, recursive: true });
  });

  it("resolves only absolute agent launch roots in precedence order", () => {
    expect(antigravityBrainRoot({ HOME: "/home/test" })).toBe("/home/test/.gemini/antigravity-cli/brain");
    expect(antigravityBrainRoot({ GEMINI_CONFIG_DIR: "/g" })).toBe("/g/antigravity-cli/brain");
    expect(antigravityBrainRoot({ GEMINI_CONFIG_DIR: "/g", GEMINI_CLI_HOME: "/cli" })).toBe("/cli/antigravity-cli/brain");
    expect(antigravityBrainRoot({ ANTIGRAVITY_HOME: "/agy", GEMINI_CLI_HOME: "/cli" })).toBe("/agy/brain");
    expect(antigravityBrainRoot({ ANTIGRAVITY_HOME: "../evil" })).toBeUndefined();
  });

  it("catches up after a concurrent poll, keeps logs live while idle and stops on task completion", async () => {
    await writeFile(main, planner(228, "run_command") + task(229));
    await writeFile(log, "still building\n");
    const finish = vi.spyOn(monitor, "finish");
    await Promise.all([monitor.poll(), monitor.onTurnEnded(turn.chatId)]);
    const [item] = monitor.list(turn).items;
    expect(item.status).toBe("running");
    expect((await monitor.inspect(turn, item.inspectId)).logTail).toBe("still building");
    expect(finish).not.toHaveBeenCalled();
    await appendFile(main, completion(229, "finished with result:\nCommand exited with code 0."));
    await monitor.poll();
    expect(finish).toHaveBeenCalledExactlyOnceWith(turn.chatId);
    expect(monitor.list(turn).items[0].status).toBe("completed");
    expect(changed).toHaveBeenLastCalledWith(expect.objectContaining({ backgroundTaskCount: 0 }));
    await expect(monitor.inspect(turn, item.inspectId)).rejects.toThrow();
    await appendFile(main, planner(235, "run_command") + task(236));
    await monitor.poll();
    expect(monitor.list(turn).items).toHaveLength(1);
  });

  it("tracks parent and child full logs without exposing encoded commands or thinking", async () => {
    const full = main.replace("transcript.jsonl", "transcript_full.jsonl");
    const subFull = sub.replace("transcript.jsonl", "transcript_full.jsonl");
    await writeFile(full, planner(1, "run_command") + task(2));
    const position = await monitor.position(root, parent);
    monitor.start(turn, root, changed, now, position);
    const calls = line(225, "PLANNER_RESPONSE", {
      tool_calls: [{ name: "call_mcp_tool" }, { name: "run_command", args: { CommandLine: "python3 - <<'PY'\nPRIVATE\nPY" } },
        { name: "invoke_subagent" }], thinking: "x".repeat(80_000),
    });
    await appendFile(full, calls + line(226, "GENERIC", {}) + notice(227, parent, "progress")
      + line(228, "CHECKPOINT", { source: "SYSTEM" }) + task(229) + childResult);
    await writeFile(subFull, notice(0, parent, "PRIVATE") + planner(1, "read_file"));
    await monitor.onTurnEnded(turn.chatId);
    const items = monitor.list(turn).items;
    expect(items.map(item => item.id)).toEqual(["task-229", child]);
    expect(JSON.stringify(items)).not.toMatch(/PRIVATE|python3|xxxx/u);
    await appendFile(full, notice(231, parent + "/task-229", "Background command is still running."));
    await monitor.poll();
    expect(monitor.list(turn).items[0].status).toBe("running");
    await appendFile(full, completion(229, "finished with result:\nDuration: 3s\nCommand exited with code 2.") + notice(235, child, "done"));
    await monitor.poll();
    expect(monitor.list(turn).items.map(item => item.status)).toEqual(["failed", "completed"]);
    expect(monitor.isActive(turn.chatId)).toBe(false);
  });

  it("waits for a trailing run_command result after the ACP turn has ended", async () => {
    await writeFile(main, planner(228, "run_command"));
    await monitor.onTurnEnded(turn.chatId);
    expect(monitor.isActive(turn.chatId)).toBe(true);
    await appendFile(main, task(229));
    await monitor.poll();
    expect(monitor.list(turn).items).toMatchObject([{ id: "task-229", status: "running" }]);
  });

  it("keeps polling across a final burst and a torn task record", async () => {
    const body = task(229);
    await writeFile(main, line(1, "GENERIC", { content: "x".repeat(300_000) }) + planner(228, "run_command") + body.slice(0, -6));
    await monitor.onTurnEnded(turn.chatId);
    expect(monitor.isActive(turn.chatId)).toBe(true);
    await monitor.poll();
    expect(monitor.isActive(turn.chatId)).toBe(true);
    await appendFile(main, body.slice(-6));
    await monitor.poll();
    expect(monitor.list(turn).items).toMatchObject([{ id: "task-229", status: "running" }]);
    await appendFile(main, completion(229, "was canceled."));
    await monitor.poll();
    expect(monitor.isActive(turn.chatId)).toBe(false);
  });

  it("does not let 64 completed tasks hide the next one", async () => {
    const body = Array.from({ length: 64 }, (_, i) => {
      const n = i * 10 + 1;
      return planner(n, "run_command") + task(n + 1) + completion(n + 1, "was canceled.");
    }).join("");
    await writeFile(main, body + planner(650, "run_command") + task(651));
    await monitor.onTurnEnded(turn.chatId);
    expect(monitor.list(turn).items).toHaveLength(64);
    expect(monitor.list(turn).items.at(-1)).toMatchObject({ id: "task-651", status: "running" });
  });

  it("ends empty and daemon-only turns immediately without a timer, preserving mixed call indices", async () => {
    const calls = (flags: (string | boolean)[]) => line(228, "PLANNER_RESPONSE", {
      tool_calls: flags.map(IsDaemon => ({ name: "run_command", args: { IsDaemon } })),
    });
    monitor.revoke(turn.chatId);
    vi.useFakeTimers();
    try {
      for (const body of ["", calls([true, "true"]) + task(229) + task(230)]) {
        monitor.start(turn, root, changed);
        await writeFile(main, body);
        await monitor.onTurnEnded(turn.chatId);
        expect(monitor.list(turn).items).toEqual([]);
        expect(vi.getTimerCount()).toBe(0);
      }
      monitor.start(turn, root, changed);
      await writeFile(main, calls([true, "false"]) + task(229) + task(230));
      await monitor.onTurnEnded(turn.chatId);
      expect(monitor.list(turn).items.map(item => item.id)).toEqual(["task-230"]);
      expect(vi.getTimerCount()).toBe(1);
      await appendFile(main, completion(230, "was canceled with result:"));
      await vi.advanceTimersByTimeAsync(1500);
      await monitor.poll();
      expect(monitor.list(turn).items[0].status).toBe("cancelled");
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      monitor.revoke(turn.chatId);
      vi.useRealTimers();
    }
  });

  it("waits briefly for a new child to verify and accepts a completion only from that child", async () => {
    const finish = vi.spyOn(monitor, "finish");
    await writeFile(main, planner(229, "invoke_subagent") + childResult);
    await monitor.onTurnEnded(turn.chatId);
    expect(monitor.list(turn).items).toEqual([]);
    now += 10_000;
    await writeFile(sub, notice(0, parent, "PRIVATE_PROMPT") + planner(1, "read_file"));
    await appendFile(main, notice(231, parent, "sender=" + child));
    await monitor.poll();
    expect(monitor.list(turn).items[0]).toMatchObject({ id: child, status: "running", detail: "read_file" });
    expect(finish).not.toHaveBeenCalled();
    const ended = new Date(now).toISOString();
    await appendFile(main, notice(232, child, "PRIVATE_PROMPT").replaceAll(date, ended));
    await monitor.poll();
    expect(monitor.list(turn).items[0]).toMatchObject({ status: "completed", updatedAt: now, endedAt: now });
    expect(finish).toHaveBeenCalledExactlyOnceWith(turn.chatId);
    expect(changed).toHaveBeenLastCalledWith(expect.objectContaining({ subagentCount: 0 }));
  });

  it("drops an unverified child after the grace period", async () => {
    const finish = vi.spyOn(monitor, "finish");
    await writeFile(main, planner(229, "invoke_subagent") + childResult);
    await monitor.onTurnEnded(turn.chatId);
    now += 15_000;
    await monitor.poll();
    expect(finish).toHaveBeenCalledExactlyOnceWith(turn.chatId);
    await writeFile(sub, notice(0, parent, "PRIVATE_PROMPT"));
    await monitor.poll();
    expect(changed).not.toHaveBeenCalled();
  });

  it("resets the stale deadline for parent and child bytes even without visible changes", async () => {
    await writeFile(main, planner(228, "run_command", "invoke_subagent") + task(229) + childResult);
    await writeFile(sub, notice(0, parent, "PRIVATE_PROMPT"));
    await monitor.onTurnEnded(turn.chatId);
    for (const path of [main, sub]) {
      now += 29_999;
      await appendFile(path, "\n");
      await monitor.poll();
    }
    now += 29_999;
    await monitor.poll();
    expect(changed).toHaveBeenCalledTimes(1);
    expect(monitor.list(turn).items.map(item => item.status)).toEqual(["running", "running"]);
    now += 1;
    await monitor.poll();
    expect(monitor.list(turn).items.map(item => item.status)).toEqual(["unknown", "unknown"]);
  });

  it("cannot finish or publish into a replacement turn during catch-up", async () => {
    await writeFile(main, planner(228, "run_command") + task(229));
    const inFlight = monitor.poll();
    const ending = monitor.onTurnEnded(turn.chatId);
    const next = { ...turn, turnSeq: turn.turnSeq + 1 };
    monitor.start(next, root, changed);
    await Promise.all([inFlight, ending]);
    expect(changed).not.toHaveBeenCalled();
    await monitor.poll();
    expect(monitor.list(next).items[0].status).toBe("running");
  });

  it("discovers without ACP results, verifies child sender, bounds/redacts logs and only publishes changed summaries", async () => {
    await monitor.poll(); // not created yet
    await writeFile(main, planner(227, "update_steps", "run_command", "invoke_subagent") + task(229) + childResult);
    await writeFile(sub, notice(0, parent, "PRIVATE_PROMPT") + planner(1, "read_file"));
    const pem = [
      ["-----BEGIN", "PRIVATE", "KEY-----"].join(" "),
      "privatevalue",
      ["-----END", "PRIVATE", "KEY-----"].join(" "),
    ].join("\n");
    await writeFile(log, "a".repeat(68_000) + "\n" + "line\n".repeat(240) + pem + "\ntoken=privatevalue\n");
    await Promise.all([monitor.poll(), monitor.poll()]);
    const { items } = monitor.list(turn);
    expect(items).toHaveLength(2);
    expect(changed).toHaveBeenCalledExactlyOnceWith({ revision: 1, backgroundTaskCount: 1, subagentCount: 1, totalCount: 2 });
    await monitor.poll();
    expect(changed).toHaveBeenCalledTimes(1);
    const detail = await monitor.inspect(turn, items[0].inspectId, 9999);
    expect(detail.truncated).toBe(true);
    expect(detail.logTail?.split("\n")).toHaveLength(200);
    expect(Buffer.byteLength(detail.logTail!)).toBeLessThanOrEqual(65536);
    expect(detail.logTail).toContain("[credential omitted]");
    const steps = await monitor.inspect(turn, items[1].inspectId);
    expect(steps.steps?.[0].label).toBe("read_file");
    expect(JSON.stringify([items, steps, detail])).not.toMatch(/privatevalue|RAW_THINKING|PRIVATE_PROMPT|file:\/\//u);
    await appendFile(sub, planner(2, "write_file"));
    await appendFile(main, completion(229, "finished with result:\nDuration: 21m52s\nCommand exited with code 0."));
    await monitor.poll();
    expect(monitor.list(turn).items).toMatchObject([{ status: "completed" }, { stepCount: 3, detail: "write_file" }]);
    expect(changed).toHaveBeenCalledTimes(2);
    monitor.finish(turn.chatId);
    expect(monitor.list(turn).items.map(i => i.status)).toEqual(["completed", "unknown"]);
    await expect(monitor.inspect(turn, items[0].inspectId)).rejects.toThrow();
  });

  it("shows bounded, redacted task descriptions without exposing local URIs or changing titles", async () => {
    const descriptions = [
      "Run integration tests",
      "Build " + "x".repeat(150),
      "\x1b[32mCheck\x1b[0m file:///private/source token=privatevalue FILE:///private/log",
      "file:///private/only",
      "x".repeat(2049),
      "fi\x1b[0mle:///private/hidden",
    ];
    await writeFile(main, planner(228, ...descriptions.map(() => "run_command"))
      + descriptions.map((description, i) => task(229 + i, parent, description)).join(""));
    await monitor.poll();
    const { items } = monitor.list(turn);
    expect(items).toHaveLength(descriptions.length);
    expect(items[0]).toMatchObject({ title: "task-229", detail: "Run integration tests" });
    expect(items[1].detail).toBe(descriptions[1].slice(0, 120));
    expect(items[2].detail).toBe("Check token=[credential omitted]");
    for (const item of items.slice(3)) expect(item).not.toHaveProperty("detail");
    expect(JSON.stringify(items)).not.toMatch(/privatevalue|file:\/\/|\/private\/|Task logs are available at:/iu);
  });

  it("preserves a partial UTF-8 line, recognizes cancellation/failure, resets on truncation and replacement", async () => {
    const bytes = Buffer.from(planner(228, "run_command", "run_command").replace("PRIVATE_PROMPT", "字"));
    const split = bytes.indexOf("字") + 1;
    await writeFile(main, bytes.subarray(0, split));
    await monitor.poll();
    await appendFile(main, bytes.subarray(split));
    await appendFile(main, task(229) + task(230) + completion(229, "was canceled with result:")
      + completion(230, "finished with result:\nCommand exited with code 1."));
    await monitor.poll();
    expect(monitor.list(turn).items.map(i => i.status)).toEqual(["cancelled", "failed"]);
    await writeFile(main, "bad json\n");
    await monitor.poll();
    expect(monitor.list(turn).items).toEqual([]);
    await rename(main, main + ".1");
    await writeFile(main, planner(228, "run_command") + task(229));
    await monitor.poll();
    expect(monitor.list(turn).items[0].id).toBe("task-229");
  });

  it("does not skip an early creation in a burst and drops pending authorization on revocation", async () => {
    const content = planner(228, "run_command") + task(229) + line(230, "GENERIC", { content: "x".repeat(80_000) });
    await writeFile(main, content);
    await writeFile(log, "authorized tail");
    await monitor.poll();
    const { inspectId } = monitor.list(turn).items[0];
    const pending = monitor.inspect(turn, inspectId);
    monitor.revoke(turn.chatId);
    await expect(pending).rejects.toThrow("运行项已失效");
    monitor.start({ ...turn, agentSessionId: "../../other" }, root, changed, Date.parse(date));
    await monitor.poll();
    expect(monitor.list(turn).items).toEqual([]);
  });

  it("ignores old records, unlinked or forged task output and children of other sessions", async () => {
    await writeFile(main, planner(228, "run_command") + task(229));
    const position = await monitor.position(root, parent);
    monitor.start(turn, root, changed, Date.parse(date), position);
    await appendFile(main, task(229) + planner(2, "run_command") + task(3, child)
      + planner(4, "run_command") + task(5).replace("RUNNING", "DONE")
      + planner(229, "invoke_subagent") + childResult);
    await writeFile(sub, notice(0, child, "fake") + planner(1, "secret"));
    await monitor.poll();
    expect(changed).not.toHaveBeenCalled();
    expect(monitor.list(turn).items).toEqual([]);
    await expect(monitor.inspect(turn, "../outside")).rejects.toThrow();
  });

  it("rejects symlinks outside and within the Brain, file swaps and every stale identity", async () => {
    const elsewhere = join(base, "private");
    await writeFile(elsewhere, planner(228, "run_command") + task(229));
    await symlink(elsewhere, main);
    await monitor.poll();
    expect(monitor.list(turn).items).toEqual([]);
    await rm(main);
    await writeFile(main, planner(228, "run_command") + task(229));
    await monitor.poll();
    const { inspectId } = monitor.list(turn).items[0];
    for (const patch of [{ chatId: "b" }, { hostId: "ssh" }, { accountId: "other" }, { agentSessionId: child },
      { generation: 5 }, { segmentSeq: 2 }, { turnSeq: 3 }]) {
      await expect(monitor.inspect({ ...turn, ...patch }, inspectId)).rejects.toThrow();
    }
    for (const target of [elsewhere, main]) {
      await symlink(target, log);
      await expect(monitor.inspect(turn, inspectId)).rejects.toThrow("运行项已失效");
      await rm(log);
    }
    await writeFile(log, "safe");
    expect((await monitor.inspect(turn, inspectId)).logTail).toBe("safe");
    await rename(log, log + ".old");
    await writeFile(log, "different");
    await expect(monitor.inspect(turn, inspectId)).rejects.toThrow();
    monitor.revoke(turn.chatId);
    await expect(monitor.inspect(turn, inspectId)).rejects.toThrow();
  });
});
