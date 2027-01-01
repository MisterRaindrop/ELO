import { describe, expect, it } from "vitest";
import type { ProgramStatusSnapshot } from "./program-status/state";
import {
  activeSubagentsOf, formatSubagentTitle, isActiveSubagent, mergeSessionSubagents,
  subagentAggregateState, subagentsFromProcessTree, subagentsFromProgramStatus,
  subagentStateLabel, subagentSummaryLabel, subagentTooltip,
  type SessionSubagent, type SubagentAttentionKind, type SubagentSource,
} from "./subagent-roster";

const child = (extra: Partial<SessionSubagent> = {}): SessionSubagent => ({
  id: "child", source: "hook-nested", agent: "codex", state: "working", updatedAtMs: 100, ...extra,
});
const report = (children: ProgramStatusSnapshot["children"]): ProgramStatusSnapshot => ({
  state: "idle", active: true, seq: 1, observedAt: 200, stateSince: 100, children,
});

describe("subagent evidence projections", () => {
  it("projects working children and their metadata without projecting the root or idle children", () => {
    expect(subagentsFromProgramStatus(report([
      { id: null, state: "working" }, { id: "", state: "working" }, { id: "idle", state: "idle" },
      { id: "worker", state: "working", app: "codex", title: "Reviewer", msg: "Reading files", progress: 0 },
    ]))).toEqual([{
      id: "osc:worker", source: "program-status", agent: "codex", title: "Reviewer", state: "working",
      detail: "Reading files", progress: 0, updatedAtMs: 200,
    }]);
  });

  it.each(["permission", "question", "auth", undefined] as const)("projects blocked/%s as waiting", (kind) => {
    expect(subagentsFromProgramStatus(report([{ id: "blocked", state: "blocked", kind }]), 300)).toEqual([{
      id: "osc:blocked", source: "program-status", state: "waiting", attention: kind ?? "blocked", updatedAtMs: 300,
    }]);
  });

  it.each(["done", "error"] as const)("retains %s in the projection for the merger to filter", (state) => {
    expect(subagentsFromProgramStatus(report([{ id: "finished", state }]))).toEqual([{
      id: "osc:finished", source: "program-status", state, updatedAtMs: 200,
    }]);
  });

  it("projects process-tree evidence with stable IDs, PIDs, timestamps, and optional commands", () => {
    expect(subagentsFromProcessTree([{ pid: 12, agent: "codex", command: "codex exec" }, { pid: 13, agent: "gemini" }], 300)).toEqual([
      { id: "proc:codex:12", source: "process-tree", agent: "codex", state: "working", detail: "codex exec", pid: 12, startedAtMs: 300, updatedAtMs: 300 },
      { id: "proc:gemini:13", source: "process-tree", agent: "gemini", state: "working", pid: 13, startedAtMs: 300, updatedAtMs: 300 },
    ]);
  });

  it("handles absent and empty evidence", () => {
    expect(subagentsFromProgramStatus(undefined)).toEqual([]);
    expect(subagentsFromProgramStatus(report(undefined))).toEqual([]);
    expect(subagentsFromProgramStatus(report([]))).toEqual([]);
    expect(subagentsFromProcessTree(undefined)).toEqual([]);
    expect(subagentsFromProcessTree([])).toEqual([]);
    expect(mergeSessionSubagents(undefined)).toEqual([]);
  });
});

