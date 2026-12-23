import { describe, expect, it } from "vitest";
import type { SessionRecord } from "../../../shared/contracts";
import { withoutGuessedTurnState } from "../../../shared/session-turn-state";
import { agentNotificationEvent } from "../../../shared/activity";
import { buildNeedsYou } from "../../../shared/needs-you";
import { sessionActivityState } from "./activity-threads";
import { runtimeLabel } from "../session/SessionHub";
import { programStatusTooltip } from "../../../shared/program-status/presentation";

const session=(extra:Partial<SessionRecord>={}):SessionRecord=>({id:"s",hostId:"h",provider:"moshi",remoteSessionId:"work",agentType:"pi",runtimeState:"waiting",turnStateSource:"program-status",programStatus:{state:"blocked",kind:"auth",active:true,seq:2,stateSince:1000,observedAt:1000,app:"pi"},...extra});
const sources={executions:[],approvals:[],bots:[],items:[],now:0};
describe("reported hookless agent surfaces",()=>{
 it("uses reports in sidebar, Activity and needs-you while keeping absent reports unknown",()=>{
  const value=session();
  expect(withoutGuessedTurnState(value).runtimeState).toBe("waiting");
  expect(runtimeLabel(value,"zh-CN",true)).toBe("等登录");
  expect(runtimeLabel(value,"en",true)).toBe("Sign-in");
  expect(sessionActivityState(value,new Set())).toMatchObject({status:"waiting"});
  expect(buildNeedsYou({...sources,sessions:[value]})).toMatchObject([{kind:"session",detail:"需要登录"}]);
  expect(agentNotificationEvent(value)).toMatchObject({kind:"needs-input"});
  const unknown=session({programStatus:undefined,turnStateSource:undefined});
  expect(withoutGuessedTurnState(unknown).runtimeState).toBe("unknown");
  expect(runtimeLabel(unknown,"zh-CN",true)).toBe("状态未知");
  expect(buildNeedsYou({...sources,sessions:[unknown]})).toEqual([]);
  expect(agentNotificationEvent(unknown)).toBeUndefined();
 });
 it("names the actual source and displays progress/message only as a facet",()=>{
  const value=session({turnStateSource:"hook",runtimeState:"working",programStatus:{...session().programStatus!,message:"Sign in",progress:42}});
  expect(programStatusTooltip(value,"zh-CN")).toContain("钩子报告");
  expect(programStatusTooltip(value,"en")).toContain("42%");
  expect(programStatusTooltip(session(),"en")).toContain("OSC 7501");
 });
 it("names reported completion events without inventing a Stop hook",()=>{
  const done=session({runtimeState:"completed",programStatus:{...session().programStatus!,state:"done",kind:undefined}});
  expect(sessionActivityState(done,new Set())).toMatchObject({status:"done"});
  expect(agentNotificationEvent(done)).toMatchObject({kind:"finished"});
  expect(done.hookState).toBeUndefined();
 });
});

it("does not paint a settled hook turn with old progress or permission text",()=>{
 const value=session({turnStateSource:"hook",runtimeState:"idle",programStatus:{...session().programStatus!,kind:"permission",progress:42,message:"approve old work"}});
 expect(programStatusTooltip(value,"en")).not.toContain("42%");
 expect(programStatusTooltip(value,"en")).not.toContain("Needs approval");
 expect(programStatusTooltip(value,"en")).not.toContain("approve old work");
});
