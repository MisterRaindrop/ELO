import { describe, expect, it } from "vitest";
import { applyTerminalState } from "./pane-state";
import type { PaneHookState } from "../../shared/hook-contracts";
import type { SessionRecord } from "../../shared/contracts";
import type { ProgramStatusSnapshot } from "../../shared/program-status/state";
import { ProgramStatusFeed } from "../../shared/program-status/state";
import type { SessionSubagent } from "../../shared/subagent-roster";
const session:SessionRecord={id:"s",hostId:"h",provider:"moshi",remoteSessionId:"work",agentType:"pi",runtimeState:"ready"};
const report=(extra:Partial<ProgramStatusSnapshot>={}):ProgramStatusSnapshot=>({state:"working",active:true,seq:1,observedAt:130000,stateSince:2000,workingSince:2000,app:"pi",...extra});
const pane=(extra:Partial<PaneHookState>={}):PaneHookState=>({paneId:"d1",sessionName:"work",windowIndex:0,paneIndex:0,active:true,windowActive:true,currentCommand:"pi",currentPath:"/work",seq:0,...extra});

describe("subagents alongside parent program status", () => {
 const hooked: SessionSubagent = { id: "native", source: "hook-subagent", agent: "claude", state: "working", updatedAtMs: 100 };
 const children: ProgramStatusSnapshot["children"] = [
  { id: "review", state: "blocked", kind: "question", app: "codex", msg: "Which file?" },
  { id: "done", state: "done" }, { id: "error", state: "error" },
 ];

 it.each(["idle", "working", "blocked", "done", "error"] as const)("merges hook and OSC children while the parent report stays %s", (state) => {
  const current = pane({ programStatus: report({ state, children }) });
  const { subagents: _reportedChildren, ...baseline } = applyTerminalState(session, current, 150_000);
  const result = applyTerminalState(session, { ...current, subagents: [hooked] }, 150_000);
  const { subagents, ...parent } = result;
  expect(parent).toEqual(baseline);
  expect(subagents).toEqual([
   { id: "osc:review", source: "program-status", agent: "codex", state: "waiting", attention: "question", detail: "Which file?", updatedAtMs: 150_000 },
   hooked,
  ]);
 });

 it("carries OSC children alongside hook children even when the idle Antigravity hook wins", () => {
  const current = pane({ currentCommand: "agy", agent: "antigravity", state: "idle", event: "Stop", seq: 8, updatedAt: 10,
   subagents: [hooked], programStatus: report({ app: "antigravity", state: "idle", children }) });
  const result = applyTerminalState({ ...session, agentType: "antigravity" }, current, 150_000);
  expect(result).toMatchObject({ runtimeState: "idle", turnStateSource: "hook", hookState: { state: "idle", seq: 8 } });
  expect(result.subagents?.map(({ id }) => id)).toEqual(["osc:review", "native"]);
  expect(result.attentionType).toBeUndefined();
 });

 it("deduplicates children already projected into the pane roster", () => {
  const projected: SessionSubagent = { id: "osc:review", source: "program-status", agent: "codex", state: "waiting", attention: "question", updatedAtMs: 100 };
  const result = applyTerminalState(session, pane({ subagents: [projected], programStatus: report({ children }) }), 150_000);
  expect(result.subagents).toHaveLength(1);
  expect(result.subagents?.[0]).toMatchObject({ id: "osc:review", detail: "Which file?", updatedAtMs: 150_000 });
 });

 it("drops all previous and newly reported children when the pane is missing or ended", () => {
  const old: SessionRecord = { ...session, subagents: [hooked] };
  expect(applyTerminalState(old, undefined, 150_000)).not.toHaveProperty("subagents");
  expect(applyTerminalState(old, pane({ state: "ended", subagents: [hooked], programStatus: report({ children }) }), 150_000))
   .not.toHaveProperty("subagents");
 });
});

