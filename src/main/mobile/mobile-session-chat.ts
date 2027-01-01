import { createHash } from "node:crypto";
import type { ChatApprovalReceipt, ChatArtifact, ChatContextUsage, ChatInteraction, ChatSlashCommand, ChatToolStatus } from "../../shared/structured-chat";
import { formatCompactionNotice } from "../../shared/model-context-window";
import { hostConnectionKey } from "../../shared/session-keeper";
import { SessionCommandCatalog, type SessionSkillOptions } from "./agent-transcript-commands";
import { belongsToTranscript, TranscriptContextCache } from "./agent-transcript-context";
import { sessionCapabilities, type SessionCapabilities } from "../../shared/cloud-sessions";
import type { AppSnapshot, CreateSessionInput, HostRecord, SessionRecord } from "../../shared/contracts";
import {
  agentLooksIdle, agentLooksWorking, agentQuestions, approvalKeys, approveKeyFor, keysForChoice, parseAntigravityQuestions, parseChoiceMenu, permissionOptions,
  questionKeys, screenApprovalDescription, showsAnyPrompt, showsApprovalPrompt, showsChoiceMenu, submitAnswersKey, terminalAgent,
  type AgentChoiceMenu, type AgentQuestion, type AgentTerminal, type PasteResult,
} from "../executions/AgentTerminal";
import type { RemoteCommandRunner } from "../remote";
import type { CloudExecutionPolicyStore } from "../sandbox/CloudExecutionPolicyStore";
import type { CloudProjectStore } from "../sessions/CloudProjectStore";
import type { GuardTerminalAction } from "../sessions/codex-cloud-auto-reconnect";
import type { NewSessionDependencies } from "../sessions/new-session";
import { SessionBackends } from "../sessions/SessionBackends";
import { sessionBackendId, sessionTarget, type SessionBackendId } from "../sessions/session-backend";
import { mobileInteraction, terminalAnswer } from "./mobile-chat-interaction";
import { readAgentTranscript } from "./agent-transcript-reader";

/** In-process request from MobileRuntime for the dependencies already wired to this bridge. */
export const mobileHostServices = Symbol("mobile host services");
interface MobileLaunchServices {
  launchDefaults?: NewSessionDependencies["launchDefaults"];
  cloudProjects?: Pick<CloudProjectStore, "list" | "get" | "save" | "remove"> & { ensureRepoStub?: CloudProjectStore["ensureRepoStub"] };
  cloudPolicyStore?: Pick<CloudExecutionPolicyStore, "get">;
  resolveLaunchAccount?: NewSessionDependencies["resolveLaunchAccount"];
  aiProxyEnv?: NewSessionDependencies["aiProxyEnv"];
  localImageDirectory?: string;
  createInternalSession?: (host: HostRecord, input: CreateSessionInput) => Promise<SessionRecord>;
}
export interface MobileHostServices extends MobileLaunchServices {
  snapshot(): AppSnapshot;
  runner: RemoteCommandRunner;
  backends?: SessionBackends;
  registerCheckpointCapture?(capture: CheckpointCapture): void;
  readThreadTail?(value: { hostId: string; sessionId: string }): Promise<AgentChatTail>;
}
type CheckpointCapture = (input: { hostId: string; sessionId: string; directory: string; label: string }) => Promise<unknown>;

export interface AgentChatEvent {
  id: string; kind: "user" | "assistant" | "tool" | "result" | "notice" | "metadata" | "thinking";
  text: string; name?: string; callID?: string; model?: string; failed?: boolean;
  at?: string; startedAt?: number; endedAt?: number; turnId?: string;
  toolKind?: string; toolStatus?: ChatToolStatus; artifacts?: ChatArtifact[]; approvalReceipt?: ChatApprovalReceipt;
}
/** How much of the end of an Agent's record one Bot lookup reads. */
export const AGENT_CHAT_TAIL_BYTES = 512 * 1024;
// Keep a phone's first paint small. The reader can still return a single
// complete record up to AGENT_CHAT_TAIL_BYTES when it straddles this window.
const PHONE_TAIL_BYTES = 128 * 1024;
/** A page of an Agent's record read backwards; `start` is where the page begins, for the page before it. */
export type AgentChatTail =
  | { available: false; reason: string }
  | { available: true; agent: string; identity: string; start: number; byProcess?: boolean; container?: string; restarted?: boolean; events: Array<AgentChatEvent & { offset: number }> };

/**
 * The desktop chat view's read of a session: the pane's hook state, and the rows of the Agent's
 * record either from the end (`mode: "tail"`, the first read, or after the record was replaced) or
 * after the `cursor` of the read before (`mode: "forward"`). `pane: false`: no Agent in the pane now.
 */
export type TerminalChatRead =
  | { pane: false; reason: string }
  | {
      pane: true;
      /** As the hooks say; absent for an Agent found by its processes (no hooks: read only). */
      agent?: "claude" | "codex" | "antigravity";
      state: "idle" | "working" | "waiting_permission" | "unknown";
      sequence: number;
      record:
        | { available: false; reason: string }
        | {
            available: true; agent: string; identity: string; mode: "tail" | "forward";
            /** A tail read: where its page begins, for the page before it (`agent:history`). */
            start?: number;
            model?: string;
            contextUsage?: ChatContextUsage;
            /** The record was replaced since the cursor (a /clear, a new session): these rows replace the old ones. */
            reset?: boolean;
            /** Where the next read goes on. */
            cursor: string;
            /** More rows are already written after this page. */
            hasMore: boolean;
            byProcess?: boolean; container?: string;
            events: Array<AgentChatEvent & { offset: number }>;
          };
    };

/** What the Agent in a session waits on, as the chat view offers it. */
export type TerminalChatPrompt =
  | { open: false }
  | {
      open: true; kind: "permission"; id: string; agent?: "claude" | "codex" | "antigravity"; tool: string; input: string;
      /** The bottom of the screen, for a prompt only the terminal can answer. */
      screen: string;
      /** Moshi knows the keys: approve and deny can be sent from the chat. */
      canAnswer: boolean;
    }
  | { open: true; kind: "question"; id: string; agent?: "claude" | "codex" | "antigravity"; title: string; options: Array<{ id: string; label: string; selected?: boolean }>; multiple: boolean };
type RecordValue = Record<string, unknown>;
/** What `approval` tells the phone: closed, or the open request and what the phone may answer. */
export type AgentApprovalView = {
  open: boolean; permissionSeq?: number; agent?: string; tool?: string; input?: string; prompt?: string; canAnswer?: boolean;
  options?: Array<{ id: string; label: string; deny: boolean }>; questions?: AgentQuestion[];
};
/** Rich session chat prompt for mobile: covers hook approvals, working-state sheets, choice menus, and pending question tools. */
export type MobileSessionPrompt =
  | { open: false }
  | {
      open: true;
      kind: "permission" | "question";
      id: string;
      permissionSeq?: number;
      agent?: string;
      tool?: string;
      input?: string;
      title?: string;
      prompt?: string;
      screen?: string;
      canAnswer: boolean;
      multiple?: boolean;
      options?: Array<{ id: string; label: string; deny?: boolean; selected?: boolean }>;
      questions?: AgentQuestion[];
      interaction?: ChatInteraction;
    };
const PENDING_QUESTION_TOOLS = new Set(["ask_question", "AskUserQuestion", "request_user_input"]);
const object = (v: unknown): RecordValue => v && typeof v === "object" && !Array.isArray(v) ? v as RecordValue : {};
const string = (v: unknown): string => typeof v === "string" ? v : "";
function cursorFields(value: unknown): RecordValue {
  try { return object(JSON.parse(string(value))); } catch { return {}; }
}
const canonicalAgent = (v: unknown): string => v === "agy" ? "antigravity" : string(v);
/** How the host found a hookless Agent: by its processes, and in which container. */
const foundBy = (page: RecordValue) => page.byProcess !== true ? {}
  : { byProcess: true as const, ...(typeof page.container === "string" && page.container ? { container: page.container.slice(0, 128) } : {}) };
const display = (v: unknown): string => (typeof v === "string" ? v : JSON.stringify(v ?? "")).slice(0, 24_000);
const contentText = (v: unknown): string => typeof v === "string" ? v : Array.isArray(v)
  ? v.map(object).filter((c) => ["text", "input_text", "output_text"].includes(string(c.type))).map((c) => string(c.text)).join("\n") : "";

