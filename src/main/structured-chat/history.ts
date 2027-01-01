// A structured chat's earlier rows, read from the Agent's own record on its host (Claude Code's
// session JSONL, Codex's rollout) by its session or thread id. The page reading and the rows are
// the phone's chat view's (agent-transcript-reader.ts, normalizeAgentRecord); only how the record
// is found differs: by id instead of by terminal pane.
import { createHash } from "node:crypto";
import type { HostRecord } from "../../shared/contracts";
import type { ChatTurnActivity } from "../../shared/chat-turn-activity";
import { claudeFileEdits, codexFileEdits, TurnActivityCollector } from "./turn-activity";
import type { ChatEvent, StructuredChatAgent } from "../../shared/structured-chat";
import { readAgentTranscript } from "../mobile/agent-transcript-reader";
import { AGENT_CHAT_TAIL_BYTES, normalizeAgentRecord } from "../mobile/mobile-session-chat";
import type { RemoteCommandRunner } from "../remote";

/**
 * The part of the phone's reader that reads a page once the record's path is known (from its
 * `if not path:` search on). Taken from that script so both read records the same way; a test
 * runs the composed script with python3, so a change there that breaks this one is caught.
 */
const PAGE_READER_START = "\nif not path:\n";
function pageReader(): string {
  const at = readAgentTranscript.indexOf(PAGE_READER_START);
  if (at === -1) throw new Error("agent-transcript-reader.ts no longer has the page reader this chat reuses");
  return readAgentTranscript.slice(at);
}

/**
 * `python3 -I -B -c <this> <agent> <session id> <cwd> <cursor> [<path>]` on the host. The path, when
 * given, is where 对话搜索 found the record: taken only for a Codex conversation, only inside Codex's
 * sessions or archived_sessions and only when the file is named for the thread (a reverted thread's
 * newer rollout and archived ones are what the lookup by id does not find).
 */
export const readStructuredChatRecord = String.raw`
import os,sys,json,re,hashlib,stat,glob,subprocess,time,calendar
agent,sid,cwd,cursor=sys.argv[1:5]
hint=sys.argv[5] if len(sys.argv)>5 else ""
def out(value):
    text=json.dumps(value,ensure_ascii=False)
    try: data=text.encode("utf-8","surrogateescape")
    except UnicodeEncodeError: data=text.encode("utf-8","replace")
    sys.stdout.buffer.write(data+b"\n"); sys.stdout.flush()
def fail(message):
    out({"available":False,"reason":message});sys.exit(0)
SID=r"[a-zA-Z0-9_-]{8,160}"
if agent not in ("claude","codex") or not re.fullmatch(SID,sid): fail("对话标识无效")
CONTAINER=None; found=None; by_process=False
def host_path(path): return os.path.realpath(path)
root=os.path.realpath(os.path.join(os.environ.get("CLAUDE_CONFIG_DIR",os.path.expanduser("~/.claude")),"projects") if agent=="claude" else os.path.join(os.environ.get("CODEX_HOME",os.path.expanduser("~/.codex")),"sessions"))
path=None
if agent=="claude" and cwd.startswith("/"):
    # Claude Code keeps a session under a directory named after its (resolved) working directory.
    real=os.path.realpath(cwd)
    name="".join(c if ("a"<=c<="z" or "A"<=c<="Z" or "0"<=c<="9") else ("--" if ord(c)>0xFFFF else "-") for c in real)
    folder=glob.escape(name) if len(name)<=200 else glob.escape(name[:200])+"-*"
    hits=glob.glob(os.path.join(glob.escape(root),folder,sid+".jsonl"))
    if len(hits)==1: path=hits[0]
if agent=="codex" and hint.startswith("/"):
    # The file 对话搜索 found: in Codex's sessions (a reverted thread goes on in a newer
    # rollout-<time>-<id>_<rollout id>.jsonl beside the first, which the lookup by id below misses) or
    # archived beside them. Only a file there named for this id.
    codex_home=os.environ.get("CODEX_HOME",os.path.expanduser("~/.codex"))
    real=os.path.realpath(hint)
    named=re.fullmatch(r"rollout-.+-"+re.escape(sid)+r"(?:_[0-9A-Za-z-]+)?\.jsonl",os.path.basename(real))
    for place in ("sessions","archived_sessions"):
        top=os.path.realpath(os.path.join(codex_home,place))
        if named and real.startswith(top+os.sep) and os.path.isfile(real):
            root=top; path=real; break
if agent=="codex" and not path and re.fullmatch(r"[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-7[0-9a-fA-F]{3}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}",sid):
    # A v7 thread id carries its creation time: the rollout is under that day (local time), or next to it.
    created=int(sid.replace("-","")[:12],16)/1000.0
    for shift in (0,-86400,86400):
        day=time.localtime(created+shift)
        hits=glob.glob(os.path.join(glob.escape(root),"%04d"%day.tm_year,"%02d"%day.tm_mon,"%02d"%day.tm_mday,"rollout-*-"+sid+".jsonl"))
        if len(hits)==1: path=hits[0]; break
` + pageReader();

