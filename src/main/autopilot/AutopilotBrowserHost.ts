import { randomUUID } from "node:crypto";
import type {
  AutopilotBrowserCommand,
  DesignModeCapture,
} from "../../shared/autopilot-contracts";

export type BrowserCommandEmitter = (command: AutopilotBrowserCommand) => void;

export type BrowserCommandOutcome =
  | { ok: true; result?: unknown }
  | { ok: false; error: string };

const DEFAULT_COMMAND_TIMEOUT_MS = 30_000;
const MAX_CAPTURES_PER_RUN = 50;
const MAX_OUTER_HTML_CHARS = 4_000;
const MAX_TEXT_SNIPPET_CHARS = 400;

interface PendingCommand {
  runId: string;
  action: AutopilotBrowserCommand["action"];
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

/**
 * Formats a Design Mode element capture into a crisp, structured Markdown block
 * suitable for injecting directly into an Agent prompt.
 */
export function formatCaptureForPrompt(
  capture: DesignModeCapture,
  userNote?: string,
): string {
  const lines: string[] = [
    "### Embedded Browser Design Mode Capture",
    `- **URL**: ${capture.url}`,
    `- **Selector**: \`${capture.selector}\` (\`<${capture.tagName.toLowerCase()}>\`)`,
    `- **Bounding Box**: x=${Math.round(capture.boundingBox.x)}, y=${Math.round(capture.boundingBox.y)}, width=${Math.round(capture.boundingBox.width)}px, height=${Math.round(capture.boundingBox.height)}px`,
    `- **Captured At**: ${capture.capturedAt}`,
  ];

  const snippet = capture.textSnippet.trim();
  if (snippet) {
    const truncated =
      snippet.length > MAX_TEXT_SNIPPET_CHARS
        ? `${snippet.slice(0, MAX_TEXT_SNIPPET_CHARS)}...`
        : snippet;
    lines.push(`- **Visible Text**: ${truncated.replace(/\s+/gu, " ")}`);
  }

  if (capture.screenshotDataUrl) {
    lines.push(`- **Screenshot**: captured (${capture.screenshotDataUrl.length} chars data URL)`);
  }

  const styleEntries = Object.entries(capture.computedStyles).sort(([a], [b]) =>
    a.localeCompare(b),
  );
  if (styleEntries.length > 0) {
    lines.push("", "**Computed CSS Styles:**", "```css");
    for (const [prop, value] of styleEntries) {
      lines.push(`${prop}: ${value};`);
    }
    lines.push("```");
  }

  const html = capture.outerHtml.trim();
  if (html) {
    const boundedHtml =
      html.length > MAX_OUTER_HTML_CHARS
        ? `${html.slice(0, MAX_OUTER_HTML_CHARS)}\n<!-- truncated -->`
        : html;
    lines.push("", "**DOM (`outerHTML`):**", "```html", boundedHtml, "```");
  }

  const note = userNote?.trim();
  if (note) {
    lines.push("", `**User Note:** ${note}`);
  }

  return lines.join("\n");
}

function isDesignModeCapture(value: unknown): value is DesignModeCapture {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.url === "string" &&
    typeof candidate.selector === "string" &&
    typeof candidate.tagName === "string" &&
    typeof candidate.outerHtml === "string" &&
    typeof candidate.textSnippet === "string" &&
    typeof candidate.capturedAt === "string" &&
    candidate.computedStyles !== null &&
    typeof candidate.computedStyles === "object" &&
    candidate.boundingBox !== null &&
    typeof candidate.boundingBox === "object"
  );
}

function isFailureOutcome(value: unknown): value is { ok: false; error: string } {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  return record.ok === false && typeof record.error === "string";
}

function isSuccessOutcome(value: unknown): value is { ok: true; result?: unknown } {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  if (record.ok !== true) return false;
  return Object.keys(record).every((key) => key === "ok" || key === "result");
}

/**
 * Coordinates Embedded Browser & Design Mode between the Renderer UI and
 * `moshi browser` CLI calls originating from Agent runs.
 */
export class AutopilotBrowserHost {
  private emitter?: BrowserCommandEmitter;
  private readonly urls = new Map<string, string>();
  private readonly captures = new Map<string, DesignModeCapture[]>();
  private readonly pending = new Map<string, PendingCommand>();