describe("reported terminal turn state",()=>{
 it("keeps a retained result for display while the shell is at the prompt", () => {
  expect(applyTerminalState(session, pane({ currentCommand: "zsh", programStatus: report({ active: false, state: "done" }) })))
    .toMatchObject({ runtimeState: "completed", programStatus: { active: false, state: "done" } });
 });
 it.each([["pi", "pi"], ["codex", "codex"], ["pi", "node"]])("does not lend an inactive %s result to a new %s process", (app, command) => {
  const feed = new ProgramStatusFeed(() => {}, () => 1000);
  feed.process(`\x1b]7501;state=done:app=${app}\x07`);
  const completed = applyTerminalState({ ...session, agentType: app }, pane({ currentCommand: app, panePid: 100, programStatus: feed.snapshot() }));
  expect(completed.runtimeState).toBe("completed");
  feed.process("\x1b]133;A\x07");
  const rerun = applyTerminalState(completed, pane({ currentCommand: command, panePid: 200, programStatus: feed.snapshot(),
    ...(app === "codex" ? { agent: "codex", state: "working", event: "SessionStart", seq: 1 } : {}) }));
  expect(rerun.runtimeState).toBe(app === "pi" ? "unknown" : "working");
  expect(rerun.programStatus).toBeUndefined();
 });
 it.each([
  ["working",undefined,"working",undefined], ["idle",undefined,"idle",undefined], ["done",undefined,"completed",undefined], ["error",undefined,"failed",undefined],
  ["blocked","permission","waiting","permission"], ["blocked","question","waiting","question"], ["blocked","auth","waiting",undefined], ["blocked",undefined,"waiting",undefined],
 ] as const)("maps %s/%s without guessing prompt content",(state,kind,runtimeState,attentionType)=>{
  expect(applyTerminalState(session,pane({programStatus:report({state,kind})}))).toMatchObject({runtimeState,turnStateSource:"program-status",programStatus:{state}});
  const result=applyTerminalState(session,pane({programStatus:report({state,kind})}));
  expect(result.attentionType).toBe(attentionType);expect(result.pendingTool).toBeUndefined();expect(result.hookState).toBeUndefined();
 });
 it("keeps hookless agents unknown without reports and drops stale evidence on the next snapshot",()=>{
  expect(applyTerminalState(session,pane()).runtimeState).toBe("unknown");
  const reported=applyTerminalState(session,pane({programStatus:report()}));
  expect(applyTerminalState(reported,pane())).toMatchObject({runtimeState:"unknown"});
  expect(applyTerminalState(reported,pane()).programStatus).toBeUndefined();
 });
 it("lets hooks speak first, carries message/progress as a facet, and takes back ownership on the next hook",()=>{
  const hooked={...session,agentType:"claude"};
  const base=pane({currentCommand:"claude",agent:"claude",state:"working",event:"PreToolUse",seq:7,updatedAt:1,programStatus:report({app:"claude",state:"blocked",kind:"question",message:"Question",progress:40})});
  const before=applyTerminalState(hooked,base,10000);
  expect(before).toMatchObject({runtimeState:"working",turnStateSource:"hook",programStatus:{message:"Question",progress:40}});
  expect(applyTerminalState(hooked,base,130000)).toMatchObject({runtimeState:"waiting",turnStateSource:"program-status",attentionType:"question"});
  expect(applyTerminalState(hooked,{...base,seq:8,updatedAt:130},130001)).toMatchObject({runtimeState:"working",turnStateSource:"hook"});
 });
 it("yields immediately when hooks cannot run, including a retained old hook state",()=>{
  expect(applyTerminalState({...session,agentType:"codex"},pane({currentCommand:"codex",agent:"codex",state:"working",updatedAt:130,seq:7,hooksUsable:false,programStatus:report({app:"codex",state:"done"})}),130001)).toMatchObject({runtimeState:"completed",turnStateSource:"program-status"});
 });
 it("does not revive old working evidence after Stop, or let a late approval reopen a settled turn",()=>{
  const base=pane({currentCommand:"claude",agent:"claude",state:"idle",event:"Stop",updatedAt:5,seq:2});
  expect(applyTerminalState({...session,agentType:"claude"},{...base,programStatus:report({app:"claude",workingSince:2000})},200000)).toMatchObject({runtimeState:"idle",turnStateSource:"hook"});
  expect(applyTerminalState({...session,agentType:"claude"},{...base,programStatus:report({app:"claude",state:"blocked",kind:"permission",workingSince:2000})},200000)).toMatchObject({runtimeState:"idle",turnStateSource:"hook"});
 });
});