function readArtifact(raw: unknown): ChatArtifact[] {
  const value = object(raw);
  const { id, revision, title, mimeType, kind, reviewState } = value;
  if (typeof id !== "string" || typeof revision !== "string" || typeof title !== "string" || typeof mimeType !== "string"
    || (kind !== "markdown" && kind !== "text" && kind !== "diff" && kind !== "html" && kind !== "image")) return [];
  const artifact: ChatArtifact = { id, revision, title, mimeType, kind };
  for (const key of ["fileName", "path", "contentRef", "inlineContent", "summary", "toolCallId"] as const) {
    if (typeof value[key] === "string") artifact[key] = display(value[key]);
  }
  for (const key of ["userFacing", "requestFeedback", "truncated"] as const) {
    if (typeof value[key] === "boolean") artifact[key] = value[key];
  }
  if (string(value.inlineContent).length > 24_000) artifact.truncated = true;
  if (reviewState === "pending" || reviewState === "approved" || reviewState === "revision_requested" || reviewState === "superseded") {
    artifact.reviewState = reviewState;
  }
  return [artifact];
}

function readableThought(value: unknown): string {
  const text = string(value).trim();
  return /^\[redacted\]$/iu.test(text) ? "" : text;
}

/** Keep tool input/output as data. Do not manufacture a completed answer from a
 * terminal screen, usage count, tool completion, or an agent's private reasoning. */
export function normalizeAgentRecord(agent: string, record: RecordValue, id: string): AgentChatEvent[] {
  if (record.type === "moshi_oversized_record" || record.type === "moshi_invalid_record") {
    return [{ id, kind: "notice", text: "此条记录无法完整显示，请查看终端原始输出。" }];
  }
  const result: AgentChatEvent[] = [];
  // A record can contain several blocks. Attach each top-level artifact
  // once, preferring the call named by the provider over the first block.
  const finish = () => {
    if (!Array.isArray(record.artifacts)) return result;
    const first = result.find((event) => event.kind === "assistant" || event.kind === "tool");
    if (!first) return result;
    const calls = new Map(result.filter((event) => event.kind === "tool").map((event) => [event.callID, event]));
    for (const artifact of record.artifacts.flatMap(readArtifact)) {
      const owner = (artifact.toolCallId && calls.get(artifact.toolCallId)) || first;
      (owner.artifacts ??= []).push(artifact);
    }
    return result;
  };
  const parentReceipt = object(record.approvalReceipt);
  const push = (event: AgentChatEvent, source: RecordValue = record) => {
    // Keep record data separate from tool input. In particular, arguments
    // cannot declare a completion, an approval or an artifact.
    const at = string(source.at) || string(record.at) || string(record.timestamp) || string(record.created_at);
    const turnId = string(source.turnId ?? source.turn_id) || string(record.turnId ?? record.turn_id);
    if (at) event.at = at;
    if (turnId) event.turnId = turnId;
    for (const key of ["startedAt", "endedAt"] as const) {
      const time = source[key] ?? record[key];
      if (typeof time === "number" && Number.isFinite(time)) event[key] = time;
    }
    if (event.kind === "tool" || event.kind === "result") {
      const status = source.toolStatus ?? record.toolStatus;
      if (status === "running" || status === "completed" || status === "failed") event.toolStatus = status;
      const kind = string(source.toolKind ?? record.toolKind);
      if (kind) event.toolKind = kind;
    }
    if (source !== record && (event.kind === "assistant" || event.kind === "tool") && Array.isArray(source.artifacts)) {
      event.artifacts = source.artifacts.flatMap(readArtifact);
    }
    const receipt = object(source.approvalReceipt ?? (event.callID && parentReceipt.toolCallId === event.callID ? parentReceipt : undefined));
    if ((event.kind === "notice" || event.kind === "tool") && typeof receipt.title === "string" && typeof receipt.answer === "string") {
      const { effect, scope } = receipt;
      event.approvalReceipt = {
        title: display(receipt.title), answer: receipt.isSecret === true ? "" : display(receipt.answer),
        ...(typeof receipt.toolCallId === "string" ? { toolCallId: receipt.toolCallId } : {}),
        ...(typeof receipt.denied === "boolean" ? { denied: receipt.denied } : {}),
        ...(typeof receipt.isSecret === "boolean" ? { isSecret: receipt.isSecret } : {}),
        ...(effect === "allow" || effect === "deny" || effect === "revise" || effect === "continue" || effect === "cancel" ? { effect } : {}),
        ...(scope === "once" || scope === "session" || scope === "persistent" ? { scope } : {}),
      };
    }
    result.push(event);
  };
  if (record.type === "notice" && record.approvalReceipt && record.isSidechain !== true) {
    const text = object(record.approvalReceipt).isSecret === true ? "" : display(record.text);
    push({ id, kind: "notice", text, ...(string(record.callID) ? { callID: string(record.callID) } : {}) });
    return result;
  }
  if (agent === "codex" && record.type === "turn_context") {
    const model = string(object(record.payload).model);
    return model ? [{ id, kind: "metadata", text: "", model }] : [];
  }
  if (canonicalAgent(agent) === "antigravity") {
    if (record.type === "USER_INPUT") {
      const content = string(record.content);
      const request = /<USER_REQUEST>(.*?)<\/USER_REQUEST>/su.exec(content)?.[1];
      const text = (request ?? content).replace(/<(ADDITIONAL_METADATA|USER_SETTINGS_CHANGE)>.*?<\/\1>/gsu, "").trim();
      if (text) push({ id, kind: "user", text: text.slice(0, 24_000) });
    } else if (record.type === "PLANNER_RESPONSE") {
      const model = string(record.model) || undefined;
      const thought = readableThought(record.thought) || readableThought(record.thinking);
      if (thought && record.redacted !== true) push({ id: id + ":thinking", kind: "thinking", text: display(thought) });
      const hasText = Boolean(string(record.content).trim());
      if (hasText) push({ id: `${id}:text`, kind: "assistant", text: display(record.content), ...(model ? { model } : {}) });
      if (Array.isArray(record.tool_calls)) record.tool_calls.forEach((value, index) => {
        if (!value || typeof value !== "object" || Array.isArray(value)) return;
        const call = object(value), eventID = `${id}:tool:${index}`;
        push({ id: eventID, kind: "tool", name: string(call.name) || "工具",
          text: display(call.args ?? call.arguments ?? ""), callID: string(call.id) || eventID }, call);
      });
      if (model && !hasText) push({ id: `${id}:meta`, kind: "metadata", text: "", model });
    } else if (record.type === "GENERIC" && record.status !== "RUNNING") {
      const callID = string(record.call_id) || string(record.tool_call_id);
      if (callID) push({ id, kind: "result", text: display(record.content), callID,
        ...(record.status === "ERROR" ? { failed: true } : {}) });
    }
    return finish();
  }
  if (agent === "claude") {
    if (!belongsToTranscript(agent, undefined, record)) return [];
    if (record.type === "system" && record.subtype === "compact_boundary") {
      const meta = object(record.compactMetadata ?? record.compact_metadata);
      return [{ id, kind: "notice", text: formatCompactionNotice(meta.preTokens ?? meta.pre_tokens, meta.postTokens ?? meta.post_tokens) }];
    }
    if (record.isCompactSummary === true || record.isMeta === true || !["user", "assistant"].includes(string(record.type))) return [];
    const message = object(record.message), content = message.content;
    if (record.type === "user" && /^(?:\/compact(?:\s|$)|<command-name>\/compact<\/command-name>)/u.test(contentText(content).trimStart())) return [];
    const model = string(message.model) || undefined;
    if (typeof content === "string") push({ id, kind: record.type as "user" | "assistant", text: content.slice(0, 24_000), model });
    if (Array.isArray(content)) content.forEach((item, index) => {
      const c = object(item), eventID = `${id}:${index}`;
      if (record.type === "assistant" && c.type === "thinking" && c.redacted !== true && readableThought(c.thinking)) {
        push({ id: eventID, kind: "thinking", text: display(c.thinking) }, c);
      }
      if (c.type === "text" && string(c.text).trim()) push({ id: eventID, kind: record.type as "user" | "assistant", text: display(c.text), model }, c);
      if (c.type === "tool_use") push({ id: eventID, kind: "tool", text: display(c.input), name: string(c.name), callID: string(c.id) }, c);
      if (c.type === "tool_result") push({ id: eventID, kind: "result", text: contentText(c.content).slice(0, 24_000), callID: string(c.tool_use_id), failed: c.is_error === true }, c);
    });
  } else if (agent === "codex" && record.type === "response_item") {
    const p = object(record.payload);
    if (p.type === "reasoning" && p.redacted !== true && Array.isArray(p.summary)) {
      const text = p.summary.map(object).filter((item) => (item.type === "summary_text" || item.type === "text")
        && item.redacted !== true && readableThought(item.text)).map((item) => item.text).join("\n");
      if (text) push({ id, kind: "thinking", text: display(text) }, p);
    } else if (p.type === "message" && ["user", "assistant"].includes(string(p.role))) {
      const text = contentText(p.content).slice(0, 24_000);
      if (text) push({ id, kind: p.role as "user" | "assistant", text }, p);
    } else if (["function_call", "custom_tool_call", "local_shell_call"].includes(string(p.type))) {
      push({ id, kind: "tool", text: display(p.arguments ?? p.input ?? p.action), name: string(p.name) || "终端", callID: string(p.call_id ?? p.id) }, p);
    } else if (["function_call_output", "custom_tool_call_output"].includes(string(p.type))) {
      push({ id, kind: "result", text: display(p.output), callID: string(p.call_id) }, p);
    }
  }
  return finish();
}

