import { resolveLaunchSelection } from "../../shared/agent-launch-selection";
import type { NewSessionEffort } from "../../shared/contracts";
import { type AcpConfigOption, isEffortConfigOption, isModelConfigOption, matchAcpEffort, normalizeEffortToken, parseAcpOptions } from "./acp-options";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { isTerminalAgentId } from "../../shared/agent-catalog";
import { startupUpdateSuppressionEnv } from "../../shared/agent-startup-update-prompt";
import type { AgentBackendCapabilities, AgentBackendId } from "../../shared/execution-contracts";
import { loginEnvironment, withLoopbackNoProxy } from "../login-environment";
import { AcpClient, AcpError } from "./acp-client";
import { findExecutable, requireLocation, unseenImagesNote, type AgentAvailability, type AgentBackend, type AgentRunInput, type AgentRunResult } from "./agent-backend";
import { approvalRiskText } from "./native-backends";
import { MOSHI_MCP_NAME } from "../mcp/mcp-access";
import type { RemoteProcessSpawner } from "../providers/ccmux/ssh-runner";
import { DeferredProcess, remoteExecArgv } from "./remote-process";
import { applyAccountLaunchEnv } from "./agent-launch-env";
import { summarizeToolCall } from "./tool-summary";

/** One Agent reached through the Agent Client Protocol. */
export interface AcpAgentSpec {
  id: AgentBackendId;
  label: string;
  /** Executable looked up on the login shell's PATH, and the arguments that start its ACP server. */
  command: string;
  args: readonly string[];
  /** The `model` session option to select, e.g. "deepseek/deepseek-v4-pro". */
  model?: string;
  /** Environment for this Agent only (an API key from the Keychain, its own config). */
  environment?(): Promise<Record<string, string>>;
  /** Why it cannot run besides a missing executable, e.g. no API key; undefined when ready. */
  missing?(): Promise<string | undefined>;
}

export type AcpProcessFactory = (executable: string, args: readonly string[], options: { cwd: string; env: Record<string, string> }) => ChildProcessWithoutNullStreams;

const spawnAcp: AcpProcessFactory = (executable, args, options) => spawn(executable, [...args], { cwd: options.cwd, env: options.env, stdio: ["pipe", "pipe", "pipe"] });

export { withLoopbackNoProxy };

/**
 * A Core-owned session on an ACP Agent. It has no OS sandbox Moshi controls, so it never claims to
 * enforce read-only; its tool permission requests go through Moshi's approvals.
 *
 * With an ssh spawner it also runs on other hosts: its server starts there through the host's login
 * shell (so its PATH and the Agent's own login there apply) and speaks ACP over the ssh pipe. An Agent
 * whose environment comes from this Mac (an API key in the Keychain) stays here: keys never travel.
 */
export class AcpBackend implements AgentBackend {
  readonly id: AgentBackendId;
  readonly label: string;
  readonly capabilities: AgentBackendCapabilities;

  constructor(private readonly spec: AcpAgentSpec, private readonly spawnProcess: AcpProcessFactory = spawnAcp, private readonly remote?: RemoteProcessSpawner) {
    this.id = spec.id;
    this.label = spec.label;
    const remoteCapable = Boolean(remote) && !spec.environment && !spec.missing;
    this.capabilities = { enforcesReadOnly: false, resume: true, approvals: true, questions: false, locations: remoteCapable ? ["local", "ssh"] : ["local"] };
  }

  /** The Agent's server: on this Mac from the login shell's PATH, or on the host through its login shell. */
  private async start(input: AgentRunInput): Promise<ChildProcessWithoutNullStreams> {
    if (input.location.kind === "ssh") {
      if (!this.remote) throw new Error(`${this.label} 不能在远程主机上运行`);
      const suppression = isTerminalAgentId(this.id) ? startupUpdateSuppressionEnv(this.id, input.extraEnv) : {};
      const argv = remoteExecArgv(input.cwd, [this.spec.command, ...this.spec.args], { ...suppression, ...(input.extraEnv ?? {}) });
      const child = new DeferredProcess(
        input.sshExtraArgs?.length
          ? this.remote.spawnStream(input.location.host, argv, { extraSshArgs: input.sshExtraArgs })
          : this.remote.spawnStream(input.location.host, argv),
      );
      return child as unknown as ChildProcessWithoutNullStreams;
    }
    const missing = await this.spec.missing?.();
    if (missing) throw new Error(missing);
    const executable = await findExecutable(this.spec.command);
    if (!executable) throw new Error(`未找到 ${this.spec.command}`);
    const merged: Record<string, string | undefined> = {
      ...applyAccountLaunchEnv(await loginEnvironment(), input.accountEnv),
      ...await this.spec.environment?.(),
      ...(input.extraEnv ?? {}),
    };
    if (isTerminalAgentId(this.id)) Object.assign(merged, startupUpdateSuppressionEnv(this.id, merged));
    const env = withLoopbackNoProxy(merged as Record<string, string>);
    return this.spawnProcess(executable, this.spec.args, { cwd: input.cwd, env });
  }