describe("mergeSessionSubagents", () => {
  it("combines all four sources, drops inactive evidence, and preserves richer hook evidence for the same PID", () => {
    const hooked = child({ id: "nested", state: "waiting", attention: "permission", detail: "Approve Bash", pid: 12, startedAtMs: 10 });
    const native = child({ id: "native", source: "hook-subagent", title: "Researcher" });
    const hooks = [hooked, native, child({ id: "done", state: "done" }), child({ id: "error", state: "error" }), child({ id: "" })];
    const merged = mergeSessionSubagents(hooks, report([
      { id: "osc", state: "working" }, { id: "done", state: "done" }, { id: "error", state: "error" },
    ]), [{ pid: 12, agent: "codex", command: "less detail" }, { pid: 13, agent: "gemini" }], 300);
    expect(merged).toEqual([
      hooked, native, { id: "osc:osc", source: "program-status", state: "working", updatedAtMs: 300 },
      { id: "proc:gemini:13", source: "process-tree", agent: "gemini", state: "working", pid: 13, startedAtMs: 300, updatedAtMs: 300 },
    ]);
    expect(hooks).toHaveLength(5);
  });

  it("keeps higher-priority sources on duplicate IDs even if lower-priority evidence is newer", () => {
    const hooked = child({ id: "osc:same", detail: "Hook knows more" });
    expect(mergeSessionSubagents([hooked], report([{ id: "same", state: "blocked", kind: "auth" }]), undefined, 900)).toEqual([hooked]);
    expect(mergeSessionSubagents([
      child({ id: "proc:codex:12", source: "program-status" }),
    ], undefined, [{ pid: 12, agent: "codex" }], 900)).toEqual([child({ id: "proc:codex:12", source: "program-status" })]);
    const low = child({ source: "process-tree" });
    expect(mergeSessionSubagents([low, child({ source: "hook-subagent", updatedAtMs: 1 })])[0].source).toBe("hook-subagent");
  });

  it("uses the newest equal-priority update while retaining the first observed start time", () => {
    const original = child({ startedAtMs: 10, detail: "Old" });
    const newest = child({ source: "hook-subagent", state: "waiting", attention: "question", updatedAtMs: 200, startedAtMs: 50 });
    expect(mergeSessionSubagents([original, newest, child({ updatedAtMs: 150 })])).toEqual([
      { ...newest, startedAtMs: 10 },
    ]);
    expect(mergeSessionSubagents([original, child({ updatedAtMs: 100, detail: "Tie" })])[0].detail).toBe("Tie");
  });

  it("does not hide a live process when its old hook evidence is done or error", () => {
    for (const state of ["done", "error"] as const) {
      expect(mergeSessionSubagents([child({ pid: 12, state })], undefined, [{ pid: 12, agent: "codex" }], 300))
        .toEqual(subagentsFromProcessTree([{ pid: 12, agent: "codex" }], 300));
    }
  });

  it("drops optional fields absent from the winning snapshot", () => {
    const previous = child({ id: "osc:child", source: "program-status", state: "waiting", attention: "permission", detail: "old", progress: 50, startedAtMs: 10 });
    expect(mergeSessionSubagents([previous], report([{ id: "child", state: "working" }]), undefined, 300)).toEqual([
      { id: "osc:child", source: "program-status", state: "working", startedAtMs: 10, updatedAtMs: 300 },
    ]);
  });

  it("lets a newer completion retire only its own active record", () => {
    const stale = child({ id: "osc:c", source: "program-status" });
    const updated = child({ id: "review", state: "done", updatedAtMs: 200 });
    const live = child({ id: "other" });
    expect(mergeSessionSubagents([stale, live, updated, child({ id: "review" })], report([{ id: "c", state: "done" }]))).toEqual([live]);
  });

  it("sorts waiting before working, then by start time (or update time), then ID", () => {
    const input = [
      child({ id: "work-b", startedAtMs: 10 }), child({ id: "wait-new", state: "waiting", startedAtMs: 30 }),
      child({ id: "work-a", startedAtMs: 10 }), child({ id: "wait-b", state: "waiting", updatedAtMs: 20 }),
      child({ id: "work-old", startedAtMs: 1 }), child({ id: "wait-a", state: "waiting", startedAtMs: 20 }),
    ];
    expect(mergeSessionSubagents(input).map(({ id }) => id)).toEqual(["wait-a", "wait-b", "wait-new", "work-old", "work-a", "work-b"]);
    expect(input[0].id).toBe("work-b");
  });
});

