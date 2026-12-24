export type BrowserConsoleLevel = "debug" | "info" | "warning" | "error";

export interface BrowserConsoleEntry {
  id: string;
  level: BrowserConsoleLevel;
  message: string;
  sourceId?: string;
  lineNumber?: number;
  timestamp: number;
}

export interface BrowserNetworkErrorEntry {
  id: string;
  url: string;
  method: string;
  resourceType?: string;
  statusCode?: number;
  error?: string;
  timestamp: number;
}

export interface BrowserBoundingBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface BrowserElementCapture {
  url: string;
  selector: string;
  tagName: string;
  textSnippet: string;
  outerHtml: string;
  computedStyles: Record<string, string>;
  boundingBox: BrowserBoundingBox;
  screenshotDataUrl?: string;
  capturedAt: string;
}

export interface BrowserAnnotationItem {
  id: string;
  index: number;
  kind: "box" | "pin";
  x: number;
  y: number;
  width?: number;
  height?: number;
  color: string;
  note: string;
}

export interface BrowserCookieImportItem {
  url?: string;
  name: string;
  value: string;
  domain?: string;
  path?: string;
  secure?: boolean;
  httpOnly?: boolean;
  sameSite?: "unspecified" | "no_restriction" | "lax" | "strict";
  expirationDate?: number;
}

import type { BrowserProfileSourceBadge } from "./browser-cookies/types";

export interface BrowserProfileInfo {
  id: string;
  label: string;
  partition: string;
  isDefault?: boolean;
  source?: BrowserProfileSourceBadge | null;
}

export interface BrowserDiagnosticsSummary {
  id: string;
  consoleErrorCount: number;
  consoleWarningCount: number;
  networkErrorCount: number;
}

export interface BrowserDiagnosticsSnapshot {
  tabId: string;
  url: string;
  consoleEntries: BrowserConsoleEntry[];
  networkErrors: BrowserNetworkErrorEntry[];
  consoleErrorCount: number;
  consoleWarningCount: number;
  networkErrorCount: number;
}

export interface BrowserScreenshotRequest {
  id: string;
  rect?: BrowserBoundingBox;
}

export interface BrowserScreenshotResult {
  dataUrl: string;
  width: number;
  height: number;
  url: string;
}

export interface BrowserInspectModeRequest {
  id: string;
  enabled: boolean;
}

export interface BrowserToggleDevToolsRequest {
  id: string;
}

export interface BrowserDiagnosticsGetRequest {
  id: string;
  levels?: BrowserConsoleLevel[];
  limit?: number;
}

export interface BrowserDiagnosticsClearRequest {
  id: string;
}

export interface BrowserImportCookiesRequest {
  profileId?: string;
  cookies?: BrowserCookieImportItem[];
  netscapeText?: string;
}

export interface BrowserImportCookiesResult {
  imported: number;
  failed: number;
  errors: string[];
}

export interface BrowserClearProfileCookiesRequest {
  profileId?: string;
}

export interface BrowserAgentPayload {
  prompt: string;
  imageDataUrl?: string;
  imageName?: string;
}

export const DEFAULT_BROWSER_PROFILE_ID = "default";
export const BROWSER_PROFILE_ID_RE = /^[a-zA-Z0-9._-]{1,48}$/u;
export const BROWSER_PROFILE_PARTITION_PREFIX = "persist:moshi-surface-profile-";

export function isValidBrowserProfileId(value: unknown): value is string {
  return typeof value === "string" && BROWSER_PROFILE_ID_RE.test(value);
}

export function normalizeBrowserProfileId(profileId?: string): string {
  if (profileId === undefined || profileId === null) return DEFAULT_BROWSER_PROFILE_ID;
  const trimmed = profileId.trim();
  if (!trimmed) return DEFAULT_BROWSER_PROFILE_ID;
  if (!BROWSER_PROFILE_ID_RE.test(trimmed)) {
    throw new Error(`Invalid browser profile ID: ${profileId}`);
  }
  return trimmed;
}

export function browserProfilePartition(profileId?: string): string {
  return `${BROWSER_PROFILE_PARTITION_PREFIX}${normalizeBrowserProfileId(profileId)}`;
}

