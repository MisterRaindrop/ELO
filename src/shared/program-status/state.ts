// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
// Moshi's projection and live facets, without Orca's unrelated provider/subagent machinery.
import { createProgramStatusOscScanner } from "./osc-scanner";
import { PROGRAM_STATUS_QUERY_REPLY } from "./protocol";
import { ProgramStatusRecordSet, type ProgramStatusRecord } from "./records";
import { programStatusFacetFromRecord, type ProgramStatusFacet } from "./facet";

export interface ProgramStatusSnapshot extends ProgramStatusFacet {
  /** Hook sequence when the root report was read. */
  hookSeq?: number;
  app?: string;
  active: boolean;
  seq: number;
  stateSince: number;
  workingSince?: number;
  children?: ProgramStatusRecord[];
}
export type ReportedTurnState = "working" | "waiting" | "blocked" | "done";
export interface HookObservation { state: ReportedTurnState; at: number; agent?: string }
export const HOOK_SILENCE_BEFORE_PROGRAM_STATUS_FALLBACK_MS = 12_000;

/** Stop hooks may be delivered asynchronously after a new synchronous OSC turn starts. */
export const HOOK_DELIVERY_SLACK_MS = 1_000;

export function startsTurnAfterStop(previous: HookObservation, state: ReportedTurnState, workingSince?: number): boolean {
  return previous.state === "done" && (state === "working" || state === "waiting")
    && workingSince !== undefined && workingSince >= previous.at - HOOK_DELIVERY_SLACK_MS;
}

/** Hooks own events they support; explicit new turns and unsupported approvals can speak now. */
export function programStatusHookYieldEndsAt(previous: HookObservation | undefined, next: { state: ReportedTurnState; agent?: string }, workingSince?: number): number | undefined {
  if (!previous) return undefined;
  const sameAgent = next.agent === undefined || next.agent === previous.agent;
  if (!sameAgent && previous.state === "done") return undefined;
  if (previous.agent === "antigravity" && next.state === "waiting") return undefined;
  if (next.state === previous.state) return Infinity;
  if (previous.state === "done" && (next.state === "waiting" || next.state === "working")) {
    return startsTurnAfterStop(previous, next.state, workingSince) ? undefined : Infinity;
  }
  if ((previous.state === "waiting" || previous.state === "blocked") && next.state === "working" && workingSince !== undefined && workingSince <= previous.at) return Infinity;
  return previous.at + HOOK_SILENCE_BEFORE_PROGRAM_STATUS_FALLBACK_MS;
}

export function reportedTurnState(report: Pick<ProgramStatusSnapshot, "state" | "kind">): ReportedTurnState {
  if (report.state === "working") return "working";
  if (report.state === "blocked") return report.kind === "permission" || report.kind === "question" ? "waiting" : "blocked";
  return "done";
}

const APP_IDS: Record<string, string> = { "claude-code": "claude", "grok-build": "grok", "kimi-code": "kimi", "kiro-cli": "kiro" };
const appId = (value: string | undefined): string | undefined => value && Object.hasOwn(APP_IDS, value) ? APP_IDS[value] : value;

/** One live PTY only. Restored history never enters this scanner or answers a probe. */
export class ProgramStatusFeed {
  private readonly scan = createProgramStatusOscScanner();
  private readonly records = new ProgramStatusRecordSet();
  private current?: ProgramStatusSnapshot;
  private seq = 0;
  private workingSince?: number;
  private active = false;

  constructor(private readonly emitReply: (reply: string) => void, private readonly now: () => number = Date.now, private readonly hookSeq?: () => number) {}

  process(data: string): void {
    for (const event of this.scan(data)) {
      if (event.type === "query") { this.emitReply(PROGRAM_STATUS_QUERY_REPLY); continue; }
      if (event.type === "full-reset" || event.type === "command-start") { this.records.reset(); this.active = false; this.workingSince = undefined; }
      else if (event.type === "prompt-start") { this.records.endProgram(); this.active = false; this.workingSince = undefined; }
      else {
        this.records.apply(event.report);
        if (event.report.id === null) this.active = event.report.state !== "clear";
      }
      const root = this.records.root();
      if (!root) { this.current = undefined; this.workingSince = undefined; continue; }
      const at = this.now();
      // Child rosters decorate the root; they cannot renew its evidence or claim a later hook.
      const rootReport = event.type === "report" && event.report.id === null;
      const observedAt = rootReport ? at : this.current?.observedAt ?? at;
      const observedHookSeq = rootReport ? this.hookSeq?.() : this.current?.hookSeq;
      const app = appId(root.app);
      const transition = !this.current || root.state !== this.current.state || root.kind !== this.current.kind || app !== this.current.app || (this.active && !this.current.active);
      if (root.state === "working" && transition && this.active) this.workingSince = at;
      if (transition) this.seq += 1;
      this.current = {
        ...programStatusFacetFromRecord(root, observedAt), active: this.active, seq: this.seq,
        ...(observedHookSeq !== undefined ? { hookSeq: observedHookSeq } : {}),
        stateSince: transition ? at : this.current!.stateSince,
        ...(app ? { app } : {}),
        ...(this.workingSince !== undefined ? { workingSince: this.workingSince } : {}),
        ...(this.records.descendants().length ? { children: this.records.descendants() } : {}),
      };
    }
  }

  snapshot(): ProgramStatusSnapshot | undefined { return this.current; }
  end(): void { this.current = undefined; this.records.reset(); this.active = false; this.workingSince = undefined; }
}