export interface HistoryPage {
  events: ChatEvent[];
  /** Where each event's record begins in the file. */
  offsets: number[];
  /** The page before this one, when the record goes back further. */
  earlier?: { identity: string; start: number };
  model?: string;
}

type Record_ = Record<string, unknown>;
/** What Codex records as user messages but the user never typed: its context and instructions. */
const CODEX_INJECTED = /^\s*(?:<environment_context>|<user_instructions>|<permissions instructions>|# AGENTS\.md instructions for )/u;
const object = (value: unknown): Record_ => value && typeof value === "object" && !Array.isArray(value) ? value as Record_ : {};

/**
 * The newest part of the chat's record, or the part before `before` (an earlier page's start and
 * identity). Throws a user-facing Error when the record cannot be read.
 */
export async function readHistoryPage(
  runner: RemoteCommandRunner,
  host: HostRecord,
  chat: { agent: StructuredChatAgent; agentSessionId: string; cwd: string; path?: string },
  before?: { identity: string; start: number },
  env?: Readonly<Record<string, string>>,
  readActivities?: (anchors: string[]) => Promise<Map<string, ChatTurnActivity>>,
): Promise<HistoryPage> {
  // Only Claude Code and Codex store local JSONL/rollout files Moshi reads directly; ACP agents
  // replay their history through ACP `session/load` when reconnected.
  if (chat.agent !== "claude" && chat.agent !== "codex") {
    return { events: [], offsets: [] };
  }
  const cursor = JSON.stringify({ tail: AGENT_CHAT_TAIL_BYTES, ...(before ? { end: before.start, identity: before.identity } : {}) });
  const homeEnvKey = chat.agent === "claude" ? "CLAUDE_CONFIG_DIR" : "CODEX_HOME";
  const homeOverride = env?.[homeEnvKey];
  const envPrefix = typeof homeOverride === "string" && homeOverride.trim() && !/[\0\r\n]/u.test(homeOverride)
    ? ["env", `${homeEnvKey}=${homeOverride}`]
    : [];
  let output: string;
  try {
    // -I -B: nothing in the directory it runs from is imported, and no bytecode is written.
    output = (await runner.run(host, [...envPrefix, "python3", "-I", "-B", "-c", readStructuredChatRecord, chat.agent, chat.agentSessionId, chat.cwd, cursor, ...(chat.path ? [chat.path] : [])], { timeoutMs: 20_000 })).stdout;
  } catch (error) {
    throw new Error(`读不到 Agent 的记录：${error instanceof Error ? error.message : String(error)}`);
  }
  let page: Record_;
  try {
    page = object(JSON.parse(output));
  } catch {
    throw new Error("读不到 Agent 的记录：主机返回的内容无法解析（需要 python3）");
  }
  if (page.available !== true) throw new Error(typeof page.reason === "string" && page.reason ? page.reason : "读不到 Agent 的记录");
  const identity = typeof page.identity === "string" ? page.identity : "";
  // The record was replaced since the page before was read: this page is from its end, and
  // would repeat what is shown. Nothing earlier can be told apart.
  if (before && page.restarted === true) return { events: [], offsets: [] };
  const events: ChatEvent[] = [];
  const offsets: number[] = [];
  let model: string | undefined;
  const anchors = new Map<string, { index: number; offset: number; activity?: ChatTurnActivity }>();
  const claudeTools = new Map<string, { name: unknown; command: unknown }>();
  let collector = new TurnActivityCollector();
  let codexTurn: string | undefined;
  for (const row of Array.isArray(page.records) ? page.records : []) {
    const entry = object(row);
    const record = object(entry.value);
    const recordSession = record.sessionId ?? (record.type === "session_meta" ? object(record.payload).id : undefined);
    // Resumed or forked Claude Code transcripts keep records across sessionIds in the same file.
    if (chat.agent !== "claude" && recordSession !== undefined && recordSession !== page.agentSessionID) continue;
    // Claude Code's own bookkeeping (command caveats, hook context) is not part of the conversation.
    if (record.isMeta === true) continue;
    const offset = typeof entry.offset === "number" ? entry.offset : 0;
    const stableID = createHash("sha256").update(`${identity}:${offset}`).digest("hex").slice(0, 24);
    const at = typeof record.timestamp === "string" ? record.timestamp : undefined;
    const payload = object(record.payload);
    const message = object(record.message);
    if (chat.agent === "claude") {
      if (record.isSidechain === true || record.isCompactSummary === true) continue;
    }
    if (chat.agent === "codex") {
      if ((record.type === "turn_context" || (record.type === "event_msg" && payload.type === "task_started")) && typeof payload.turn_id === "string" && codexTurn !== payload.turn_id) {
        codexTurn = payload.turn_id;
        collector = new TurnActivityCollector();
      }
      if (record.type === "event_msg" && payload.type === "patch_apply_end" && payload.success === true && typeof payload.call_id === "string") {
        const changes = Object.entries(object(payload.changes)).map(([path, raw]) => {
          const change = object(raw);
          return { path, kind: { type: change.type, move_path: change.move_path }, diff: change.unified_diff ?? change.content };
        });
        if ((codexTurn || typeof payload.turn_id === "string") && (typeof payload.turn_id !== "string" || !codexTurn || codexTurn === payload.turn_id)) {
          if (typeof payload.turn_id === "string") codexTurn = payload.turn_id;
          collector.files(payload.call_id, codexFileEdits(chat.cwd, changes));
        }
      }
    } else {
      const blocks = Array.isArray(message.content) ? message.content.map(object) : [];
      if (record.type === "user" && (typeof message.content === "string" || blocks.some(block => block.type === "text"))) {
        collector = new TurnActivityCollector();
        claudeTools.clear();
      }
      for (const block of blocks) {
        if (record.type === "assistant" && block.type === "tool_use" && typeof block.id === "string") {
          claudeTools.set(block.id, { name: block.name, command: object(block.input).command });
        }
        if (record.type === "user" && block.type === "tool_result" && typeof block.tool_use_id === "string") {
          const tool = claudeTools.get(block.tool_use_id);
          claudeTools.delete(block.tool_use_id);
          if (tool?.name === "Bash") collector.shell(tool.command, block.content, block.is_error !== true);
          if (tool && ["Edit", "Write", "MultiEdit"].includes(String(tool.name)) && block.is_error !== true && blocks.filter(part => part.type === "tool_result").length === 1) {
            collector.files(block.tool_use_id, claudeFileEdits(chat.cwd, record.toolUseResult ?? record.tool_use_result));
          }
        }
      }
    }
    for (const event of normalizeAgentRecord(chat.agent, record, stableID)) {
      if (event.kind === "metadata") {
        model = event.model ?? model;
        continue;
      }
      if (chat.agent === "codex" && event.kind === "user" && CODEX_INJECTED.test(event.text)) continue;
      events.push({ ...event, kind: event.kind, ...(at ? { at } : {}) } as ChatEvent);
      offsets.push(offset);
    }
    let anchor: string | undefined;
    let completed = false;
    if (chat.agent === "claude" && record.type === "assistant") {
      const id = message.id ?? record.uuid;
      if (typeof id === "string") anchor = `claude:${id}`;
      completed = message.stop_reason === "end_turn";
    }
    if (chat.agent === "codex") {
      completed = record.type === "event_msg" && (payload.type === "task_complete" || payload.type === "turn_complete");
      const finalReply = record.type === "response_item" && payload.role === "assistant" && payload.phase === "final_answer";
      const id = typeof payload.turn_id === "string" ? payload.turn_id : codexTurn;
      if (id && (completed || finalReply)) anchor = `codex:${id}`;
    }
    if (anchor && readActivities) {
      const matchesTurn = chat.agent === "claude" || (codexTurn && anchor === `codex:${codexTurn}`);
      const activity = completed && matchesTurn ? collector.snapshot() : undefined;
      anchors.set(anchor, { index: events.length, offset, ...(activity ? { activity } : {}) });
    }
    if (completed) {
      collector = new TurnActivityCollector();
      codexTurn = undefined;
    }
  }
  const saved = await readActivities?.([...anchors.keys()]);
  // Insert from the back so every index still points below the provider's original reply.
  for (const [anchor, mark] of [...anchors].sort((a, b) => b[1].index - a[1].index)) {
    const activity = saved?.get(anchor) ?? mark.activity;
    if (!activity) continue;
    events.splice(mark.index, 0, { id: `turn-activity:${anchor}`, kind: "notice", text: "", turnActivity: activity });
    offsets.splice(mark.index, 0, mark.offset);
  }
  const start = typeof page.start === "number" ? page.start : 0;
  return {
    events,
    offsets,
    ...(start > 0 && identity ? { earlier: { identity, start } } : {}),
    ...(model ? { model } : {}),
  };
}