export function formatCaptureForPrompt(capture: BrowserElementCapture, note?: string): string {
  const lines: string[] = [
    "[Browser Element Capture]",
    `URL: ${capture.url}`,
    `Element: <${capture.tagName}> (${capture.selector})`,
    `Bounding Box: x=${Math.round(capture.boundingBox.x)}, y=${Math.round(capture.boundingBox.y)}, width=${Math.round(capture.boundingBox.width)}, height=${Math.round(capture.boundingBox.height)}`,
  ];

  const snippet = capture.textSnippet.trim();
  if (snippet) {
    lines.push(`Text: ${snippet.slice(0, 300)}`);
  }

  const styleEntries = Object.entries(capture.computedStyles).filter(([, value]) => Boolean(value));
  if (styleEntries.length > 0) {
    lines.push(
      `Computed Styles: ${styleEntries
        .slice(0, 14)
        .map(([key, value]) => `${key}: ${value}`)
        .join("; ")}`,
    );
  }

  const html = capture.outerHtml.trim();
  if (html) {
    lines.push("Outer HTML:", "```html", html.slice(0, 4096), "```");
  }

  const trimmedNote = note?.trim();
  if (trimmedNote) {
    lines.push("", `User Instruction: ${trimmedNote}`);
  }

  return lines.join("\n");
}

export function formatBrowserDiagnosticsForPrompt(input: {
  url?: string;
  consoleEntries: readonly BrowserConsoleEntry[];
  networkErrors: readonly BrowserNetworkErrorEntry[];
  note?: string;
  maxEntries?: number;
}): string {
  const maxEntries = Math.max(1, input.maxEntries ?? 30);
  const lines: string[] = ["[Browser Runtime Diagnostics]"];
  if (input.url) {
    lines.push(`URL: ${input.url}`);
  }

  const consoleItems = input.consoleEntries.slice(-maxEntries);
  if (consoleItems.length > 0) {
    lines.push("", `Console Messages (${consoleItems.length}):`);
    for (const entry of consoleItems) {
      const loc = entry.sourceId
        ? ` (${entry.sourceId}${entry.lineNumber !== undefined ? `:${entry.lineNumber}` : ""})`
        : "";
      lines.push(`- [${entry.level.toUpperCase()}] ${entry.message}${loc}`);
    }
  } else {
    lines.push("", "Console Messages: none");
  }

  const networkItems = input.networkErrors.slice(-maxEntries);
  if (networkItems.length > 0) {
    lines.push("", `Network Errors (${networkItems.length}):`);
    for (const entry of networkItems) {
      const status = entry.statusCode !== undefined ? `HTTP ${entry.statusCode}` : (entry.error ?? "FAILED");
      const kind = entry.resourceType ? ` [${entry.resourceType}]` : "";
      lines.push(`- ${entry.method} ${entry.url}${kind} -> ${status}`);
    }
  } else {
    lines.push("", "Network Errors: none");
  }

  const trimmedNote = input.note?.trim();
  if (trimmedNote) {
    lines.push("", `User Instruction: ${trimmedNote}`);
  }

  return lines.join("\n");
}

export function formatAnnotatedScreenshotPrompt(input: {
  url?: string;
  annotations: readonly BrowserAnnotationItem[];
  note?: string;
}): string {
  const lines: string[] = ["[Annotated Browser Screenshot]"];
  if (input.url) {
    lines.push(`URL: ${input.url}`);
  }

  if (input.annotations.length > 0) {
    lines.push("", "Annotations on attached screenshot:");
    for (const item of input.annotations) {
      const shape =
        item.kind === "box"
          ? `Box (${Math.round(item.x)}, ${Math.round(item.y)}, ${Math.round(item.width ?? 0)}x${Math.round(item.height ?? 0)})`
          : `Pin (${Math.round(item.x)}, ${Math.round(item.y)})`;
      const detail = item.note.trim() || "(no note)";
      lines.push(`#${item.index} [${shape}]: ${detail}`);
    }
  }

  const trimmedNote = input.note?.trim();
  if (trimmedNote) {
    lines.push("", `User Instruction: ${trimmedNote}`);
  }

  return lines.join("\n");
}
