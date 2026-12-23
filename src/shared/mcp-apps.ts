export const MCP_APP_MIME_TYPE = "application/vnd.mcp.app+html";
export const mcpAppChannels = {
  callTool: "mcp:call-tool",
  readResource: "mcp:read-resource",
} as const;

export const mcpAppInvokeChannels = [
  mcpAppChannels.callTool,
  mcpAppChannels.readResource,
] as const;

export const MCP_APP_SANDBOX_ATTR = "allow-scripts";

const EXT_APPS_HTML_MIME_TYPE = "text/html;profile=mcp-app";
const CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; " +
  "img-src data: blob:; font-src data:; connect-src 'none'; form-action 'none'; " +
  "base-uri 'none'; object-src 'none';";

export interface McpAppDescriptor {
  id: string;
  serverName: string;
  toolName: string;
  resourceUri: string;
  title: string;
  /** Empty when the host still needs to fetch the resource. */
  html: string;
  /** Intersect these declarations with the host-verified tools before bypassing approval. */
  declaredReadOnlyTools: string[];
  height?: number;
}

export type McpAppBridgeRequest =
  | { kind: "resize"; nonce: string; height: number }
  | { kind: "call-tool"; id: string; nonce: string; toolName: string; args: Record<string, unknown>; isReadOnly: boolean }
  | { kind: "post-message"; id: string; nonce: string; text: string }
  | { kind: "open-link"; id: string; nonce: string; url: string }
  | { kind: "save-file"; id: string; nonce: string; filename: string; mimeType: string; sizeBytes: number };

export type McpAppBridgeResponse =
  | { kind: "response"; nonce: string; id: string; ok: true; result?: unknown }
  | { kind: "response"; nonce: string; id: string; ok: false; error: string };

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const prototype = Object.getPrototypeOf(value);
  if (prototype === Object.prototype || prototype === null) return value as Record<string, unknown>;
  return undefined;
}

