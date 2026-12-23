import { Fragment, memo, useMemo, type ReactNode } from "react";
import type { Language } from "../../../shared/contracts";
import { extractMcpAppDescriptor, type McpAppDescriptor } from "../../../shared/mcp-apps";
import { McpAppCard, type McpAppToolCallContext } from "./McpAppCard";
import { extractVisualReplySegments, hasVisualReplyBlock, type VisualReplySegment } from "./visual-reply-engine";
import { VisualReplyCard } from "./VisualReplyCard";

export interface McpAppChatHandlers {
  verifiedReadOnlyTools?: readonly string[];
  onCallTool?: (request: McpAppToolCallContext) => Promise<unknown> | unknown;
  onPostMessage?: (text: string) => Promise<unknown> | unknown;
  onOpenLink?: (url: string) => Promise<unknown> | unknown;
  onFetchHtml?: (descriptor: McpAppDescriptor) => Promise<string>;
}

export interface ChatMarkdownContentProps {
  content: string;
  renderMarkdown: (md: string, key: string) => ReactNode;
  language?: Language;
  mcpAppHandlers?: McpAppChatHandlers;
}

const MCP_APP_FENCE_RE = /^ {0,3}(`{3,})[ \t]*mcp-app[ \t]*\r?\n([\s\S]*?)^ {0,3}\1[ \t]*(?:\r?\n|$)/gmu;

function parseJsonObject(raw: string): Record<string, unknown> | undefined {
  const trimmed = raw.trim();
  if (!trimmed || (trimmed[0] !== "{" && trimmed[0] !== '"')) return undefined;
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (typeof parsed === "string") return parseJsonObject(parsed);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

export function extractMcpAppFromToolOutput(
  resultText: string | undefined,
  rawToolName?: string,
): McpAppDescriptor | null {
  if (!resultText) return null;
  const parsed = parseJsonObject(resultText);
  if (!parsed) return null;

  const mcpMatch = rawToolName ? /^mcp__(.+?)__(.+)$/u.exec(rawToolName) : null;
  const fallbackServer = typeof parsed.serverName === "string" && parsed.serverName.trim()
    ? parsed.serverName.trim()
    : (mcpMatch?.[1] ?? "mcp");
  const fallbackTool = typeof parsed.toolName === "string" && parsed.toolName.trim()
    ? parsed.toolName.trim()
    : (mcpMatch?.[2] ?? (rawToolName?.trim() || "mcp_app"));

  const direct = extractMcpAppDescriptor(parsed, { serverName: fallbackServer, toolName: fallbackTool });
  if (direct) return direct;

  if (parsed.result && typeof parsed.result === "object" && !Array.isArray(parsed.result)) {
    return extractMcpAppDescriptor(parsed.result, { serverName: fallbackServer, toolName: fallbackTool });
  }
  return null;
}

type MarkdownOrMcpSegment =
  | { kind: "markdown"; content: string }
  | { kind: "mcp-app"; key: string; descriptor: McpAppDescriptor };

function splitMcpAppSegments(markdown: string): MarkdownOrMcpSegment[] | null {
  if (!markdown.includes("mcp-app")) return null;
  MCP_APP_FENCE_RE.lastIndex = 0;
  const segments: MarkdownOrMcpSegment[] = [];
  let cursor = 0;
  let count = 0;
  for (const match of markdown.matchAll(MCP_APP_FENCE_RE)) {
    const start = match.index ?? 0;
    const body = match[2] ?? "";
    const descriptor = extractMcpAppFromToolOutput(body);
    if (!descriptor) continue;
    if (start > cursor) {
      segments.push({ kind: "markdown", content: markdown.slice(cursor, start) });
    }
    segments.push({ kind: "mcp-app", key: `mcp-app-${count++}-${descriptor.id}`, descriptor });
    cursor = start + match[0].length;
  }
  if (count === 0) return null;
  if (cursor < markdown.length) {
    segments.push({ kind: "markdown", content: markdown.slice(cursor) });
  }
  return segments;
}

type CombinedSegment =
  | VisualReplySegment
  | { kind: "mcp-app"; key: string; descriptor: McpAppDescriptor };

export const ChatMarkdownContent = memo(function ChatMarkdownContent({
  content,
  renderMarkdown,
  language,
  mcpAppHandlers,
}: ChatMarkdownContentProps): React.JSX.Element {
  const segments = useMemo<CombinedSegment[] | null>(() => {
    // Both card syntaxes require a backtick fence. Most streaming updates are plain prose.
    if (!content.includes("```")) return null;
    const mcpSplit = splitMcpAppSegments(content);
    if (!mcpSplit) {
      const parts = extractVisualReplySegments(content);
      return parts.some((part) => part.kind === "visual") ? parts : null;
    }
    if (!hasVisualReplyBlock(content)) return mcpSplit;
    const combined: CombinedSegment[] = [];
    for (const part of mcpSplit) {
      if (part.kind === "mcp-app") {
        combined.push(part);
      } else {
        combined.push(...extractVisualReplySegments(part.content));
      }
    }
    return combined;
  }, [content]);

  if (!segments) {
    return <>{renderMarkdown(content, "md-0")}</>;
  }

  return (
    <div className="chat-markdown-content">
      {segments.map((segment, index) => {
        if (segment.kind === "visual") {
          // Visual IDs restart within each Markdown segment separated by an MCP app.
          return <VisualReplyCard key={`visual-${index}`} segment={segment} language={language} />;
        }
        if (segment.kind === "mcp-app") {
          return (
            <McpAppCard
              key={segment.key}
              descriptor={segment.descriptor}
              language={language}
              verifiedReadOnlyTools={mcpAppHandlers?.verifiedReadOnlyTools ?? []}
              onCallTool={mcpAppHandlers?.onCallTool}
              onPostMessage={mcpAppHandlers?.onPostMessage}
              onOpenLink={mcpAppHandlers?.onOpenLink}
              onFetchHtml={mcpAppHandlers?.onFetchHtml}
            />
          );
        }
        if (!segment.content.trim()) {
          return null;
        }
        const key = `md-${index}`;
        return <Fragment key={key}>{renderMarkdown(segment.content, key)}</Fragment>;
      })}
    </div>
  );
});