const clip = (text: string, max: number): string => text.length > max ? `${text.slice(0, max)}…` : text;
const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/** A menu on screen, the same one again only if its question, options and kind are. */
const menuSignature = (menu: AgentChoiceMenu): string =>
  createHash("sha256").update(JSON.stringify({ prompt: menu.prompt, options: menu.options, multiple: menu.multiple })).digest("hex").slice(0, 16);
/** The bottom of a screen as the chat shows a prompt from it. */
const screenTail = (screen: string): string => clip(screen.replace(/\u001b\[[0-9;]*m/gu, "").split("\n").map((line) => line.trimEnd()).filter(Boolean).slice(-12).join("\n"), 2_000);
/**
 * Codex's Allow/Cancel sheet, the same one again only if its question and its numbered lines are
 * (with the cursor left out, and nothing else: a spinner redrawing above it changes nothing).
 */
const sheetSignature = (question: string, screen: string): string => {
  const options = screen.replace(/\u001b\[[0-9;]*m/gu, "").split("\n").slice(-20)
    .map((line) => /^\s*(?:[│▌]\s*)?(?:[›❯>]\s*)?(\d+\.\s+.+?)\s*$/u.exec(line)?.[1]).filter(Boolean);
  return createHash("sha256").update(JSON.stringify({ question, options })).digest("hex").slice(0, 16);
};
/** Text the chat may type: what the phone may send. */
const sendableText = (text: string): boolean => Boolean(text.trim()) && Buffer.byteLength(text) <= 32_768 && !/[\x00-\x08\x0b-\x1f\x7f-\x9f]/u.test(text);
/** The seq of the permission request open in the pane (older hooks: the current seq). */
const openPermission = (pane: { state?: string; seq: number; permissionSeq?: number }): number | undefined =>
  pane.state === "waiting_permission" ? pane.permissionSeq ?? pane.seq : undefined;

export function mobileCloudReadOnlyMessage({ webClientUrl, canMobileWriteTerminal }: SessionCapabilities): string {
  if (!canMobileWriteTerminal) return "无法识别云端提供方，此会话在手机上只读，请在桌面端查看。";
  return `云端会话没有本地聊天记录，也不支持粘贴本地图片路径。请在云端终端或网页中继续操作 ${webClientUrl}`;
}

// Both checked Agent pastes and bracketed terminal pastes can carry a staged local image path.
const localImagePath = /(?:^|[\s"'(]|\x1b\[200~)(?:file:\/\/|~?\/|[a-z]:[\\/])[^:\r\n"'\x1b]{1,4096}\.(?:png|jpe?g|gif|webp|heic|tiff?|avif|bmp)(?=$|[\s"')]|\x1b\[201~)/iu;
export function canWriteMobileTerminal(capabilities: SessionCapabilities, text: string): boolean {
  return capabilities.canMobileWriteTerminal && (capabilities.canPasteLocalImagePath || !localImagePath.test(text));
}

export class MobileSessionChat {
  private readonly contexts = new TranscriptContextCache();
  private readonly commandCatalog = new SessionCommandCatalog();
  private deciding = new Set<string>();
  private captureCheckpoint?: CheckpointCapture;
  private readonly pendingPaneReads = new WeakMap<AppSnapshot["hosts"][number]["host"],
    Map<SessionBackendId, ReturnType<AgentTerminal["panes"]>>>();
  /** host:pane → the permission seq this phone already answered. The hook keeps the
   * same seq (and waiting_permission) until the Agent's next event, which for an
   * approved long-running tool is when it finishes, so the seq alone cannot stop a second press. */
  private answered = new Map<string, number>();
  /** host:pane:pid → where the host last found a hookless Agent's record, so polling skips the process search. */
  private found = new Map<string, { hint: string; identity: string }>();
  /** Antigravity records before the result often omit a call id. Keep the
   * association across forward, tail, and older pages instead of scoping it
   * to one page. The state is deliberately bounded because a pane can stay
   * open for a long time. */
  private antigravityCalls = new Map<string, { pending: Array<{ callID: string; offset: number }>; seen: Set<number>; resolved: Map<number, string> }>();
  /** host:pane → the turn the chat view last pressed Esc in, and when: a second Esc in Claude Code opens its rewind menu. */
  private interrupted = new Map<string, { seq: number; at: number }>();
  constructor(private snapshot: () => AppSnapshot, private terminal: AgentTerminal, private runner: RemoteCommandRunner,
    private options: MobileLaunchServices & {
      promptGoneConfirmMs?: number;
      keyGapMs?: number;
      skills?: SessionSkillOptions;
      guardTerminalAction?: GuardTerminalAction;
    } = {}) {}
  /**
   * The session's pane, for a pane whose Agent Moshi Hooks recognized. Reading a record (`read`)
   * also accepts a pane without hook state that is not at a shell: the host then finds the Agent
   * among the pane's processes. Sending and approving always need the hook state.
   */
  private async target(value: unknown, options: { read?: boolean } = {}) {
    const input = object(value);
    const host = this.snapshot().hosts.find((h) => h.host.id === input.hostId);
    const session = host?.sessions.find((s) => s.id === input.sessionId);
    const capabilities = sessionCapabilities(session);
    // Chat sends and approvals also rely on local transcript or hook identity.
    if (!capabilities.canUseLocalTranscript) {
      throw new Error(mobileCloudReadOnlyMessage(capabilities));
    }
    const backend = session && sessionBackendId(session);
    if (!host || !session || !backend) throw new Error("请选择已有的 tmux Agent 会话");
    // Only the session's own backend: a tmux session and a daemon session may share a name.
    const target = sessionTarget(session);
    const panes = await (options.read ? this.readPanes(host.host, backend) : this.terminal.panes(host.host));
    let pane = this.terminal.resolveTarget(panes, target, backend);
    // When attaching by tmux session name (not an explicit %pane), the terminal displays the
    // active pane of the active window; if that pane runs a non-shell program (e.g. an unhooked
    // Agent under node, a native version binary, or a container exec), never substitute another
    // window's hooked Agent pane.
    if (backend === "tmux" && !target.startsWith("%")) {
      const match = /^(.*?)(?::(\d+)(?:\.(\d+))?)?$/u.exec(target);
      const sessionName = match?.[1] ?? target;
      const windowIndex = match?.[2] === undefined ? undefined : Number(match[2]);
      const paneIndex = match?.[3] === undefined ? undefined : Number(match[3]);
      const focused = panes.find((candidate) => candidate.sessionName === sessionName
        && (windowIndex === undefined || candidate.windowIndex === windowIndex)
        && (paneIndex === undefined || candidate.paneIndex === paneIndex)
        && candidate.active && (windowIndex !== undefined || candidate.windowActive));
      if (focused && focused.paneId !== pane?.paneId && !/^(?:-?(?:ba|z|fi)?sh|dash|ksh|tcsh)$/u.test(focused.currentCommand)) {
        pane = focused;
      }
    }
    const atShell = !pane || /^(?:-?(?:ba|z|fi)?sh|dash|ksh|tcsh)$/u.test(pane.currentCommand);
    const hooked = Boolean(pane?.panePid && pane.agent && pane.state && pane.state !== "ended" && !atShell);
    const unhooked = Boolean(options.read && pane?.panePid && (!pane.agent || !pane.state || pane.state === "ended") && !atShell);
    if (!pane || !(hooked || unhooked)) throw new Error("此会话暂未识别到运行中的 Agent。终端仍可正常使用。");
    return { host: host.host, session, pane };
  }

  private readPanes(host: AppSnapshot["hosts"][number]["host"], backend: SessionBackendId) {
    let reads = this.pendingPaneReads.get(host);
    if (!reads) this.pendingPaneReads.set(host, reads = new Map());
    const pending = reads.get(backend);
    if (pending) return pending;
    const terminal = this.terminal;
    // Warm sessions tend to arrive in a burst. Share the current host lookup
    // across reads but resolve each session afresh and keep mutation checks separate.
    const read = (terminal instanceof SessionBackends
      ? terminal.panesForBackend(host, backend)
      : terminal.panes(host)).finally(() => reads.delete(backend));
    reads.set(backend, read);
    return read;
  }
  /** Runs the reader on the host, handing it what it found last time for the same pane process. */
  private async probe(host: AppSnapshot["hosts"][number]["host"], pane: { paneId: string; panePid?: number }, cursor: string): Promise<RecordValue> {
    const key = `${host.id}:${pane.paneId}:${pane.panePid}`, known = this.found.get(key);
    // -I -B: nothing in the directory it runs from (the home directory over ssh) is imported, and no bytecode is written.
    const output = await this.runner.run(host, ["python3", "-I", "-B", "-c", readAgentTranscript, this.terminal.stateKey(pane.paneId), String(pane.panePid), cursor, ...(known ? [known.hint] : [])], { timeoutMs: 15_000 });
    const page = object(JSON.parse(output.stdout));
    const found = object(page.found), identity = string(page.identity);
    this.found.delete(key);
    // Kept only while the same record answers; a failure or another file searches again next time.
    if (page.available === true && page.byProcess === true && found.path && (!known || known.identity === identity)) {
      this.found.set(key, { hint: JSON.stringify(found), identity });
      if (this.found.size > 200) this.found.delete(this.found.keys().next().value!);
    }
    return page;
  }
  read(value: typeof mobileHostServices): MobileHostServices;
  read(value: unknown): ReturnType<MobileSessionChat["readTranscript"]>;
  read(value: unknown): MobileHostServices | ReturnType<MobileSessionChat["readTranscript"]> {
    if (value === mobileHostServices) {
      const { launchDefaults, cloudProjects, cloudPolicyStore, resolveLaunchAccount, aiProxyEnv, localImageDirectory, createInternalSession } = this.options;
      return { snapshot: this.snapshot, runner: this.runner,
        backends: this.terminal instanceof SessionBackends ? this.terminal : undefined,
        launchDefaults, cloudProjects, cloudPolicyStore, resolveLaunchAccount, aiProxyEnv, localImageDirectory, createInternalSession,
        readThreadTail: (input) => this.tail(input),
        registerCheckpointCapture: (capture) => { this.captureCheckpoint = capture; } };
    }
    return this.readTranscript(value);
  }

  private async readTranscript(value: unknown, verifyOnly = false) {
    const input = object(value), { host, pane, session } = await this.target(value, { read: true });
    if (input.cursor !== undefined && (typeof input.cursor !== "string" || input.cursor.length > 8_192)) throw new Error("记录游标无效");
    let cursor = string(input.cursor);
    // Older clients (including callers passing raw Bot tail cursors) keep the
    // original semantics. New forward cursors carry their own reset policy.
    if (input.beforeOffset !== undefined) {
      const end = input.beforeOffset, identity = string(input.identity);
      if (typeof end !== "number" || !Number.isSafeInteger(end) || end < 0 || !identity || identity.length > 128) {
        throw new Error("历史记录游标无效");
      }
      cursor = JSON.stringify({ mobileTail: PHONE_TAIL_BYTES, identity, end, live: cursor });
    } else if (!cursor && (input.tail === true || input.initialTail === true)) {
      cursor = JSON.stringify({ mobileTail: PHONE_TAIL_BYTES });
    }
    let page = await this.probe(host, pane, cursor);
    let normalized = this.pageEvents(page);
    // Large private reasoning / metadata records may occupy the entire phone
    // window. Try the existing desktop-sized tail once, never a forward walk.
    if (page.mode === "tail" && typeof page.start === "number" && page.start > 0
        && normalized.every((event) => event.kind === "metadata" || event.kind === "thinking")) {
      page = await this.probe(host, pane, JSON.stringify({ mobileTail: PHONE_TAIL_BYTES, tail: AGENT_CHAT_TAIL_BYTES }));
      normalized = this.pageEvents(page);
    }
    if (page.available !== true) return { available: false, reason: page.reason };
    if (pane.agent && pane.state && pane.state !== "ended" && canonicalAgent(page.agent) !== canonicalAgent(pane.agent)) return { available: false, reason: "Agent 已切换，等待新的会话记录。" };
    const identity = string(page.identity);
    // Record offsets let the phone trim its live window at a whole-record
    // boundary, then fetch the evicted rows again on demand.
    const events = normalized.map(({ offset, ...event }) =>
      page.mobileTail === true ? { ...event, offset } : event);
    const headEvents = Array.isArray(page.headRecords)
      ? this.pageEvents(page, page.headRecords, false).map(({ offset: _offset, ...event }) => event)
      : undefined;
    const nativeTitle = string(page.nativeTitle).trim().slice(0, 200) || undefined;
    const agent = canonicalAgent(page.agent);
    const context = verifyOnly ? undefined : this.contexts.read(JSON.stringify([hostConnectionKey(host), pane.paneId]), identity, agent, page);
    let next = string(page.cursor);
    let availableCommands: readonly ChatSlashCommand[] | undefined;
    if (!verifyOnly && (page.mode !== "older" || !input.cursor)) {
      const { commands, revision } = await this.commandCatalog.read(this.runner, host, session.cwd ?? "", agent, this.options.skills);
      // The opaque live cursor carries each reader's own revision, so two phones
      // polling the same pane cannot consume one another's command updates.
      const previous = cursorFields(input.cursor);
      if (page.mode !== "older" && (page.reset || page.mode === "tail" || previous.identity !== identity || previous.commandRevision !== revision)) {
        availableCommands = commands;
      }
      const fields = cursorFields(next);
      if (fields.identity === identity) {
        const extended = JSON.stringify({ ...fields, commandRevision: revision });
        if (extended.length <= 8_192) next = extended;
      }
    }
    return { available: true, agent, agentSessionID: page.agentSessionID, identity, cursor: next,
      ...context,
      ...(availableCommands && { availableCommands }),
      reset: page.reset, hasMore: page.hasMore, state: pane.state ?? "unknown", sequence: pane.seq,
      ...(page.mode === "tail" || page.mode === "older"
        ? { mode: page.mode, beforeOffset: page.start, hasOlder: typeof page.start === "number" && page.start > 0 } : {}),
      ...foundBy(page), events, ...(headEvents?.length ? { headEvents } : {}), ...(nativeTitle ? { nativeTitle } : {}) };
  }
  /**
   * For Bots' lookups: the newest part of the Agent's own record, or the part before an earlier
   * page's `start` (with that page's `identity`). Events keep their record's time and offset.
   */
  async tail(value: unknown): Promise<AgentChatTail> {
    const input = object(value), { host, pane } = await this.target(value, { read: true });
    const end = typeof input.end === "number" && Number.isSafeInteger(input.end) && input.end >= 0 ? input.end : undefined;
    const identity = string(input.identity);
    const cursor = JSON.stringify({ tail: AGENT_CHAT_TAIL_BYTES, ...(end !== undefined && identity ? { end, identity } : {}) });
    const page = await this.probe(host, pane, cursor);
    if (page.available !== true) return { available: false, reason: string(page.reason) || "读不到 Agent 的会话记录" };
    if (pane.agent && pane.state && pane.state !== "ended" && canonicalAgent(page.agent) !== canonicalAgent(pane.agent)) return { available: false, reason: "Agent 已切换，等待新的会话记录。" };
    return { available: true, agent: canonicalAgent(page.agent), identity: string(page.identity),
      start: typeof page.start === "number" ? page.start : 0, ...foundBy(page),
      ...(page.restarted === true ? { restarted: true } : {}), events: this.pageEvents(page) };
  }
  /**
   * The permission request open in the pane, read the way the Bot supervisor
   * reads it. `canAnswer` is true only for prompts whose keys Moshi has
   * verified; every other prompt must be answered in the terminal.
   */
  async approval(value: unknown): Promise<AgentApprovalView> {
    const { host, pane } = await this.target(value);
    const seq = openPermission(pane);
    if (seq === undefined) return { open: false };
    if (this.answered.get(`${host.id}:${pane.paneId}`) === seq) return { open: false };
    const screen = await this.terminal.capture(host, pane.paneId);
    // Answered or cancelled in the terminal without a hook saying so (Claude fires none for Esc),
    // the hooks would keep calling the request open until the turn ends. Only a screen that plainly
    // shows the Agent back at its input or at work counts; anything unrecognised stays open.
    const promptAgent = terminalAgent(pane.agent);
    const settled = (text: string): "idle" | "working" | undefined => showsAnyPrompt(text, promptAgent) ? undefined
      : agentLooksIdle(text) ? "idle" : agentLooksWorking(text) ? "working" : undefined;
    if (settled(screen)) {
      // Look again after a redraw; the pane changes only if no hook came in the meantime.
      await new Promise((resolve) => setTimeout(resolve, this.options.promptGoneConfirmMs ?? 1_500));
      const state = settled(await this.terminal.capture(host, pane.paneId));
      if (state) {
        await this.terminal.markState(host, pane.paneId, state, "MoshiPromptGone", pane.seq);
        return { open: false };
      }
    }
    const payload = await this.terminal.readPayload(host, pane.paneId, "permission").catch(() => undefined);
    const input = payload?.tool_input;
    const prompt = screen.split("\n").map((line) => line.trimEnd()).filter(Boolean).slice(-12).join("\n");
    const tool = string(payload?.tool_name) || string(pane.detail);
    const canAnswer = showsApprovalPrompt(screen, promptAgent) && approveKeyFor(screen, promptAgent) !== undefined;
    // Every choice the Agent offers, not only "yes once": the phone shows them all.
    const options = canAnswer ? permissionOptions(screen, promptAgent) : undefined;
    // Claude's questions: answerable while the first one waits on screen, untouched.
    const questions = pane.agent === "claude" && tool === "AskUserQuestion" ? agentQuestions(input) : undefined;
    const askable = questions && questionKeys(screen, questions[0]) ? questions : undefined;
    return { open: true, permissionSeq: seq, agent: pane.agent, tool,
      input: input === undefined ? "" : clip(typeof input === "string" ? input : JSON.stringify(input), 4_000),
      prompt: clip(prompt, 2_000), canAnswer,
      ...(options ? { options: options.map(({ id, label, deny }) => ({ id, label, deny })) } : {}),
      ...(askable ? { questions: askable } : {}) };
  }
  /**
   * Fills a Bot review or a voice conclusion into the session's Agent input, without pressing
   * Enter. The host re-checks right before pasting that the pane runs Claude Code or Codex.
   */
  async paste(value: unknown): Promise<PasteResult> {
    const { hostId, sessionId, text } = object(value);
    if (typeof text !== "string" || !text.trim()) throw new Error("没有要填入的内容");
    if (text.length > 200_000) throw new Error("要填入的内容太长");
    const host = this.snapshot().hosts.find((h) => h.host.id === hostId);
    const session = host?.sessions.find((s) => s.id === sessionId);
    const capabilities = sessionCapabilities(session);
    if (!canWriteMobileTerminal(capabilities, text)) {
      throw new Error(mobileCloudReadOnlyMessage(capabilities));
    }
    // ccmux sessions run in tmux panes too: their Agent can be filled the same way.
    const backend = session && sessionBackendId(session, { includeCcmux: true });
    if (!host || !session || !backend) return "not_agent";
    const paste = async (): Promise<PasteResult> => {
      if (!this.terminal.pasteText) throw new Error("填入会话不可用");
      const pane = this.terminal.resolveTarget(await this.terminal.panes(host.host), sessionTarget(session), backend);
      if (!pane) return "not_agent";
      return this.terminal.pasteText(host.host, pane.paneId, text);
    };
    return this.options.guardTerminalAction ? this.options.guardTerminalAction(session.id, paste) : paste();
  }
  /**
   * Presses the verified approve key, or Esc, only while the same request is still open.
   * `option` (with the `label` the phone showed) picks another of the prompt's choices; `answers`
   * answers Claude's questions, one list of chosen labels per question.
   */
  async decide(value: unknown) {
    const input = object(value);
    if (typeof input.approve !== "boolean" || typeof input.permissionSeq !== "number") throw new Error("审批参数无效");
    if (input.answers !== undefined) return this.answer(input);
    const { host, pane } = await this.target(value);
    if (openPermission(pane) !== input.permissionSeq) throw new Error("审批提示已经变化，未发送按键。请刷新后查看。");
    const paneKey = `${host.id}:${pane.paneId}`, guard = `${paneKey}:${input.permissionSeq}`;
    if (this.answered.get(paneKey) === input.permissionSeq) throw new Error("这个确认已经处理过，未再次发送按键。");
    // A double tap or a retried request must not press twice.
    if (this.deciding.has(guard)) throw new Error("正在处理这个确认，请稍候");
    this.deciding.add(guard);
    try {
      const promptAgent = terminalAgent(pane.agent);
      const screen = await this.terminal.capture(host, pane.paneId);
      // Esc also declines one of Claude's questions, which is a menu rather than a yes/no prompt.
      if (!showsApprovalPrompt(screen, promptAgent) && (input.approve || !showsChoiceMenu(screen))) throw new Error("终端上没有找到审批提示，未发送按键。请在终端中查看。");
      let key = input.approve ? approveKeyFor(screen, promptAgent) : approvalKeys[promptAgent ?? "codex"].deny;
      if (input.approve && input.option !== undefined) {
        const option = permissionOptions(screen, promptAgent)?.find((o) => o.id === input.option);
        if (!option || option.label !== input.label || option.deny) throw new Error("终端上的选项已经变化，未发送按键。请刷新后再选。");
        key = option.key;
      }
      if (!key) throw new Error("这个确认提示 Moshi 不能代为按键，请在终端中选择。");
      const expected = pane.permissionSeq === undefined ? "" : String(pane.permissionSeq);
      const pressed = await this.terminal.sendApprovalKey(host, pane.paneId, key, expected);
      if (pressed === "copy_mode") throw new Error("终端正在滚动查看历史（tmux 复制模式），按键不会送到 Agent。请先在终端里按 q 退出。");
      if (pressed === "stale") throw new Error("审批提示已经变化，未发送按键。请刷新后查看。");
      this.answered.set(paneKey, input.permissionSeq);
      // Claude fires no hook when a permission is denied with Esc; record the turn end ourselves.
      if (!input.approve && pane.agent === "claude") await this.terminal.markIdle(host, pane.paneId, "MoshiDenied", pane.seq);
      return { sent: true };
    } finally { this.deciding.delete(guard); }
  }
  /**
   * Answers Claude's questions the way a person would: for each question, check the screen shows
   * that very question, press the number of each chosen answer (a multiple-choice question then
   * moves on with →), and finally press "Submit answers" when Claude asks for it. Keys go one at a
   * time and each is checked against the same open request, so nothing lands on a changed screen.
   */
  private async answer(input: RecordValue) {
    const { host, pane } = await this.target(input);
    const permissionSeq = input.permissionSeq as number;
    if (pane.agent !== "claude" || openPermission(pane) !== permissionSeq) throw new Error("问题已经变化，未发送按键。请刷新后查看。");
    const paneKey = `${host.id}:${pane.paneId}`, guard = `${paneKey}:${permissionSeq}`;
    if (this.answered.get(paneKey) === permissionSeq) throw new Error("这个问题已经回答过，未再次发送按键。");
    if (this.deciding.has(guard)) throw new Error("正在处理这个确认，请稍候");
    this.deciding.add(guard);
    try {
      const payload = await this.terminal.readPayload(host, pane.paneId, "permission").catch(() => undefined);
      const questions = string(payload?.tool_name) === "AskUserQuestion" ? agentQuestions(payload?.tool_input) : undefined;
      const answers = Array.isArray(input.answers) ? input.answers : [];
      if (!questions || answers.length !== questions.length) throw new Error("问题已经变化，未发送按键。请刷新后查看。");
      const chosen = questions.map((q, index) => {
        const picked = Array.isArray(answers[index]) ? (answers[index] as unknown[]).map(string) : [];
        if (picked.length === 0 || (!q.multiSelect && picked.length !== 1) || new Set(picked).size !== picked.length
          || picked.some((label) => !q.options.some((o) => o.label === label))) throw new Error(`第 ${index + 1} 个问题的选择无效`);
        return picked;
      });
      let pressedAny = false;
      const press = async (key: string): Promise<void> => {
        const result = await this.terminal.sendApprovalKey(host, pane.paneId, key, String(permissionSeq));
        if (result === "copy_mode") throw new Error("终端正在滚动查看历史（tmux 复制模式），按键不会送到 Agent。请先在终端里按 q 退出。");
        if (result === "stale") throw new Error(pressedAny ? "问题在回答途中变化了，请到终端里查看并完成。" : "问题已经变化，未发送按键。请刷新后查看。");
        pressedAny = true;
        await new Promise((resolve) => setTimeout(resolve, this.options.keyGapMs ?? 200));
      };
      // Claude redraws a moment after a key; look a few times before giving up.
      const look = async <T>(read: (screen: string) => T | undefined): Promise<T | undefined> => {
        for (let attempt = 0; attempt < 5; attempt += 1) {
          const found = read(await this.terminal.capture(host, pane.paneId));
          if (found !== undefined) return found;
          await new Promise((resolve) => setTimeout(resolve, this.options.keyGapMs ?? 200));
        }
        return undefined;
      };
      const lost = (what: string) => new Error(pressedAny ? `${what}，已答的部分留在终端里，请到终端里完成。` : `${what}，未发送按键。请在终端里回答。`);
      for (const [index, question] of questions.entries()) {
        const keys = await look((screen) => questionKeys(screen, question));
        if (!keys) throw lost(`终端上没有找到第 ${index + 1} 个问题`);
        for (const label of chosen[index]) {
          if (question.multiSelect && keys.get(label)!.checked) continue;
          await press(keys.get(label)!.key);
        }
        if (question.multiSelect) {
          // Unpick anything ticked before, then check the ticks match before moving on.
          for (const [label, row] of keys) if (row.checked && !chosen[index].includes(label)) await press(row.key);
          const ticked = (screen: string) => {
            const now = questionKeys(screen, question);
            return now && [...now].every(([label, row]) => row.checked === chosen[index].includes(label)) ? true : undefined;
          };
          if (!await look(ticked)) throw lost(`第 ${index + 1} 个问题的勾选和你选的不一致`);
          await press("Right");
        }
      }
      if (questions.length > 1 || questions.some((q) => q.multiSelect)) {
        const submit = await look(submitAnswersKey);
        if (!submit) throw lost("终端上没有出现提交答案的确认");
        await press(submit);
      }
      this.answered.set(paneKey, permissionSeq);
      return { sent: true };
    } finally { this.deciding.delete(guard); }
  }
  async send(value: unknown) {
    const input = object(value), text = string(input.text);
    if (!text.trim() || Buffer.byteLength(text) > 32_768 || /[\x00-\x08\x0b-\x1f\x7f-\x9f]/u.test(text)) throw new Error("请输入 32 KB 以内的普通文本");
    const page = await this.readTranscript({ ...input, cursor: "" }, true);
    if (!page.available || !("identity" in page) || input.identity !== page.identity) throw new Error("Agent 会话已变化，请刷新后再发送");
    const { host, session, pane } = await this.target(input);
    if (pane.seq !== input.sequence || pane.state !== "idle") throw new Error("Agent 状态已变化或正在工作，请刷新后再发送");
    if (this.captureCheckpoint && session.cwd?.startsWith("/")) {
      const label = Array.from(text.trim()).slice(0, 48).join("");
      await this.captureCheckpoint({ hostId: host.id, sessionId: session.id, directory: session.cwd, label }).catch(() => undefined);
    }
    const result = await this.terminal.sendText(host, pane.paneId, text, pane.seq, { mark: pane.agent === "codex" });
    if (result !== "sent") throw new Error("Agent 尚未接收此消息，请回到终端检查当前输入状态");
    return { sent: true };
  }

  // The desktop's chat view (desktop-only IPC, never the phone's commands): the same reads and
  // checked keys as above, for a view that keeps its rows and polls for what is new.

  /** The page's rows as chat events, with their record offset and time; ids as `tail` and `read` make them. */
  private pageEvents(page: RecordValue, records: unknown = page.records, updateAssociations = true): Array<AgentChatEvent & { offset: number }> {
    const identity = string(page.identity), agent = canonicalAgent(page.agent);
    const session = string(page.agentSessionID);
    const associationKey = `${identity}:${session}`;
    const association = agent === "antigravity" && updateAssociations
      ? (this.antigravityCalls.get(associationKey) ?? (() => {
        const created = { pending: [], seen: new Set<number>(), resolved: new Map<number, string>() };
        this.antigravityCalls.set(associationKey, created);
        if (this.antigravityCalls.size > 64) this.antigravityCalls.delete(this.antigravityCalls.keys().next().value!);
        return created;
      })()) : undefined;
    return (Array.isArray(records) ? records : []).flatMap((row) => {
      const r = object(row), record = object(r.value);
      if (!belongsToTranscript(agent, page.agentSessionID, record)) return [];
      const offset = typeof r.offset === "number" ? r.offset : 0;
      const stableID = createHash("sha256").update(`${identity}:${offset}`).digest("hex").slice(0, 24);
      const at = string(record.timestamp) || string(record.created_at) || undefined;
      let events = normalizeAgentRecord(agent, record, stableID);
      if (agent === "antigravity") {
        const repeated = association?.seen.has(offset) ?? false;
        if (association && !repeated) {
          association.seen.add(offset);
          if (association.seen.size > 1_024) association.seen.delete(association.seen.values().next().value!);
        }
        if (association && !repeated && record.type === "PLANNER_RESPONSE") {
          for (const callID of events.flatMap((event) => event.kind === "tool" && event.callID ? [event.callID] : [])) {
            if (!association.pending.some((pending) => pending.callID === callID && pending.offset === offset)) {
              association.pending.push({ callID, offset });
            }
          }
          association.pending = association.pending.slice(-256);
        } else if (association && record.type === "GENERIC" && record.status !== "RUNNING") {
          // Older logs omit result IDs. Match the nearest earlier call. Looking
          // at offsets also keeps an older page from consuming a newer tail
          // call when both pages are read through the same association state.
          if (events.length === 0) {
            let callID: string | undefined;
            if (repeated) {
              callID = association.resolved.get(offset);
            } else {
              const index = association.pending.findIndex((pending) => pending.offset <= offset);
              callID = index >= 0 ? association.pending.splice(index, 1)[0]?.callID : undefined;
              if (callID) {
                association.resolved.set(offset, callID);
                if (association.resolved.size > 1_024) association.resolved.delete(association.resolved.keys().next().value!);
              }
            }
            if (callID) events = normalizeAgentRecord(agent, { ...record, call_id: callID }, stableID);
          } else if (!repeated) {
            const index = association.pending.findIndex((pending) => pending.callID === events[0].callID);
            if (index >= 0) association.pending.splice(index, 1);
          }
        } else if (association && !repeated && (record.type === "USER_INPUT" || record.type === "moshi_invalid_record" || record.type === "moshi_oversized_record")) {
          association.pending = [];
        }
      }
      return events.map((event) => ({ ...(at ? { at } : {}), ...event, offset }));
    });
  }

  /**
   * The pane's state and the record's rows: the newest page without a `cursor`, else what was
   * written after it. A record replaced since the cursor is read from its end again (`reset`).
   */
  async chatRead(value: unknown): Promise<TerminalChatRead> {
    const input = object(value);
    if (input.cursor !== undefined && (typeof input.cursor !== "string" || input.cursor.length > 8_192)) throw new Error("记录游标无效");
    let found: Awaited<ReturnType<MobileSessionChat["target"]>>;
    try { found = await this.target(value, { read: true }); } catch (error) {
      return { pane: false, reason: error instanceof Error ? error.message : String(error) };
    }
    const { host, pane } = found;
    const contextKey = JSON.stringify([hostConnectionKey(host), pane.paneId]);
    const hookedPane = Boolean(pane.agent && pane.state && pane.state !== "ended");
    const chatAgent = hookedPane ? (canonicalAgent(pane.agent) === "antigravity" ? "antigravity" as const : terminalAgent(pane.agent)) : undefined;
    const state = !chatAgent ? "unknown" : pane.state === "working" || pane.state === "waiting_permission" ? pane.state : "idle";
    const head = { pane: true as const, ...(chatAgent ? { agent: chatAgent } : {}), state, sequence: pane.seq } as const;
    const unavailable = (reason: unknown) => ({ ...head, record: { available: false as const, reason: string(reason) || "读不到 Agent 的会话记录" } });
    try {
      let reset = false;
      if (input.cursor) {
        const page = await this.probe(host, pane, string(input.cursor));
        if (page.available !== true) return unavailable(page.reason);
        if (hookedPane && pane.agent && canonicalAgent(page.agent) !== canonicalAgent(pane.agent)) return unavailable("Agent 已切换，等待新的会话记录。");
        if (page.reset !== true) {
          return { ...head, record: { available: true, agent: canonicalAgent(page.agent), identity: string(page.identity), mode: "forward",
            ...this.contexts.read(contextKey, string(page.identity), canonicalAgent(page.agent), page),
            cursor: string(page.cursor), hasMore: page.hasMore === true, ...foundBy(page), events: this.pageEvents(page) } };
        }
        reset = true;
      }
      const page = await this.probe(host, pane, JSON.stringify(input.positionOnly === true ? { positionOnly: true } : { tail: AGENT_CHAT_TAIL_BYTES }));
      if (page.available !== true) return unavailable(page.reason);
      if (hookedPane && pane.agent && canonicalAgent(page.agent) !== canonicalAgent(pane.agent)) return unavailable("Agent 已切换，等待新的会话记录。");
      const identity = string(page.identity);
      const end = typeof page.end === "number" ? page.end : typeof page.size === "number" ? page.size : 0;
      return { ...head, record: { available: true, agent: canonicalAgent(page.agent), identity, mode: "tail",
        ...this.contexts.read(contextKey, identity, canonicalAgent(page.agent), page, reset),
        start: typeof page.start === "number" ? page.start : 0, ...(reset ? { reset: true } : {}),
        // A tail page reads to the end of the record (a half-written last line waits for the next read).
        cursor: JSON.stringify({ identity, offset: end, ...(Array.isArray(page.sampleOffsets) ? { sampleOffsets: page.sampleOffsets } : {}) }), hasMore: false,
        ...foundBy(page), events: this.pageEvents(page) } };
    } catch (error) {
      // No python3 on the host, a host gone offline: the pane's state still shows.
      return unavailable(error instanceof Error ? error.message : String(error));
    }
  }

  /**
   * What the Agent waits on: an open permission request (answerable when Moshi knows its keys), a
   * screen-only approval sheet, or a numbered menu (a question) at the bottom of its screen.
   */
  async chatPrompt(value: unknown): Promise<TerminalChatPrompt> {
    const { host, pane } = await this.target(value);
    const promptAgent = terminalAgent(pane.agent);
    let screen: string | undefined;
    if (pane.state === "waiting_permission") {
      const approval = await this.approval(value);
      if (!approval.open) return { open: false };
      if (approval.canAnswer) {
        return { open: true, kind: "permission", id: `permission:${approval.permissionSeq}`, ...(promptAgent ? { agent: promptAgent } : {}),
          tool: string(approval.tool), input: string(approval.input), screen: string(approval.prompt), canAnswer: true };
      }
      screen = await this.terminal.capture(host, pane.paneId, { lines: 60 });
    } else if (pane.state === "working") {
      screen = await this.terminal.capture(host, pane.paneId, { lines: 60 });
      // Codex's own Allow/Cancel sheet, shown with no PermissionRequest: Enter allows, Esc cancels.
      const sheet = screenApprovalDescription(screen);
      if (sheet) {
        return { open: true, kind: "permission", id: `screen:${pane.seq}:${sheetSignature(sheet, screen)}`, ...(promptAgent ? { agent: promptAgent } : {}),
          tool: sheet, input: "", screen: screenTail(screen), canAnswer: true };
      }
    } else {
      return { open: false };
    }
    const menu = parseChoiceMenu(screen);
    if (menu && !showsApprovalPrompt(screen, promptAgent)) {
      return { open: true, kind: "question", id: `choice:${pane.state}:${pane.seq}:${menuSignature(menu)}`, ...(promptAgent ? { agent: promptAgent } : {}),
        title: menu.prompt, options: menu.options.map((option) => ({ id: option.id, label: option.label, ...(option.selected ? { selected: true } : {}) })), multiple: menu.multiple };
    }
    if (pane.state !== "waiting_permission") return { open: false };
    const payload = await this.terminal.readPayload(host, pane.paneId, "permission").catch(() => undefined);
    const toolInput = payload?.tool_input;
    return { open: true, kind: "permission", id: `permission:${openPermission(pane)}`, ...(promptAgent ? { agent: promptAgent } : {}),
      tool: string(payload?.tool_name) || string(pane.detail),
      input: toolInput === undefined ? "" : clip(typeof toolInput === "string" ? toolInput : JSON.stringify(toolInput), 4_000),
      screen: screenTail(screen), canAnswer: false };
  }

  /**
   * Rich prompt discovery for mobile Session Chat: covers hook permissions (with extra options
   * and structured Claude questions), working-state screen approval sheets, verified terminal choice
   * menus (including Antigravity `ask_question` / Codex / Claude), and terminal-only fallback when
   * a pending question tool is open without verified screen keys.
   */
  async mobilePrompt(value: unknown): Promise<MobileSessionPrompt> {
    const prompt = await this.discoverMobilePrompt(value);
    return prompt.open ? { ...prompt, interaction: mobileInteraction(prompt) } : prompt;
  }

  private async discoverMobilePrompt(value: unknown): Promise<MobileSessionPrompt> {
    const { host, pane } = await this.target(value);
    const rawAgent = canonicalAgent(pane.agent);
    const promptAgent = terminalAgent(pane.agent);
    const agentLabel = rawAgent || promptAgent;

    if (pane.state === "waiting_permission") {
      const approval = await this.approval(value);
      if (!approval.open) return { open: false };
      if (approval.questions?.length) {
        return {
          open: true, kind: "question", id: `permission:${approval.permissionSeq}`,
          permissionSeq: approval.permissionSeq, ...(agentLabel ? { agent: agentLabel } : {}),
          tool: string(approval.tool), prompt: string(approval.prompt), canAnswer: true,
          questions: approval.questions,
        };
      }
      if (approval.canAnswer) {
        return {
          open: true, kind: "permission", id: `permission:${approval.permissionSeq}`,
          permissionSeq: approval.permissionSeq, ...(agentLabel ? { agent: agentLabel } : {}),
          tool: string(approval.tool), input: string(approval.input),
          prompt: string(approval.prompt), screen: string(approval.prompt), canAnswer: true,
          ...(approval.options ? { options: approval.options } : {}),
        };
      }
      const screen = await this.terminal.capture(host, pane.paneId, { lines: 60 });
      const menu = parseChoiceMenu(screen);
      if (menu && !showsApprovalPrompt(screen, promptAgent)) {
        return {
          open: true, kind: "question", id: `choice:${pane.state}:${pane.seq}:${menuSignature(menu)}`,
          permissionSeq: approval.permissionSeq, ...(agentLabel ? { agent: agentLabel } : {}),
          title: menu.prompt, options: menu.options, multiple: menu.multiple, canAnswer: true,
        };
      }
      return {
        open: true, kind: "permission", id: `permission:${approval.permissionSeq}`,
        permissionSeq: approval.permissionSeq, ...(agentLabel ? { agent: agentLabel } : {}),
        tool: string(approval.tool), input: string(approval.input),
        prompt: string(approval.prompt), screen: screenTail(screen), canAnswer: false,
      };
    }

    if (pane.state !== "working") return { open: false };

    const screen = await this.terminal.capture(host, pane.paneId, { lines: 60 });
    const sheet = screenApprovalDescription(screen);
    if (sheet) {
      return {
        open: true, kind: "permission", id: `screen:${pane.seq}:${sheetSignature(sheet, screen)}`,
        ...(agentLabel ? { agent: agentLabel } : {}),
        tool: sheet, input: "", prompt: screenTail(screen), screen: screenTail(screen), canAnswer: true,
      };
    }
    const menu = parseChoiceMenu(screen);
    if (menu && !showsApprovalPrompt(screen, promptAgent)) {
      return {
        open: true, kind: "question", id: `choice:${pane.state}:${pane.seq}:${menuSignature(menu)}`,
        ...(agentLabel ? { agent: agentLabel } : {}),
        title: menu.prompt, options: menu.options, multiple: menu.multiple, canAnswer: true,
      };
    }
    if (showsApprovalPrompt(screen, promptAgent)) {
      return {
        open: true, kind: "permission", id: `screen-only:${pane.seq}`,
        ...(agentLabel ? { agent: agentLabel } : {}),
        tool: string(pane.detail), input: "", prompt: screenTail(screen), screen: screenTail(screen), canAnswer: false,
      };
    }
    if (pane.event === "PreToolUse" && PENDING_QUESTION_TOOLS.has(string(pane.detail))) {
      const questions = await this.pendingToolQuestions(host, pane);
      return {
        open: true, kind: "question", id: `pending-tool:${pane.seq}:${string(pane.detail)}`,
        ...(agentLabel ? { agent: agentLabel } : {}),
        tool: string(pane.detail), prompt: screenTail(screen), screen: screenTail(screen),
        canAnswer: false,
        ...(questions ? { questions } : { title: string(pane.detail) }),
      };
    }
    return { open: false };
  }

  /** Answers a prompt returned by `mobilePrompt`, preserving guarded writes across all prompt kinds. */
  async mobileAnswer(value: unknown): Promise<{ sent: true }> {
    let input = object(value);
    const promptId = string(input.promptId);
    if (input.structured !== undefined || input.text !== undefined) {
      const prompt = await this.mobilePrompt(input);
      if (!prompt.open || prompt.id !== promptId || !prompt.canAnswer || !prompt.interaction) {
        throw new Error("提示已经变化或需要在终端回答，未发送按键。");
      }
      // Keep the target and prompt identity outside the answer. Reuse the same
      // screen, sequence, label and duplicate guards as the legacy key paths.
      input = { hostId: input.hostId, sessionId: input.sessionId, promptId,
        ...terminalAnswer(prompt, prompt.interaction, input) };
    }
    const permission = /^permission:(\d+)$/u.exec(promptId);
    if (permission && (input.answers !== undefined || input.option !== undefined)) {
      await this.decide({
        ...input,
        approve: input.approve !== false,
        permissionSeq: Number(permission[1]),
      });
      return { sent: true };
    }
    return this.chatAnswer(input);
  }

  private async pendingToolQuestions(
    host: AppSnapshot["hosts"][number]["host"],
    pane: Awaited<ReturnType<AgentTerminal["panes"]>>[number],
  ): Promise<AgentQuestion[] | undefined> {
    try {
      const page = await this.probe(host, pane, JSON.stringify({ tail: 32_768 }));
      if (page.available !== true) return undefined;
      const events = this.pageEvents(page, undefined, false);
      const resolved = new Set(events.filter((e) => e.kind === "result" && e.callID).map((e) => e.callID));
      const pending = [...events].reverse().find((e) =>
        e.kind === "tool" && e.name && PENDING_QUESTION_TOOLS.has(e.name) && (!e.callID || !resolved.has(e.callID)),
      );
      if (!pending?.text) return undefined;
      const parsed = object(JSON.parse(pending.text));
      // A pending tool is display-only. Keep free-text questions visible
      // without relaxing the terminal's guarded choice parsers.
      const questions = parsed.questions;
      if (!Array.isArray(questions) || questions.length < 1 || questions.length > 6) return undefined;
      const result: AgentQuestion[] = [];
      for (const item of questions) {
        const q = object(item);
        if (q.options === undefined || (Array.isArray(q.options) && !q.options.length)) {
          const question = string(q.question).trim().slice(0, 500);
          if (!question) return undefined;
          result.push({ question, header: string(q.header).slice(0, 60), multiSelect: false, options: [] });
        } else {
          const choice = parseAntigravityQuestions({ questions: [q] })?.[0];
          if (!choice) return undefined;
          result.push(choice);
        }
      }
      return result;
    } catch {
      return undefined;
    }
  }

  /** Answers the prompt `chatPrompt` offered, only while that same prompt is still open. */
  async chatAnswer(value: unknown): Promise<{ sent: true }> {
    const input = object(value), promptId = string(input.promptId);
    const optionIds = Array.isArray(input.optionIds) ? input.optionIds : [];
    if (!promptId || promptId.length > 200 || !optionIds.length || optionIds.length > 20
      || optionIds.some((id) => typeof id !== "string" || !/^[A-Za-z0-9_-]{1,16}$/u.test(id))) throw new Error("回答无效");
    const ids = optionIds as string[];
    const permission = /^permission:(\d+)$/u.exec(promptId);
    if (permission) {
      if (ids.length !== 1 || (ids[0] !== "approve" && ids[0] !== "deny")) throw new Error("回答无效");
      await this.decide({ ...input, approve: ids[0] === "approve", permissionSeq: Number(permission[1]) });
      return { sent: true };
    }
    const guard = `${string(input.hostId)}:${string(input.sessionId)}:${promptId}`;
    if (this.deciding.has(guard)) throw new Error("正在处理这个提示，请稍候");
    this.deciding.add(guard);
    try {
      const { host, pane } = await this.target(value);
      const stale = "提示已经变化，未发送按键。请看终端里的最新状态。";
      const sheet = /^screen:(\d+):([0-9a-f]{16})$/u.exec(promptId);
      if (sheet) {
        if (ids.length !== 1 || (ids[0] !== "approve" && ids[0] !== "deny")) throw new Error("回答无效");
        if (pane.state !== "working" || pane.seq !== Number(sheet[1])) throw new Error(stale);
        // Another sheet in the same turn (Codex asks about the next action) is not the one answered.
        const screen = await this.terminal.capture(host, pane.paneId, { lines: 60 });
        const question = screenApprovalDescription(screen);
        if (!question || sheetSignature(question, screen) !== sheet[2]) throw new Error(stale);
        const pressed = await this.terminal.sendApprovalKey(host, pane.paneId, ids[0] === "approve" ? "Enter" : "Escape", "", pane.seq);
        if (pressed === "copy_mode") throw new Error("终端正在滚动查看历史（tmux 复制模式），按键不会送到 Agent。请先在终端里按 q 退出。");
        if (pressed !== "sent") throw new Error(stale);
        return { sent: true };
      }
      const choice = /^choice:(idle|working|waiting_permission):(\d+):([0-9a-f]{16})$/u.exec(promptId);
      if (!choice) throw new Error("回答无效");
      const [, state, seq, signature] = choice;
      if (pane.state !== state || pane.seq !== Number(seq)) throw new Error(stale);
      const menu = parseChoiceMenu(await this.terminal.capture(host, pane.paneId, { lines: 60 }));
      if (!menu || menuSignature(menu) !== signature) throw new Error(stale);
      const keys = keysForChoice(menu, ids);
      if (!keys) throw new Error(menu.multiple ? "请至少选择一个有效选项" : "请选择一个有效选项");
      const sent = await this.terminal.sendChoiceKeys(host, pane.paneId, keys, state as "idle" | "working" | "waiting_permission", pane.seq);
      if (sent === "copy_mode") throw new Error("终端正在滚动查看历史（tmux 复制模式），请先在终端里按 q 退出，再选择。");
      if (sent !== "sent") throw new Error(stale);
      return { sent: true };
    } finally { this.deciding.delete(guard); }
  }

  /**
   * Types a message into the Agent, as `send` does, while the Agent is idle at the turn the chat
   * showed. The record must still be the one the chat shows (`identity`, "" when it showed none:
   * an Agent that has not written one yet takes its first message here).
   */
  async chatSend(value: unknown): Promise<{ sent: true }> {
    const input = object(value), text = string(input.text);
    if (!sendableText(text)) throw new Error("请输入 32 KB 以内的普通文本");
    const { host, pane } = await this.target(input);
    if (pane.seq !== input.sequence || pane.state !== "idle") throw new Error("Agent 状态已变化或正在工作，请稍后再发送");
    // One line of the record's end is enough to learn which record it is.
    const page = await this.probe(host, pane, JSON.stringify({ tail: 1 }));
    const shown = string(input.identity);
    if (page.available === true ? string(page.identity) !== shown : shown !== "") throw new Error("Agent 的会话记录已变化，请看过最新内容后再发送");
    const result = await this.terminal.sendText(host, pane.paneId, text, pane.seq, { mark: pane.agent === "codex" });
    if (result === "copy_mode") throw new Error("终端正在滚动查看历史（tmux 复制模式），消息没有发出。请先在终端里按 q 退出。");
    if (result !== "sent") throw new Error("Agent 尚未接收此消息，请回到终端检查当前输入状态");
    return { sent: true };
  }

  /**
   * Presses Esc once in a working Agent, only while it is still in the turn the chat showed. Claude
   * Code fires no hook for it: once its screen is plainly back at its input, the turn's end is recorded.
   */
  async chatInterrupt(value: unknown): Promise<{ sent: true }> {
    const input = object(value);
    const { host, pane } = await this.target(input);
    const isAntigravity = canonicalAgent(pane.agent) === "antigravity";
    if (pane.state !== "working" && !(isAntigravity && pane.state === "waiting_permission")) {
      throw new Error("Agent 现在没有在工作，没有可停止的回合");
    }
    if (typeof input.sequence === "number" && input.sequence !== pane.seq) throw new Error("Agent 状态已变化，未发送按键。");
    const key = `${host.id}:${pane.paneId}`, last = this.interrupted.get(key);
    if (last && last.seq === pane.seq && Date.now() - last.at < 8_000) throw new Error("已经按过 Esc，正在等 Agent 停下");
    // The hooks say working, but an Agent stopped where no hook fires (an Esc in the terminal, the
    // chat's own earlier Esc) is at its input: another Esc there could open Claude Code's rewind menu.
    // Antigravity TUI output varies across versions, so fall back to allowing Esc whenever the screen
    // is not plainly back at an idle input prompt.
    const captured = await this.terminal.capture(host, pane.paneId);
    const workingOnScreen = agentLooksWorking(captured) || (isAntigravity && !agentLooksIdle(captured));
    if (!workingOnScreen) {
      throw new Error("终端上看不到 Agent 在工作，未发送按键。请在终端里查看。");
    }
    this.interrupted.set(key, { seq: pane.seq, at: Date.now() });
    if (this.interrupted.size > 200) this.interrupted.delete(this.interrupted.keys().next().value!);
    let pressed: Awaited<ReturnType<AgentTerminal["sendApprovalKey"]>>;
    try {
      pressed = await this.terminal.sendApprovalKey(host, pane.paneId, "Escape", "", pane.seq);
    } catch (error) {
      this.interrupted.delete(key);
      throw error;
    }
    if (pressed !== "sent") this.interrupted.delete(key);
    if (pressed === "copy_mode") throw new Error("终端正在滚动查看历史（tmux 复制模式），按键不会送到 Agent。请先在终端里按 q 退出。");
    if (pressed !== "sent") throw new Error("Agent 状态已变化，未发送按键。");
    if (pane.agent === "claude" || isAntigravity) {
      await delay(this.options.promptGoneConfirmMs ?? 1_500);
      const screen = await this.terminal.capture(host, pane.paneId).catch(() => "");
      if (screen && !showsAnyPrompt(screen, terminalAgent(pane.agent)) && agentLooksIdle(screen)) {
        await this.terminal.markIdle(host, pane.paneId, "Interrupt", pane.seq).catch(() => false);
      }
    }
    return { sent: true };
  }
}
