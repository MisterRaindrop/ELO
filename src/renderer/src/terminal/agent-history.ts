import type { Language } from "../../../shared/contracts";

/** One event of an Agent's own record, as the main process reads it (`AgentChatTail`). */
export interface AgentHistoryEvent {
  kind: "user" | "assistant" | "tool" | "result" | "notice" | "metadata";
  text: string;
  name?: string;
  /** Pairs a tool call with its result; parallel calls finish in any order. */
  callID?: string;
  failed?: boolean;
  at?: string;
}

export type AgentHistoryPage =
  | { available: false; reason?: string }
  | { available: true; agent: string; identity: string; start: number; events: AgentHistoryEvent[] };

const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};

/** A tool call in one line: the command, path or query it was given, not its JSON. */
function toolLine(event: AgentHistoryEvent): string {
  let input: Record<string, unknown> = {};
  try { input = object(JSON.parse(event.text)); } catch { /* Not JSON: show it as it is. */ }
  const main = ["command", "cmd", "file_path", "path", "pattern", "query", "url", "description", "prompt"]
    .map((key) => Array.isArray(input[key]) && (input[key] as unknown[]).every((part) => typeof part === "string")
      ? (input[key] as string[]).join(" ") : input[key])
    .find((value) => typeof value === "string" && value.trim());
  const detail = typeof main === "string" ? main : event.text;
  return `⏺ ${event.name || "tool"}(${detail.trim()})`;
}

function timeLabel(at: string | undefined, language: Language): string {
  const date = at ? new Date(at) : undefined;
  if (!date || Number.isNaN(date.getTime())) return "";
  return date.toLocaleString(language === "zh-CN" ? "zh-CN" : "en-US", {
    month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false,
  });
}

/**
 * The Agent's conversation as plain text to read and copy: each user turn under its time, the
 * Agent's answers, and its tool calls with their output indented below them.
 */
export function agentHistoryText(events: AgentHistoryEvent[], language: Language): string {
  const blocks: string[] = [];
  const callBlocks = new Map<string, number>();
  for (const event of events) {
    const text = event.text.trimEnd();
    if (event.kind === "metadata" || (!text && event.kind !== "tool")) continue;
    if (event.kind === "user") {
      const time = timeLabel(event.at, language);
      blocks.push(`${time ? `── ${time} ──\n` : ""}❯ ${text.replace(/\n/gu, "\n  ")}`);
    } else if (event.kind === "assistant") {
      blocks.push(text);
    } else if (event.kind === "tool") {
      if (event.callID) callBlocks.set(event.callID, blocks.length);
      blocks.push(toolLine(event));
    } else if (event.kind === "result") {
      const failed = event.failed ? (language === "zh-CN" ? "（失败）" : "(failed) ") : "";
      const body = `${failed}${text}`.split("\n").map((line, index) => `${index === 0 ? "  ⎿ " : "    "}${line}`).join("\n");
      // Output goes under its own call, like the Agent's own screen; without an id, under the call just before.
      const own = event.callID !== undefined ? callBlocks.get(event.callID) : undefined;
      const at = own ?? (event.callID === undefined && blocks.length && blocks[blocks.length - 1].startsWith("⏺ ") ? blocks.length - 1 : undefined);
      if (at !== undefined) blocks[at] += `\n${body}`;
      else blocks.push(body);
    } else {
      blocks.push(`· ${text}`);
    }
  }
  return blocks.join("\n\n");
}

/** Reads the reply of `agent:history`; anything malformed counts as unavailable. */
export function agentHistoryPage(value: unknown): AgentHistoryPage {
  const page = object(value);
  if (page.available !== true || typeof page.identity !== "string" || typeof page.start !== "number" || !Array.isArray(page.events)) {
    return { available: false, reason: typeof page.reason === "string" ? page.reason : undefined };
  }
  const kinds = new Set(["user", "assistant", "tool", "result", "notice", "metadata"]);
  const events = page.events.map(object).filter((event) => kinds.has(event.kind as string) && typeof event.text === "string")
    .map((event) => ({
      kind: event.kind as AgentHistoryEvent["kind"], text: event.text as string,
      ...(typeof event.name === "string" ? { name: event.name } : {}),
      ...(typeof event.callID === "string" && event.callID ? { callID: event.callID } : {}),
      ...(event.failed === true ? { failed: true } : {}),
      ...(typeof event.at === "string" ? { at: event.at } : {}),
    }));
  return { available: true, agent: typeof page.agent === "string" ? page.agent : "", identity: page.identity, start: page.start, events };
}
