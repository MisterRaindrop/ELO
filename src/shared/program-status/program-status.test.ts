import { describe, expect, it } from "vitest";
import { parseProgramStatusBody, PROGRAM_STATUS_QUERY_REPLY } from "./protocol";
import { createProgramStatusOscScanner } from "./osc-scanner";
import { ProgramStatusRecordSet } from "./records";
import { ProgramStatusFeed, programStatusHookYieldEndsAt, type HookObservation } from "./state";

const osc = (body: string, end = "\x1b\\") => `\x1b]7501;${body}${end}`;
describe("Program Status Protocol", () => {
  it("validates states, blocked kinds, base64 UTF-8 text, limits and malformed ids", () => {
    expect(parseProgramStatusBody("state=blocked:kind=auth:app=pi:msg=SGVsbG8=:progress=87")).toEqual({ type: "report", report: { id: null, state: "blocked", kind: "auth", app: "pi", msg: "Hello", progress: 87 } });
    for (const body of ["state=no", "state=working:id=a//b", "state=working:msg=AA==", "state=working:msg=/w==", `state=working:msg=${"a".repeat(2800)}`, `state=working:${"x".repeat(4100)}`]) expect(parseProgramStatusBody(body), body.slice(0,80)).toBeNull();
    expect(parseProgramStatusBody("state=done:progress=100:kind=permission")).toEqual({ type: "report", report: { id: null, state: "done" } });
    expect(parseProgramStatusBody("state=working:progress=101")?.type).toBe("report");
  });
  it("scans every possible chunk split, BEL/ST, query, prompt, reset and cancellation", () => {
    const wire = osc("?") + osc("state=working:app=claude-code", "\x07") + "\x1b]133;A\x07\x1bc";
    const whole = createProgramStatusOscScanner()(wire).map(({ offset: _, ...event }) => event);
    for (let at=0; at<=wire.length; at++) {
      const scan = createProgramStatusOscScanner();
      expect([...scan(wire.slice(0,at)), ...scan(wire.slice(at))].map(({ offset: _, ...event }) => event)).toEqual(whole);
    }
    expect(createProgramStatusOscScanner()(osc("state=working", "\x18"))).toEqual([]);
    expect(createProgramStatusOscScanner()(osc(`state=working:${"a".repeat(5000)}`))).toEqual([]);
  });
  it("replaces records, inherits apps, bounds children and clears subtrees", () => {
    const records = new ProgramStatusRecordSet();
    records.apply({ id:null, state:"working", app:"pi" });
    records.apply({ id:"a", state:"working", msg:"old" });
    records.apply({ id:"a/b", state:"done" });
    expect(records.descendants()[0].app).toBe("pi");
    records.apply({ id:"a", state:"idle" });
    expect(records.descendants()[1].msg).toBeUndefined();
    records.apply({ id:"a", state:"clear" });
    expect(records.descendants()).toEqual([]);
    for(let n=0;n<300;n++) records.apply({id:String(n),state:"working"});
    expect(records.descendants().length).toBeLessThanOrEqual(256);
    records.endProgram(); expect(records.root()).toBeUndefined();
  });
  it("answers only live probes from the owner, keeps reports as facets, and ends activity at the prompt", () => {
    let now=1000; const replies: string[]=[];
    const feed = new ProgramStatusFeed((reply) => replies.push(reply),()=>now);
    feed.process(osc("?")); expect(replies).toEqual([PROGRAM_STATUS_QUERY_REPLY]);
    feed.process(osc("state=working:app=claude-code:msg=SGVsbG8=:progress=10"));
    expect(feed.snapshot()).toMatchObject({ active:true, app:"claude", state:"working", message:"Hello", progress:10, workingSince:1000 });
    const seq=feed.snapshot()!.seq;
    now++; feed.process(osc("state=working:app=claude-code:progress=20"));
    expect(feed.snapshot()!.seq).toBe(seq);
    feed.process(osc("state=done:app=claude-code"));
    feed.process("\x1b]133;A\x07"); expect(feed.snapshot()).toMatchObject({ active:false, state:"done" });
    feed.process("\x1bc"); expect(feed.snapshot()).toBeUndefined();
  });
});