it("does not reuse an older report after a new hook, including within the same clock second",()=>{
 const value={...session,agentType:"codex"};
 const current=pane({currentCommand:"codex",agent:"codex",state:"working",event:"PreToolUse",seq:8,updatedAt:1,programStatus:report({app:"codex",state:"done",hookSeq:7})});
 expect(applyTerminalState(value,current,500000)).toMatchObject({runtimeState:"working",turnStateSource:"hook"});
});

it("does not let old root done reclaim a newer working hook after two minutes of child reports", () => {
  let now = 1000, hookSeq = 3;
  const feed = new ProgramStatusFeed(() => {}, () => now, () => hookSeq);
  feed.process("\x1b]7501;state=done:app=codex\x07");
  hookSeq = 4;
  now = 200_000;
  feed.process("\x1b]7501;state=working:id=child\x07");
  const current = pane({ currentCommand: "codex", agent: "codex", state: "working", event: "UserPromptSubmit",
    seq: 4, updatedAt: 2, programStatus: feed.snapshot() });
  expect(applyTerminalState({ ...session, agentType: "codex" }, current, now)).toMatchObject({ runtimeState: "working", turnStateSource: "hook" });
});

it("measures remote hook silence on the daemon clock despite Mac clock skew",()=>{
 const value={...session,agentType:"codex"};
 const current=pane({currentCommand:"codex",agent:"codex",state:"working",event:"PreToolUse",seq:7,updatedAt:1,observedAtMs:10000,programStatus:report({app:"codex",state:"done",observedAt:2000})});
 expect(applyTerminalState(value,current)).toMatchObject({runtimeState:"working",turnStateSource:"hook"});
 expect(applyTerminalState(value,{...current,observedAtMs:130000})).toMatchObject({runtimeState:"completed",turnStateSource:"program-status"});
});

it.each(["permission", "question"] as const)("honors Antigravity OSC %s immediately over a working hook", (kind) => {
  const current = pane({ currentCommand: "agy", agent: "antigravity", state: "working", event: "PreInvocation", seq: 7, updatedAt: 10,
    programStatus: report({ app: "antigravity", state: "blocked", kind, observedAt: 10_100, hookSeq: 7 }) });
  expect(applyTerminalState({ ...session, agentType: "antigravity" }, current, 10_100))
    .toMatchObject({ runtimeState: "waiting", attentionType: kind, turnStateSource: "program-status" });
});

it.each([10, 10.3, 10.999])("starts Step 2 despite a same-second or delayed Stop at %s seconds", (updatedAt) => {
  const current = pane({ currentCommand: "agy", agent: "antigravity", state: "idle", event: "Stop", seq: 8, updatedAt,
    programStatus: report({ app: "antigravity", state: "working", workingSince: 10_100, stateSince: 10_100, observedAt: 10_100, hookSeq: 7 }) });
  expect(applyTerminalState({ ...session, agentType: "antigravity" }, current, 11_000))
    .toMatchObject({ runtimeState: "working", turnStateSource: "program-status" });
  expect(applyTerminalState({ ...session, agentType: "antigravity" }, { ...current, programStatus: report({ app: "antigravity", workingSince: 1_000, hookSeq: 7 }) }, 200_000))
    .toMatchObject({ runtimeState: "idle", turnStateSource: "hook" });
});