  async availability(): Promise<AgentAvailability> {
    if (!await findExecutable(this.spec.command)) return { ok: false, reason: `未找到 ${this.spec.command}。请先安装后再使用 ${this.label}。` };
    const missing = await this.spec.missing?.();
    return missing ? { ok: false, reason: missing } : { ok: true };
  }

  async run(input: AgentRunInput): Promise<AgentRunResult> {
    requireLocation(this, input.location);
    if (input.readOnly) throw new Error(`${this.label} 不能保证只读，不能在只读模式下运行`);
    const client = new AcpClient(await this.start(input));
    let sessionId = "";
    let replaying = false;
    const text: string[] = [];
    const tools = new Map<string, Record<string, any>>();
    let eventSequence = 0;
    let thoughtSequence = 0;
    const turnId = randomUUID();
    let thought: { callId: string; text: string } | undefined;
    const rememberTool = (call: Record<string, any>): Record<string, any> => {
      const merged = { ...tools.get(call.toolCallId), ...call };
      if (typeof call.toolCallId === "string") tools.set(call.toolCallId, merged);
      return merged;
    };
    const onAbort = (): void => {
      if (sessionId) client.notify("session/cancel", { sessionId });
      // Give the Agent a moment to stop the turn cleanly, then end the process.
      setTimeout(() => client.dispose(), 2_000).unref?.();
    };
    input.signal?.addEventListener("abort", onAbort, { once: true });
    client.onNotification = (method, params) => {
      if (method !== "session/update" || params?.sessionId !== sessionId || replaying) return;
      const update = params.update ?? {};
      if (update.sessionUpdate === "agent_message_chunk" && update.content?.type === "text" && typeof update.content.text === "string") text.push(update.content.text);
      if (update.sessionUpdate === "agent_thought_chunk") {
        if (update.content?.type !== "text" || typeof update.content.text !== "string" || !update.content.text) return;
        thought ??= { callId: `${sessionId}:${turnId}:thought:${++thoughtSequence}`, text: "" };
        thought.text = `${thought.text}${update.content.text}`.slice(0, 1_000);
        if (thought.text.trim()) input.onEvent?.(`reasoning:${thought.callId}:${eventSequence++}`, { source: this.id, type: "reasoning", title: "思考摘要", detail: thought.text,
          data: { callId: thought.callId, kind: "reasoning", status: "running" } });
        return;
      }
      thought = undefined;
      if ((update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") && typeof update.toolCallId === "string") {
        const call = rememberTool(update);
        const data = acpToolData(call);
        const completed = data.status === "done" || data.status === "failed";
        input.onEvent?.(`tool:${call.toolCallId}:${call.status ?? "running"}:${eventSequence++}`, { source: this.id, type: completed ? "tool_completed" : "tool_started",
          title: String(call.title ?? call.kind ?? "工具"), detail: data.summary, data });
      }
    };
    client.onRequest = async (method, params) => {
      if (method !== "session/request_permission") throw new AcpError(`不支持的请求：${method}`, -32601);
      const call = rememberTool(params?.toolCall ?? {});
      const options: Array<{ optionId: string; kind: string }> = Array.isArray(params?.options) ? params.options : [];
      const title = String(call.title ?? call.kind ?? "工具调用");
      const data = { ...acpToolData(call), kind: "approval", status: "pending_approval" };
      const callId = typeof call.toolCallId === "string" ? call.toolCallId : undefined;
      const deferApprovalEvent = !input.readOnly && Boolean(input.autoMode || input.fullAccess);
      if (!deferApprovalEvent) {
        input.onEvent?.(`approval:${callId ?? Date.now()}:${eventSequence++}`, { source: this.id, type: "approval_requested", title, detail: data.summary, data });
      }
      const isShellCommand = call.kind === "execute";
      const commandInput = isShellCommand && typeof call.rawInput === "string" ? { command: call.rawInput } : undefined;
      const allowed = await input.approve?.({
        title,
        detail: approvalRiskText(call.rawInput ?? call).slice(0, 2_000),
        riskDetail: `${call.kind ?? ""}\n${approvalRiskText(call.rawInput ?? call)}`,
        tool: String(call.kind ?? ""),
        isShellCommand,
        ...(callId ? { callId } : {}),
        ...(deferApprovalEvent ? { eventData: data } : {}),
        input: {
          ...(call.rawInput && typeof call.rawInput === "object" ? call.rawInput : {}),
          ...(commandInput ?? {}),
          ...(Array.isArray(call.locations) ? { locations: call.locations } : {}),
        },
      }, input.signal ?? new AbortController().signal) ?? false;
      // Only ever "once": a standing allow would let later calls skip Moshi.
      const chosen = options.find((option) => option.kind === (allowed ? "allow_once" : "reject_once"));
      return chosen ? { outcome: { outcome: "selected", optionId: chosen.optionId } } : { outcome: { outcome: "cancelled" } };
    };
    try {
      const init = await client.call("initialize", {
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
        clientInfo: { name: "ELO", title: "ELO", version: "0.8" },
      });
      input.signal?.throwIfAborted();
      const capabilities = init?.agentCapabilities ?? {};
      // Moshi's lookups go along where the Agent takes HTTP MCP servers; every Agent takes stdio ones, but this server has none.
      const mcpServers = input.mcp && capabilities.mcpCapabilities?.http
        ? [{ type: "http", name: MOSHI_MCP_NAME, url: input.mcp.url, headers: [{ name: "Authorization", value: `Bearer ${input.mcp.token}` }] }]
        : [];
      let opened: any;
      let newSession = true;
      if (input.sessionId) {
        try {
          if (capabilities.sessionCapabilities?.resume) opened = await client.call("session/resume", { sessionId: input.sessionId, cwd: input.cwd, mcpServers });
          else if (capabilities.loadSession) {
            // load replays the conversation as updates; that history is not this turn's reply.
            sessionId = input.sessionId;
            replaying = true;
            opened = await client.call("session/load", { sessionId: input.sessionId, cwd: input.cwd, mcpServers }, 120_000);
          } else throw new Error(`${this.label} 不支持恢复会话`);
          sessionId = input.sessionId;
          newSession = false;
        } catch (error) {
          input.onEvent?.(`resume-failed:${Date.now()}`, { source: this.id, type: "error", title: `${this.label} 会话恢复失败，已新建会话`, detail: String(error).slice(0, 600) });
        } finally {
          replaying = false;
        }
      }
      if (newSession) {
        opened = await client.call("session/new", { cwd: input.cwd, mcpServers });
        sessionId = String(opened?.sessionId ?? "");
        if (!sessionId) throw new Error(`${this.label} 没有返回会话 ID`);
      }
      input.onSession?.(sessionId);
      const rawModel = input.model?.trim() || this.spec.model;
      const selectedModel = rawModel && this.id === "deepseek" && !rawModel.includes("/") ? `deepseek/${rawModel}` : rawModel;
      const selection = isTerminalAgentId(this.id)
        ? resolveLaunchSelection(this.id, { model: selectedModel, effort: input.effort, mode: "normalize" })
        : undefined;
      if (selection && !selection.ok) throw new Error(selection.error);
      const config = parseAcpOptions(opened?.configOptions);
      const models = config.find(isModelConfigOption);
      const canonical = selection?.canonicalModel ?? selectedModel;
      const model = models && !models.options?.some((entry) => entry.value === canonical)
        && models.options?.some((entry) => entry.value === selectedModel) ? selectedModel : canonical;
      const updated = await this.selectModel(client, sessionId, config, model);
      const effort = selection ? selection.canonicalEffort : input.effort;
      const control = updated.find(isEffortConfigOption);
      let effective = normalizeEffortToken(control?.currentValue) ?? "auto";
      let notice: string | undefined;
      if (effort && effort !== "auto") {
        try {
          await this.selectEffort(client, sessionId, control, effort);
          effective = effort;
        } catch (error) {
          notice = String(error);
        }
      } else if (input.effort && input.effort !== "auto") {
        notice = selection?.notices[0]?.message ?? "当前模型使用默认思考深度";
      }
      input.onSelection?.(model ?? updated.find(isModelConfigOption)?.currentValue, effective);
      if (notice) {
        input.onEvent?.("acp-effort", { source: this.id, type: "message", title: "当前模型使用默认思考深度", detail: notice });
      }
      input.signal?.throwIfAborted();
      const prompt = newSession ? input.freshPrompt ?? input.prompt : input.prompt;
      const result = await client.call("session/prompt", { sessionId, prompt: [{ type: "text", text: `${prompt}${unseenImagesNote(input.images)}` }] }, 0);
      input.signal?.throwIfAborted();
      if (result?.stopReason === "cancelled") throw new Error(`${this.label} 这一轮被取消`);
      if (result?.stopReason === "refusal") throw new Error(`${this.label} 拒绝了这次请求`);
      const reply = text.join("").trim();
      const cut = result?.stopReason === "max_tokens" || result?.stopReason === "max_turn_requests" ? `\n\n（${this.label} 因达到输出上限提前结束了这一轮）` : "";
      return { sessionId, text: `${reply}${cut}`.trim() };
    } finally {
      input.signal?.removeEventListener("abort", onAbort);
      client.dispose();
    }
  }

  /** Picks the configured model through the session's `model` option; a missing model is an error, not a silent default. */
  private async selectModel(client: AcpClient, sessionId: string, config: AcpConfigOption[], model?: string): Promise<AcpConfigOption[]> {
    const option = config.find(isModelConfigOption);
    if (!model || option?.currentValue === model) return config;
    const unavailable = new Error(`${this.label} 没有可用的模型 ${model}，请检查密钥和 ${this.spec.command} 的配置`);
    if (option && !option.options?.some((entry) => entry.value === model)) throw unavailable;
    const reply = await client.call("session/set_config_option", { sessionId, configId: option?.id ?? "model", value: model })
      .catch(() => { throw unavailable; });
    // A previous model's controls are unsafe to use after a switch with no metadata.
    const updated = parseAcpOptions(reply?.configOptions);
    const confirmed = updated.find(isModelConfigOption)?.currentValue;
    if (confirmed && confirmed !== model) throw unavailable;
    return updated;
  }

  private async selectEffort(client: AcpClient, sessionId: string, option: AcpConfigOption | undefined, effort: NewSessionEffort): Promise<void> {
    const value = option && matchAcpEffort(option, effort);
    if (!option || !value) throw new Error(`${this.label} 不支持思考深度 ${effort}`);
    if (option.currentValue !== value) {
      const reply = await client.call("session/set_config_option", { sessionId, configId: option.id, value });
      if (Array.isArray(reply?.configOptions)) {
        const confirmed = parseAcpOptions(reply.configOptions).find(isEffortConfigOption);
        if (!confirmed || (confirmed.currentValue && confirmed.currentValue !== value)) {
          throw new Error(`ACP 未确认思考深度 ${value}`);
        }
      }
    }
  }
}

/** ACP updates are partial, so callers merge them with the original tool call before summarizing. */
function acpToolData(call: Record<string, any>) {
  const tool = String(call.tool ?? call.name ?? call.title ?? call.kind ?? "工具");
  const rawInput = typeof call.rawInput === "string" ? call.rawInput : call.rawInput === undefined ? undefined : JSON.stringify(call.rawInput);
  const summary = summarizeToolCall({ tool: call.kind === "execute" ? tool : call.kind ?? tool,
    command: call.kind === "execute" && typeof call.rawInput === "string" ? call.rawInput : undefined,
    filePath: call.rawInput?.filePath ?? call.rawInput?.file_path ?? call.rawInput?.path ?? call.locations?.[0]?.path,
    detail: rawInput,
  });
  const output = typeof call.rawOutput === "string" ? call.rawOutput.slice(0, 1_000)
    : Array.isArray(call.content) ? call.content.flatMap((block: any) => block?.type === "content" && block.content?.type === "text" ? [block.content.text] : []).join("\n").slice(0, 1_000) : undefined;
  return { callId: call.toolCallId, tool, ...summary, kind: "tool", status: call.status === "completed" ? "done" : call.status === "failed" ? "failed" : "running", ...(output ? { output } : {}) };
}