describe("active subagents", () => {
  it("filters inactive children and gives waiting precedence without changing the session", () => {
    const working = child(), waiting = child({ id: "wait", state: "waiting" });
    const session = { subagents: [child({ state: "done" }), working, child({ state: "error" }), waiting] };
    expect(activeSubagentsOf(session)).toEqual([working, waiting]);
    expect(session.subagents).toHaveLength(4);
    expect(subagentAggregateState(session)).toBe("waiting");
    expect(subagentAggregateState({ subagents: [working] })).toBe("working");
    expect(subagentAggregateState({ subagents: [child({ state: "done" }), child({ state: "error" })] })).toBeUndefined();
    expect(activeSubagentsOf(undefined)).toEqual([]);
    expect(activeSubagentsOf({})).toEqual([]);
    expect(subagentAggregateState(undefined)).toBeUndefined();
    expect(subagentAggregateState({ subagents: [] })).toBeUndefined();
    expect(["working", "waiting", "done", "error"].map((state) => isActiveSubagent({ state: state as SessionSubagent["state"] })))
      .toEqual([true, true, false, false]);
  });
});

describe.each(["zh-CN", "en"] as const)("subagent display in %s", (language) => {
  const zh = language === "zh-CN";
  const working = zh ? "工作中" : "Working";
  const waiting: Record<SubagentAttentionKind, string> = zh
    ? { permission: "等批准", question: "等回答", auth: "等登录", plan: "等确认", choice: "等你选择", blocked: "需要你" }
    : { permission: "Approval", question: "Question", auth: "Sign-in", plan: "Plan", choice: "Choice", blocked: "Needs you" };

  it("formats explicit, known, unknown, and missing titles", () => {
    expect(formatSubagentTitle({ title: "  Reviewer  ", agent: "codex" }, language)).toBe("Reviewer");
    expect(formatSubagentTitle({ title: " ", agent: "claude" }, language)).toBe("Claude Code");
    expect(formatSubagentTitle({ agent: "codex" }, language)).toBe("Codex");
    expect(formatSubagentTitle({ agent: "  custom-agent  " }, language)).toBe("Custom-agent");
    expect(formatSubagentTitle({ title: " ", agent: " " }, language)).toBe(zh ? "子代理" : "Subagent");
    expect(formatSubagentTitle({}, language)).toBe(zh ? "子代理" : "Subagent");
  });

  it("labels working and every attention kind, with an unspecified-block fallback", () => {
    expect(subagentStateLabel(child(), language)).toBe(working);
    for (const attention of Object.keys(waiting) as SubagentAttentionKind[]) {
      expect(subagentStateLabel({ state: "waiting", attention }, language)).toBe(waiting[attention]);
    }
    expect(subagentStateLabel({ state: "waiting" }, language)).toBe(waiting.blocked);
  });

  it("summarizes only active children and prioritizes waiting", () => {
    expect(subagentSummaryLabel([], language)).toBeUndefined();
    expect(subagentSummaryLabel([child({ state: "done" }), child({ state: "error" })], language)).toBeUndefined();
    expect(subagentSummaryLabel([child()], language)).toBe(`Codex ${working}`);
    expect(subagentSummaryLabel([child({ state: "waiting", attention: "permission" }), child({ state: "done" })], language))
      .toBe(`Codex ${waiting.permission}`);
    expect(subagentSummaryLabel([child(), child({ id: "second" })], language)).toBe(zh ? "2 个子代理工作中" : "2 subagents working");
    expect(subagentSummaryLabel([child(), child({ id: "second", state: "waiting" }), child({ state: "error" })], language))
      .toBe(zh ? "2 个子代理等你处理" : "2 subagents need you");
  });

  it("includes localized sources, title, state, progress, and trimmed detail in tooltips", () => {
    const sources: Record<SubagentSource, string> = zh
      ? { "hook-nested": "嵌套代理", "hook-subagent": "子代理 Hook", "program-status": "程序报告（OSC 7501）", "process-tree": "子进程检测" }
      : { "hook-nested": "Nested agent", "hook-subagent": "Subagent hook", "program-status": "Program report (OSC 7501)", "process-tree": "Child process" };
    for (const source of Object.keys(sources) as SubagentSource[]) {
      expect(subagentTooltip(child({ source, title: "Reviewer", state: "waiting", attention: "question", progress: 0, detail: "  Read files  " }), language))
        .toBe(`${sources[source]} · Reviewer · ${waiting.question} · 0% · Read files`);
    }
    expect(subagentTooltip(child({ detail: "  " }), language)).toBe(`${sources["hook-nested"]} · Codex · ${working}`);
  });
});