describe("hooks take precedence over program status", () => {
  const hook = (state: HookObservation["state"], at=1000, agent="claude"): HookObservation => ({state,at,agent});
  it.each([
    [undefined, "working", undefined, undefined],
    [hook("working"), "working", 2000, Infinity],
    [hook("working"), "done", 500, 13000],
    [hook("done"), "blocked", 2000, 13000],
    [hook("done"), "working", 500, undefined],
    [hook("done"), "working", 2000, undefined],
    [hook("done"), "waiting", 500, undefined],
    [hook("done"), "waiting", 2000, undefined],
    [hook("waiting"), "working", 500, Infinity],
    [hook("waiting"), "working", 2000, 13000],
    [hook("working"), "waiting", 500, 13000],
  ] as const)("yields %#", (previous, state, since, expected) => {
    expect(programStatusHookYieldEndsAt(previous, {state,agent:"claude"}, since)).toBe(expected);
  });
  it("allows a different agent after a settled turn", () => {
    expect(programStatusHookYieldEndsAt(hook("done"), {state:"working",agent:"pi"},2000)).toBeUndefined();
  });
});

it("does not mint a second completion on prompt return, and keeps child records as a bounded facet",()=>{
  let now=1000;const feed=new ProgramStatusFeed(()=>{},()=>now);
  feed.process(osc("state=working:app=pi"));feed.process(osc("state=working:id=child"));
  expect(feed.snapshot()?.children).toMatchObject([{id:"child",app:"pi",state:"working"}]);
  now=2000;feed.process(osc("state=done:app=pi"));const stamp=feed.snapshot()!.stateSince;const seq=feed.snapshot()!.seq;
  now=3000;feed.process("\x1b]133;A\x07");
  expect(feed.snapshot()).toMatchObject({active:false,state:"done",seq,stateSince:stamp});
});

it("does not redate a retained result or claim a later hook on prompt return",()=>{
 let now=1000;let hookSeq=3;const feed=new ProgramStatusFeed(()=>{},()=>now,()=>hookSeq);
 feed.process(osc("state=done:app=codex"));
 now=2000;hookSeq=4;feed.process("\x1b]133;A\x07");
 expect(feed.snapshot()).toMatchObject({observedAt:1000,hookSeq:3,active:false});
});

it("keeps root freshness and hook ownership unchanged when only children report or clear", () => {
  let now = 1000;
  let hookSeq = 3;
  const feed = new ProgramStatusFeed(() => {}, () => now, () => hookSeq);
  feed.process(osc("state=done:app=codex"));
  const root = feed.snapshot()!;
  now = 200_000; hookSeq = 4;
  feed.process(osc("state=working:id=child"));
  expect(feed.snapshot()).toMatchObject({ observedAt: root.observedAt, hookSeq: 3, stateSince: root.stateSince, seq: root.seq,
    children: [{ id: "child", state: "working" }] });
  feed.process(osc("state=clear:id=child"));
  expect(feed.snapshot()).toMatchObject({ observedAt: root.observedAt, hookSeq: 3 });
});

it("clears retained results at every split of a command-start mark before a same-app rerun reports", () => {
  const mark = "\x1b]133;C;command=pi\x1b\\";
  for (let split = 0; split <= mark.length; split++) {
    const feed = new ProgramStatusFeed(() => {}, () => 1000);
    feed.process(osc("state=done:app=pi"));
    feed.process("\x1b]133;A\x07");
    feed.process(mark.slice(0, split)); feed.process(mark.slice(split));
    expect(feed.snapshot(), `split ${split}`).toBeUndefined();
    feed.process(osc("state=working:id=child"));
    expect(feed.snapshot()).toBeUndefined();
    feed.process(osc("state=working:app=pi"));
    expect(feed.snapshot()).toMatchObject({ active: true, state: "working" });
  }
});

it("forgets working evidence when the program clears its root record",()=>{
 const feed=new ProgramStatusFeed(()=>{},()=>2000);
 feed.process(osc("state=working:app=codex"));feed.process(osc("state=clear"));
 feed.process(osc("state=blocked:kind=permission:app=codex"));
 expect(feed.snapshot()?.workingSince).toBeUndefined();
});

it("honors Antigravity approvals and new work even when Stop delivery lags the OSC turn", () => {
  expect(programStatusHookYieldEndsAt({ state: "working", agent: "antigravity", at: 10_000 }, { state: "waiting", agent: "antigravity" }, 9_000)).toBeUndefined();
  expect(programStatusHookYieldEndsAt({ state: "done", agent: "antigravity", at: 10_300 }, { state: "working", agent: "antigravity" }, 10_000)).toBeUndefined();
  expect(programStatusHookYieldEndsAt({ state: "done", agent: "claude", at: 10_000 }, { state: "working", agent: "claude" }, 1_000)).toBe(Infinity);
});
