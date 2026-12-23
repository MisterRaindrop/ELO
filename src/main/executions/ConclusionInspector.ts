import type { Language } from "../../shared/contracts";
import type { ConclusionInspection } from "../../shared/execution-contracts";
import type { ProviderAccountLaunchEnv } from "../../shared/provider-accounts";
import type { AgentBackend, AgentEvent, AgentLocation } from "../agents/agent-backend";
import { readOnlyAgentNote } from "./read-only";

export interface InspectionRequest {
  language?: Language;
  location: AgentLocation;
  cwd: string;
  accountEnv?: ProviderAccountLaunchEnv;
  accountLabel?: string;
  /** The Bot's own inspector session for this target, resumed so consecutive items share what it already read. */
  sessionId?: string;
  goal: string;
  item: { title: string; instruction: string };
  /** The Agent's conclusion that is being checked. */
  claim: string;
  signal: AbortSignal;
  onSession?(sessionId: string): void;
  onEvent?(key: string, event: AgentEvent): void;
}

/**
 * Asks the Bot's own read-only Agent to check one conclusion against the working directory.
 * The run is always read-only: writes, network and unknown tools are refused before they run,
 * and whatever the read-only policy lets through is approved without asking anyone.
 */
export async function inspectConclusion(backend: AgentBackend, request: InspectionRequest): Promise<ConclusionInspection> {
  const { language } = request;
  if (!backend.capabilities.enforcesReadOnly) throw new Error((language === "en" ? `${backend.label} cannot enforce read-only access and cannot inspect this conclusion.` : `${backend.label} 不能强制只读，不能用来核实`));
  const result = await backend.run({
    location: request.location,
    cwd: request.cwd,
    ...(request.location.kind === "local" ? {
      ...(request.accountEnv ? { accountEnv: request.accountEnv } : {}),
      ...(request.accountLabel ? { accountLabel: request.accountLabel } : {}),
    } : {}),
    prompt: inspectionPrompt(request),
    ...(request.sessionId ? { sessionId: request.sessionId } : {}),
    readOnly: true,
    signal: request.signal,
    approve: async () => true,
    ask: async () => ({}),
    ...(request.onSession ? { onSession: request.onSession } : {}),
    ...(request.onEvent ? { onEvent: request.onEvent } : {}),
  });
  return { backend: backend.id, sessionId: result.sessionId, ...parseVerdict(result.text, language) };
}

export function inspectionPrompt(request: Pick<InspectionRequest, "goal" | "item" | "claim" | "language">): string {
  const { language } = request;
  return [
    (language === "en" ? "You are Moshi Bot's inspector. Independently check another agent's conclusion. Read files and run read-only commands without changing anything." : "你是 Moshi Bot 的核查员，负责独立核实另一个 Agent 的结论。你在只读模式下运行：只能读文件、运行只读命令，不能修改任何东西。"),
    (language === "en" ? `Overall goal: ${request.goal}` : `总体目标：${request.goal}`),
    (language === "en" ? `Work item: ${request.item.title}` : `工作项：${request.item.title}`),
    (language === "en" ? `Requirements: ${request.item.instruction}` : `工作项要求：${request.item.instruction}`),
    (language === "en" ? `Agent conclusion:\n${request.claim}` : `Agent 的结论：\n${request.claim}`),
    (language === "en" ? "Inspect the relevant files or run read-only commands to verify the conclusion against the evidence." : "请亲自查看相关文件或运行只读命令，判断这个结论是否成立。不要只根据结论本身的措辞判断。"),
    readOnlyAgentNote(language),
    (language === "en" ? "Reply in English. End with exactly one JSON object on its own line, without a code fence:" : "回复的最后一行必须是一行 JSON，不要放在代码块里："),
    (language === "en" ? "{\"verdict\":\"confirmed|refuted|unsure\",\"evidence\":\"What you checked and found (up to 200 characters).\"}" : '{"verdict":"confirmed|refuted|unsure","evidence":"你查看了什么、看到了什么（200 字以内）"}'),
    (language === "en" ? "Use confirmed if evidence supports the conclusion, refuted if evidence contradicts it, or unsure if you cannot verify it." : "confirmed：你核实过，结论成立；refuted：你找到了与结论矛盾的事实；unsure：无法核实（例如缺少文件或条件）。"),
  ].join("\n\n");
}

/** Reads the verdict from the last JSON object line; anything unreadable is "unsure", never "confirmed". */
export function parseVerdict(text: string, language?: Language): Pick<ConclusionInspection, "verdict" | "evidence"> {
  const lines = text.trim().split("\n").map((line) => line.trim()).filter(Boolean).reverse();
  for (const line of lines) {
    const start = line.indexOf("{");
    const end = line.lastIndexOf("}");
    if (start < 0 || end <= start) continue;
    try {
      const value = JSON.parse(line.slice(start, end + 1)) as Record<string, unknown>;
      if (value.verdict === "confirmed" || value.verdict === "refuted" || value.verdict === "unsure") {
        const evidence = typeof value.evidence === "string" && value.evidence.trim() ? value.evidence.trim().slice(0, 2_000) : (language === "en" ? "(The inspector gave no evidence.)" : "（核查员没有给出证据）");
        return { verdict: value.verdict, evidence };
      }
    } catch { /* not the verdict line */ }
  }
  return { verdict: "unsure", evidence: (language === "en" ? `The inspector did not return a readable verdict: ${text.trim().slice(-500) || "(empty reply)"}` : `核查员没有给出可读的结论：${text.trim().slice(-500) || "（空回复）"}`) };
}
