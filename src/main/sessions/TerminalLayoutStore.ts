import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import type { TerminalSplitLayout, TerminalSplitNode } from "../../shared/contracts";

const STORE_VERSION = 1;
/** Deeper than anyone splits by hand; a bound so a damaged file cannot recurse without end. */
const maxDepth = 32;
const maxLayouts = 500;

interface PersistedTerminalLayouts {
  version: typeof STORE_VERSION;
  layouts: Record<string, TerminalSplitLayout>;
}

/**
 * How each terminal tab is split, by the session the tab belongs to. Interface state, kept next to
 * hidden-sessions.json rather than in the database. A layout of one pane is not kept.
 */
export class TerminalLayoutStore {
  readonly filePath: string;
  private layouts: Record<string, TerminalSplitLayout> | undefined;
  private operationQueue: Promise<void> = Promise.resolve();

  constructor(options: { dataDirectory?: string; fileName?: string } = {}) {
    const dataDirectory = options.dataDirectory ?? path.join(homedir(), "Library", "Application Support", "Moshi Hub");
    this.filePath = path.join(dataDirectory, options.fileName ?? "terminal-layouts.json");
  }

  list(): Promise<Record<string, TerminalSplitLayout>> {
    return this.exclusive(async () => {
      await this.ensureLoaded();
      return structuredClone(this.layouts!);
    });
  }

  /** Keeps `layout` for the tab of `sessionId`; a missing or one-pane layout forgets it. */
  set(sessionId: string, layout: unknown): Promise<void> {
    const id = requireId(sessionId);
    const clean = layout === null || layout === undefined ? undefined : sanitizeTerminalLayout(layout);
    return this.exclusive(async () => {
      await this.ensureLoaded();
      const next = { ...this.layouts! };
      if (clean && clean.root.type === "split") next[id] = clean;
      else delete next[id];
      if (Object.keys(next).length > maxLayouts) throw new Error("Too many terminal layouts");
      await this.persist(next);
      this.layouts = next;
    });
  }

  private exclusive<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.operationQueue.then(operation);
    this.operationQueue = result.then(() => undefined, () => undefined);
    return result;
  }

  private async ensureLoaded(): Promise<void> {
    if (this.layouts !== undefined) return;
    let contents: string;
    try {
      contents = await fs.readFile(this.filePath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        this.layouts = {};
        return;
      }
      throw error;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(contents);
    } catch {
      parsed = undefined;
    }
    if (!isRecord(parsed) || parsed.version !== STORE_VERSION || !isRecord(parsed.layouts)) {
      // Losing the splits beats never keeping one again. The file is set aside, not deleted.
      await fs.rename(this.filePath, `${this.filePath}.damaged`).catch(() => undefined);
      this.layouts = {};
      return;
    }
    const layouts: Record<string, TerminalSplitLayout> = {};
    for (const [id, value] of Object.entries(parsed.layouts)) {
      // One damaged layout costs that tab its split, not every tab theirs.
      try {
        const layout = sanitizeTerminalLayout(value);
        if (layout.root.type === "split") layouts[requireId(id)] = layout;
      } catch { /* dropped */ }
    }
    this.layouts = layouts;
  }

  private async persist(layouts: Record<string, TerminalSplitLayout>): Promise<void> {
    const temporaryPath = `${this.filePath}.${process.pid}.${randomUUID()}.tmp`;
    const payload: PersistedTerminalLayouts = { version: STORE_VERSION, layouts };
    await fs.mkdir(path.dirname(this.filePath), { recursive: true, mode: 0o700 });
    try {
      await fs.writeFile(temporaryPath, JSON.stringify(payload, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
      await fs.rename(temporaryPath, this.filePath);
    } catch (error) {
      await fs.unlink(temporaryPath).catch(() => undefined);
      throw error;
    }
  }
}

/** A layout as it may be kept: a well-formed tree, each session once, the focus on one of them. */
export function sanitizeTerminalLayout(value: unknown): TerminalSplitLayout {
  if (!isRecord(value)) throw new Error("Invalid terminal layout");
  const seen = new Set<string>();
  const node = (input: unknown, depth: number): TerminalSplitNode => {
    if (!isRecord(input) || depth > maxDepth) throw new Error("Invalid terminal layout");
    if (input.type === "leaf") {
      const leafId = requireId(input.leafId);
      if (seen.has(leafId)) throw new Error("A session appears twice in one terminal layout");
      seen.add(leafId);
      return { type: "leaf", leafId };
    }
    if (input.type !== "split" || (input.direction !== "vertical" && input.direction !== "horizontal")) {
      throw new Error("Invalid terminal layout");
    }
    const ratio = typeof input.ratio === "number" && Number.isFinite(input.ratio)
      ? Math.min(Math.max(input.ratio, 0.02), 0.98) : undefined;
    return {
      type: "split",
      direction: input.direction,
      first: node(input.first, depth + 1),
      second: node(input.second, depth + 1),
      ...(ratio !== undefined ? { ratio } : {}),
    };
  };
  const root = node(value.root, 0);
  const activeLeafId = typeof value.activeLeafId === "string" && seen.has(value.activeLeafId)
    ? value.activeLeafId : [...seen][0];
  const expandedLeafId = typeof value.expandedLeafId === "string" && seen.has(value.expandedLeafId)
    ? value.expandedLeafId : undefined;
  return { root, activeLeafId, ...(expandedLeafId ? { expandedLeafId } : {}) };
}

function requireId(value: unknown): string {
  if (typeof value !== "string" || value.trim() === "" || value.length > 4_096 || /[\0\r\n]/u.test(value)) {
    throw new Error("Invalid session id");
  }
  return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