function isUiResourceUri(value: unknown): value is string {
  if (typeof value !== "string" || !value.startsWith("ui://")) return false;
  const [authority] = value.slice(5).split(/[/?#]/, 1);
  return /^[a-z0-9._~-]+$/i.test(authority) &&
    !/[^a-z0-9._~:/?#\[\]@!$&'()*+,;=%-]|%(?![a-f0-9]{2})/i.test(value);
}

function clampHeight(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value)
    ? Math.min(2000, Math.max(120, value))
    : undefined;
}

function resourceHtml(resource: Record<string, unknown>): string | undefined {
  if (resource.mimeType !== MCP_APP_MIME_TYPE && resource.mimeType !== EXT_APPS_HTML_MIME_TYPE) {
    return undefined;
  }
  if (typeof resource.text === "string") return resource.text;
  if (typeof resource.blob !== "string") return undefined;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(
      Uint8Array.from(atob(resource.blob), (char) => char.charCodeAt(0)),
    );
  } catch {
    return undefined;
  }
}

export function extractMcpAppDescriptor(
  toolResult: unknown,
  { serverName, toolName }: { serverName: string; toolName: string },
): McpAppDescriptor | null {
  const result = asRecord(toolResult);
  const meta = asRecord(result?._meta);
  const ui = asRecord(meta?.ui);
  const reference = ui?.resourceUri ?? meta?.["ui/resourceUri"];
  const referencedUri = isUiResourceUri(reference) ? reference : undefined;
  let embedded: { resource: Record<string, unknown>; uri: string; html: string } | undefined;
  const content = Array.isArray(result?.content) ? result.content : [];
  for (const item of content) {
    const block = asRecord(item);
    const resource = block?.type === "resource" ? asRecord(block.resource) : undefined;
    if (!resource || !isUiResourceUri(resource.uri)) continue;
    if (referencedUri && referencedUri !== resource.uri) continue;
    const html = resourceHtml(resource);
    if (html === undefined) continue;
    embedded = { resource, uri: resource.uri, html };
    break;
  }
  const resourceUri = referencedUri ?? embedded?.uri;
  if (!resourceUri) return null;

  const title = [ui?.title, embedded?.resource.title, embedded?.resource.name].find(
    (value): value is string => typeof value === "string" && value.trim().length > 0,
  );
  const declared = Array.isArray(ui?.declaredReadOnlyTools) ? ui.declaredReadOnlyTools : [];
  const height = clampHeight(ui?.height);
  return {
    id: JSON.stringify([serverName, toolName, resourceUri]),
    serverName,
    toolName,
    resourceUri,
    title: title ?? toolName,
    html: embedded?.html ?? "",
    declaredReadOnlyTools: [...new Set(declared.filter(
      (value): value is string => typeof value === "string" && value.trim().length > 0,
    ))],
    ...(height === undefined ? {} : { height }),
  };
}

function isWebLink(value: unknown): value is string {
  if (typeof value !== "string" || !/^https?:\/\/[^/]/i.test(value) || /[\s\\\u0000-\u001f\u007f]/.test(value)) {
    return false;
  }
  try {
    const url = new URL(value);
    return Boolean(url.hostname) && !url.username && !url.password;
  } catch {
    return false;
  }
}

/** The host also checks event.source against the iframe before parsing. */
export function parseMcpAppBridgeMessage(
  data: unknown,
  expectedNonce: string,
  descriptor: McpAppDescriptor,
): McpAppBridgeRequest | null {
  const message = asRecord(data);
  if (!message || !expectedNonce || message.nonce !== expectedNonce) return null;
  const { kind, id, nonce } = message;
  if (kind === "resize") {
    const height = clampHeight(message.height);
    return height === undefined ? null : { kind, nonce, height };
  }
  if (typeof id !== "string" || id.trim().length === 0 || id.length > 128) return null;

  switch (kind) {
    case "call-tool": {
      const { toolName } = message;
      const args = asRecord(message.args);
      if (typeof toolName !== "string" || !toolName.trim() || !args) return null;
      return { kind, id, nonce, toolName, args, isReadOnly: descriptor.declaredReadOnlyTools.includes(toolName) };
    }
    case "post-message":
      return typeof message.text === "string" ? { kind, id, nonce, text: message.text } : null;
    case "open-link":
      return isWebLink(message.url) ? { kind, id, nonce, url: message.url } : null;
    case "save-file": {
      const { filename, mimeType, sizeBytes } = message;
      if (
        typeof filename !== "string" || !filename.trim() || filename === "." ||
        filename.includes("..") || /[/\\:\u0000-\u001f\u007f]/.test(filename) ||
        typeof mimeType !== "string" || !/^[\w.+-]+\/[\w.+-]+$/.test(mimeType) ||
        typeof sizeBytes !== "number" || !Number.isSafeInteger(sizeBytes) || sizeBytes < 0
      ) {
        return null;
      }
      return { kind, id, nonce, filename, mimeType, sizeBytes };
    }
    default:
      return null;
  }
}

export function requiresMcpAppApproval(req: McpAppBridgeRequest): boolean {
  return req.kind !== "resize" && (req.kind !== "call-tool" || req.isReadOnly !== true);
}

/**
 * Keep the injected CSP first even for malformed documents. This pass removes base
 * and pragma tags while preserving quoted attributes, comments and raw text.
 */
function stripAppPragmas(html: string): string {
  const tokens = /<!--(?:-?>|[\s\S]*?(?:--!?>|$))|<!doctype\b[^>]*>|<(\/?[a-z][^\s/>]*)(?=[\s/>])(?:[^"'<>]|"[^"]*"|'[^']*')*>/gi;
  const rawText = new Set(["iframe", "noembed", "noframes", "noscript", "script", "style", "textarea", "title", "xmp"]);
  let start = 0;
  let clean = "";
  for (let token = tokens.exec(html); token; token = tokens.exec(html)) {
    const index = token.index;
    const name = token[1]?.toLowerCase();
    clean += html.slice(start, index);
    start = index + token[0].length;
    if (name === "plaintext") return clean + html.slice(index);
    if (name && rawText.has(name)) {
      const close = new RegExp("</" + name + "(?=[\\s/>])[^>]*>", "gi");
      close.lastIndex = start;
      start = close.exec(html) ? close.lastIndex : html.length;
      tokens.lastIndex = start;
      clean += html.slice(index, start);
    } else if (name === "meta") {
      const attributes = token[0].slice(5, -1).matchAll(/([^\s=/'"<>]+)(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+))?/g);
      if (![...attributes].some((attr) => attr[1].toLowerCase() === "http-equiv")) clean += token[0];
    } else if (name !== "base" && !/^<!doctype\b/i.test(token[0])) {
      clean += token[0];
    }
  }
  return clean + html.slice(start);
}

/** Use as iframe srcdoc with MCP_APP_SANDBOX_ATTR. The host controls iframe navigation. */
export function buildSandboxedMcpAppHtml(
  rawHtml: string,
  options: { theme: "light" | "dark"; nonce: string },
): string {
  const theme = options.theme === "dark" ? "dark" : "light";
  const colors = theme === "dark" ? ["#171717", "#f5f5f5"] : ["#ffffff", "#171717"];
  const nonce = JSON.stringify(options.nonce).replaceAll("<", "\\u003c");
  return [
    '<!doctype html><html><head><meta charset="utf-8">',
    '<meta http-equiv="Content-Security-Policy" content="' + CSP + '">',
    "<style>:root{color-scheme:" + theme + ";--mcp-app-background:" + colors[0] +
      ";--mcp-app-foreground:" + colors[1] +
      ";background:var(--mcp-app-background);color:var(--mcp-app-foreground)}</style>",
    '<script data-theme="' + theme + '">',
    "(function (nonce) {",
    iframeBridge,
    "})(" + nonce + ");",
    "</script></head>",
    stripAppPragmas(rawHtml),
  ].join("\n");
}

const iframeBridge = `
  "use strict";
  const host = window.parent;
  const pending = new Map();
  let nextId = 0;
  function send(kind, data) {
    return new Promise((resolve, reject) => {
      const id = String(++nextId);
      const timeout = setTimeout(() => {
        pending.delete(id);
        reject(new Error("MCP app request timed out"));
      }, 60000);
      pending.set(id, { resolve, reject, timeout });
      try {
        host.postMessage({ ...data, kind, nonce, id }, "*");
      } catch (error) {
        pending.delete(id);
        clearTimeout(timeout);
        reject(error);
      }
    });
  }
  window.addEventListener("message", (event) => {
    const response = event.data;
    if (event.source !== host || response?.kind !== "response" || response.nonce !== nonce) return;
    const request = pending.get(response.id);
    if (!request || typeof response.ok !== "boolean") return;
    pending.delete(response.id);
    clearTimeout(request.timeout);
    if (response.ok) request.resolve(response.result);
    else request.reject(new Error(response.error || "MCP app request failed"));
  });
  window.mcpApp = Object.freeze({
    callTool: (toolName, args = {}) => send("call-tool", { toolName, args }),
    postMessage: (text) => send("post-message", { text }),
    openLink: (url) => send("open-link", { url }),
    saveFile: (filename, mimeType, sizeBytes) => send("save-file", { filename, mimeType, sizeBytes }),
  });
  document.addEventListener("DOMContentLoaded", () => {
    const body = document.body;
    if (!body) return;
    let previous;
    function resize() {
      const height = Math.max(120, Math.min(2000, Math.ceil(body.offsetTop + body.scrollHeight)));
      if (height === previous) return;
      previous = height;
      host.postMessage({ kind: "resize", nonce, height }, "*");
    }
    new ResizeObserver(resize).observe(body);
    window.addEventListener("load", resize, { once: true });
    resize();
  }, { once: true });
`;
