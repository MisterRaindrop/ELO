import type { AppSnapshot, HostRecord } from "../../shared/contracts";
import type { PaneHookState } from "../../shared/hook-contracts";
import { PYTHON_MOSHI_HOME } from "../../shared/moshi-paths";
import type { AgentTerminal } from "../executions/AgentTerminal";
import type { RemoteCommandRunner } from "../remote";
import { sessionBackendId, sessionTarget } from "../sessions/session-backend";

export interface PluginAgentSession {
  hostId: string;
  moshiSessionId?: string;
  agent: "claude" | "codex";
  agentSessionId?: string;
  cwd?: string;
  title?: string;
  transcriptPath?: string;
  state?: string;
  updatedAt: number;
}

/**
 * The record each Moshi hook keeps for a terminal (`~/.moshi/state/<key>.transcript.json`, the
 * same file agent-transcript-reader.ts reads): which Agent, its session id and transcript path.
 * Read for many terminals in one call; a record of an earlier process in that terminal is skipped.
 */
export const READ_HOOK_TRANSCRIPTS = String.raw`
import os,sys,json,re
result={}
for arg in sys.argv[1:]:
    key,_,pid=arg.partition(":")
    if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_-]{0,79}",key): continue
    try:
        with open(${PYTHON_MOSHI_HOME}+"/state/"+key+".transcript.json","rb") as f: meta=json.loads(f.read(131072).decode("utf-8","replace"))
    except (OSError,ValueError): continue
    if not isinstance(meta,dict) or str(meta.get("panePid"))!=pid: continue
    payload=meta.get("payload") or {}
    sid=payload.get("session_id") or payload.get("thread_id")
    path=payload.get("transcript_path")
    result[key]={"agent":meta.get("agent"),"sid":sid if isinstance(sid,str) else None,"path":path if isinstance(path,str) else None}
sys.stdout.write(json.dumps(result))
`;

export interface PluginAgentSessionDeps {
  snapshot(): AppSnapshot;
  terminal: Pick<AgentTerminal, "panes" | "resolveTarget" | "stateKey">;
  /** Runs on the host (over ssh, or here for this Mac's daemon sessions). */
  runner: RemoteCommandRunner;
}

const SID = /^[A-Za-z0-9_-]{8,160}$/u;

/**
 * `agents.listSessions`: the Claude Code and Codex terminals Moshi knows about on the connected
 * hosts, from the hook state it already polls, with the transcript each hook recorded. Terminals the
 * user has not added to Moshi still count (no `moshiSessionId` then). Hosts that are not connected
 * are skipped, never dialed.
 */
export async function listPluginAgentSessions(deps: PluginAgentSessionDeps, request: { hostId?: string; sinceMs?: number }): Promise<PluginAgentSession[]> {
  const hosts = deps.snapshot().hosts.filter((entry) =>
    (!request.hostId || entry.host.id === request.hostId) && (entry.runtimeState === "online" || entry.runtimeState === "syncing"));
  const perHost = await Promise.all(hosts.map((entry) => sessionsOnHost(deps, entry.host, entry.sessions).catch(() => [] as PluginAgentSession[])));
  return perHost.flat()
    .filter((session) => request.sinceMs === undefined || session.updatedAt >= request.sinceMs)
    .sort((left, right) => right.updatedAt - left.updatedAt);
}

async function sessionsOnHost(deps: PluginAgentSessionDeps, host: HostRecord, sessions: AppSnapshot["hosts"][number]["sessions"]): Promise<PluginAgentSession[]> {
  const panes = (await deps.terminal.panes(host)).filter((pane): pane is PaneHookState & { agent: "claude" | "codex" } =>
    (pane.agent === "claude" || pane.agent === "codex") && pane.state !== "ended");
  if (!panes.length) return [];
  const sessionOf = new Map<string, (typeof sessions)[number]>();
  for (const session of sessions) {
    const backend = sessionBackendId(session);
    const pane = backend ? deps.terminal.resolveTarget(panes, sessionTarget(session), backend) : undefined;
    if (pane && !sessionOf.has(pane.paneId)) sessionOf.set(pane.paneId, session);
  }
  const keyOf = new Map(panes.map((pane) => [pane.paneId, deps.terminal.stateKey(pane.paneId)]));
  let records: Record<string, { agent?: unknown; sid?: unknown; path?: unknown }> = {};
  const argv = panes.filter((pane) => pane.panePid).map((pane) => `${keyOf.get(pane.paneId)}:${pane.panePid}`);
  if (argv.length) {
    try {
      const output = await deps.runner.run(host, ["python3", "-c", READ_HOOK_TRANSCRIPTS, ...argv], { timeoutMs: 15_000 });
      const parsed = JSON.parse(output.stdout) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) records = parsed as typeof records;
    } catch { /* transcripts unknown; the sessions are still listed */ }
  }
  return panes.map((pane) => {
    const session = sessionOf.get(pane.paneId);
    const record = records[keyOf.get(pane.paneId)!];
    const sameAgent = record && record.agent === pane.agent;
    const updatedAt = pane.updatedAt ? pane.updatedAt * 1_000 : session?.lastActivityAt ? Date.parse(session.lastActivityAt) || Date.now() : Date.now();
    const cwd = session?.cwd ?? pane.currentPath;
    return {
      hostId: host.id,
      ...(session ? { moshiSessionId: session.id } : {}),
      agent: pane.agent,
      ...(sameAgent && typeof record.sid === "string" && SID.test(record.sid) ? { agentSessionId: record.sid } : {}),
      ...(cwd ? { cwd } : {}),
      ...(session?.displayName ? { title: session.displayName } : {}),
      ...(sameAgent && typeof record.path === "string" && record.path.startsWith("/") ? { transcriptPath: record.path } : {}),
      ...(pane.state ? { state: pane.state } : {}),
      updatedAt,
    };
  });
}