  constructor(emitter?: BrowserCommandEmitter) {
    this.emitter = emitter;
  }

  setEmitter(emitter: BrowserCommandEmitter | undefined): void {
    this.emitter = emitter;
  }

  getUrl(runId: string): string | undefined {
    return this.urls.get(runId);
  }

  setUrl(runId: string, url: string): void {
    const trimmed = url.trim();
    if (!trimmed) return;
    this.urls.set(runId, trimmed);
  }

  recordCapture(runId: string, capture: DesignModeCapture): void {
    const list = this.captures.get(runId) ?? [];
    list.push(capture);
    if (list.length > MAX_CAPTURES_PER_RUN) {
      list.splice(0, list.length - MAX_CAPTURES_PER_RUN);
    }
    this.captures.set(runId, list);
    if (capture.url.trim()) {
      this.urls.set(runId, capture.url.trim());
    }
  }

  getCaptures(runId: string): DesignModeCapture[] {
    return [...(this.captures.get(runId) ?? [])];
  }

  formatCaptureForPrompt(capture: DesignModeCapture, userNote?: string): string {
    return formatCaptureForPrompt(capture, userNote);
  }

  /**
   * Dispatches a browser command (`open`, `inspect`, `screenshot`) to the registered
   * renderer emitter and awaits its completion via `resolveCommand`.
   */
  dispatchCommand(
    command: Omit<AutopilotBrowserCommand, "requestId">,
    timeoutMs: number = DEFAULT_COMMAND_TIMEOUT_MS,
  ): Promise<unknown> {
    if (!this.emitter) {
      return Promise.reject(new Error("Embedded browser renderer is not connected"));
    }

    const requestId = randomUUID();
    const fullCommand: AutopilotBrowserCommand = {
      ...command,
      requestId,
    };

    if (command.action === "open" && command.url) {
      this.setUrl(command.runId, command.url);
    }

    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        reject(new Error(`Browser command "${command.action}" timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      this.pending.set(requestId, {
        runId: command.runId,
        action: command.action,
        resolve,
        reject,
        timer,
      });

      try {
        this.emitter!(fullCommand);
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(requestId);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  /**
   * Resolves or rejects a pending browser command previously dispatched by `dispatchCommand`.
   * Accepts a plain result, an `Error`, or a `{ ok: true, result }` / `{ ok: false, error }` envelope.
   */
  resolveCommand(requestId: string, outcome: BrowserCommandOutcome | Error | unknown): boolean {
    const entry = this.pending.get(requestId);
    if (!entry) return false;
    clearTimeout(entry.timer);
    this.pending.delete(requestId);

    if (outcome instanceof Error) {
      entry.reject(outcome);
      return true;
    }

    if (isFailureOutcome(outcome)) {
      entry.reject(new Error(outcome.error));
      return true;
    }

    const result = isSuccessOutcome(outcome) ? outcome.result : outcome;
    this.ingestCommandResult(entry.runId, result);
    entry.resolve(result);
    return true;
  }

  rejectCommand(requestId: string, error: string | Error): boolean {
    const err = error instanceof Error ? error : new Error(error);
    return this.resolveCommand(requestId, err);
  }

  pendingCount(): number {
    return this.pending.size;
  }

  clearRun(runId: string): void {
    this.urls.delete(runId);
    this.captures.delete(runId);
    for (const [requestId, entry] of this.pending) {
      if (entry.runId === runId) {
        clearTimeout(entry.timer);
        this.pending.delete(requestId);
        entry.reject(new Error(`Browser session cleared for run ${runId}`));
      }
    }
  }

  dispose(): void {
    for (const [requestId, entry] of this.pending) {
      clearTimeout(entry.timer);
      this.pending.delete(requestId);
      entry.reject(new Error("AutopilotBrowserHost disposed"));
    }
    this.emitter = undefined;
  }

  private ingestCommandResult(runId: string, result: unknown): void {
    if (isDesignModeCapture(result)) {
      this.recordCapture(runId, result);
      return;
    }
    if (result && typeof result === "object") {
      const record = result as Record<string, unknown>;
      if (typeof record.url === "string" && record.url.trim()) {
        this.setUrl(runId, record.url);
      }
      if (isDesignModeCapture(record.capture)) {
        this.recordCapture(runId, record.capture);
      }
    }
  }
}
