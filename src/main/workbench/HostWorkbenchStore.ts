import { randomUUID } from "node:crypto";
import { chmod, mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

import type {
  HostWorkbenchState,
  WorkbenchEntryRef,
  WorkbenchItemRecord,
  WorkbenchPaneState,
  WorkbenchReviewComment,
  WorkbenchTabStackState,
} from "../../shared/contracts";

interface WorkbenchStoreFile {
  version: 1;
  workbenches: HostWorkbenchState[];
}

const MAX_TEXT_LENGTH = 4_096;

export class HostWorkbenchStoreError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "HostWorkbenchStoreError";
  }
}

export class HostWorkbenchStore {
  private mutationQueue: Promise<void> = Promise.resolve();

  constructor(private readonly filePath: string) {}

  async get(hostId: string): Promise<HostWorkbenchState> {
    await this.mutationQueue;
    const safeHostId = requiredString(hostId, "hostId");
    const existing = (await this.readAll()).find((state) => state.hostId === safeHostId);
    return existing ?? createDefaultHostWorkbench(safeHostId);
  }

  async save(value: HostWorkbenchState): Promise<HostWorkbenchState> {
    const safeState = sanitizeWorkbench(value);
    return this.mutate(async () => {
      const workbenches = await this.readAll();
      const index = workbenches.findIndex((state) => state.hostId === safeState.hostId);
      if (index === -1) workbenches.push(safeState);
      else workbenches[index] = safeState;
      await this.writeAll(workbenches);
      return structuredClone(safeState);
    });
  }

  async removeHost(hostId: string): Promise<boolean> {
    const safeHostId = requiredString(hostId, "hostId");
    return this.mutate(async () => {
      const workbenches = await this.readAll();
      const remaining = workbenches.filter((state) => state.hostId !== safeHostId);
      if (remaining.length === workbenches.length) return false;
      await this.writeAll(remaining);
      return true;
    });
  }

  private mutate<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.mutationQueue.then(operation, operation);
    this.mutationQueue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  private async readAll(): Promise<HostWorkbenchState[]> {
    let source: string;
    try {
      source = await readFile(this.filePath, "utf8");
    } catch (error) {
      if (isNodeError(error) && error.code === "ENOENT") return [];
      throw new HostWorkbenchStoreError("Unable to read workbench state");
    }

    try {
      const parsed: unknown = JSON.parse(source);
      if (!isRecord(parsed) || parsed.version !== 1 || !Array.isArray(parsed.workbenches)) {
        throw new Error("Unsupported workbench store format");
      }
      const seenHosts = new Set<string>();
      const result: HostWorkbenchState[] = [];
      for (const value of parsed.workbenches) {
        // One unreadable entry (for example written by another version) must
        // not block every other host from loading or saving; drop just it.
        let state: HostWorkbenchState;
        try {
          state = sanitizeWorkbench(value);
        } catch {
          continue;
        }
        if (seenHosts.has(state.hostId)) continue;
        seenHosts.add(state.hostId);
        result.push(state);
      }
      return result;
    } catch (error) {
      if (error instanceof HostWorkbenchStoreError) throw error;
      throw new HostWorkbenchStoreError("Workbench state is invalid or corrupted");
    }
  }

  private async writeAll(workbenches: HostWorkbenchState[]): Promise<void> {
    const parent = dirname(this.filePath);
    const temporaryPath = `${this.filePath}.${process.pid}.${randomUUID()}.tmp`;
    const data: WorkbenchStoreFile = { version: 1, workbenches };

    try {
      await mkdir(parent, { recursive: true, mode: 0o700 });
      await writeFile(temporaryPath, `${JSON.stringify(data, null, 2)}\n`, {
        encoding: "utf8",
        mode: 0o600,
        flag: "wx",
      });
      await rename(temporaryPath, this.filePath);
      await chmod(this.filePath, 0o600);
    } catch {
      await unlink(temporaryPath).catch(() => undefined);
      throw new HostWorkbenchStoreError("Unable to save workbench state");
    }
  }
}

export function createDefaultHostWorkbench(hostId: string): HostWorkbenchState {
  const safeHostId = requiredString(hostId, "hostId");
  return {
    version: 1,
    hostId: safeHostId,
    layout: { kind: "single", ratio: 0.5 },
    toolSidebar: { mode: "hidden", side: "right", width: 300 },
    panes: [{ id: "primary", entries: [] }],
    items: [],
    tabStacks: [],
    reviewComments: [],
  };
}

function sanitizeWorkbench(value: unknown): HostWorkbenchState {
  if (!isRecord(value) || value.version !== 1) {
    throw new HostWorkbenchStoreError("Workbench must use version 1");
  }

  const hostId = requiredString(value.hostId, "hostId");
  const layout = sanitizeLayout(value.layout);
  const toolSidebar = sanitizeSidebar(value.toolSidebar);
  if (!Array.isArray(value.items) || !Array.isArray(value.panes) || !Array.isArray(value.tabStacks)) {
    throw new HostWorkbenchStoreError("Workbench collections must be arrays");
  }

  const items = value.items.map(sanitizeItem);
  const panes = value.panes.map(sanitizePane);
  const tabStacks = value.tabStacks.map(sanitizeStack);
  let reviewComments: WorkbenchReviewComment[];
  if (value.reviewComments === undefined) reviewComments = [];
  else if (Array.isArray(value.reviewComments)) reviewComments = value.reviewComments.map(sanitizeReviewComment);
  else throw new HostWorkbenchStoreError("Workbench review comments must be an array");
  requireUnique(items.map((item) => item.id), "item");
  requireUnique(panes.map((pane) => pane.id), "pane");
  requireUnique(tabStacks.map((stack) => stack.id), "stack");
  requireUnique(reviewComments.map((comment) => comment.id), "review comment");

  if (panes.length < 1 || panes.length > 2) {
    throw new HostWorkbenchStoreError("Workbench must contain one or two panes");
  }
  if ((layout.kind === "single" && panes.length !== 1) || (layout.kind === "vertical" && panes.length !== 2)) {
    throw new HostWorkbenchStoreError("Workbench layout does not match pane count");
  }

  const itemIds = new Set(items.map((item) => item.id));
  const paneIds = new Set(panes.map((pane) => pane.id));
  const stackIds = new Set(tabStacks.map((stack) => stack.id));
  const terminalItems = items.filter((item) => item.kind === "terminal");
  if (terminalItems.length > 1) {
    throw new HostWorkbenchStoreError("Workbench can contain only one terminal item");
  }
  const stackedItems = new Set<string>();
  for (const stack of tabStacks) {
    if (!paneIds.has(stack.paneId)) throw new HostWorkbenchStoreError("Stack pane does not exist");
    if (!stack.itemIds.includes(stack.activeItemId)) {
      throw new HostWorkbenchStoreError("Stack active item does not exist");
    }
    for (const itemId of stack.itemIds) {
      const item = items.find((candidate) => candidate.id === itemId);
      if (!item) throw new HostWorkbenchStoreError("Stack item does not exist");
      if (item.kind === "terminal") throw new HostWorkbenchStoreError("Terminal items cannot be stacked");
      if (stackedItems.has(itemId)) throw new HostWorkbenchStoreError("An item can belong to only one stack");
      stackedItems.add(itemId);
    }
  }

  const referencedEntries = new Set<string>();
  const regularItems = new Set<string>();
  for (const pane of panes) {
    if (pane.activeEntryId && !pane.entries.some((entry) => entry.id === pane.activeEntryId)) {
      throw new HostWorkbenchStoreError("Pane active entry does not exist");
    }
    for (const entry of pane.entries) {
      const exists = entry.kind === "item" ? itemIds.has(entry.id) : stackIds.has(entry.id);
      if (!exists) throw new HostWorkbenchStoreError("Pane entry does not exist");
      const key = `${entry.kind}:${entry.id}`;
      if (referencedEntries.has(key)) throw new HostWorkbenchStoreError("Pane entry is duplicated");
      referencedEntries.add(key);
      if (entry.kind === "item" && stackedItems.has(entry.id)) {
        throw new HostWorkbenchStoreError("Stacked item cannot also be a regular tab");
      }
      if (entry.kind === "item") regularItems.add(entry.id);
    }
  }
  for (const stack of tabStacks) {
    const pane = panes.find((candidate) => candidate.id === stack.paneId);
    if (!pane?.entries.some((entry) => entry.kind === "stack" && entry.id === stack.id)) {
      throw new HostWorkbenchStoreError("Stack is not referenced by its pane");
    }
  }

  const activeSessionId = optionalString(value.activeSessionId, "activeSessionId");
  const terminalPaneId = optionalString(value.terminalPaneId, "terminalPaneId");
  for (const item of items) {
    if (!regularItems.has(item.id) && !stackedItems.has(item.id)) {
      throw new HostWorkbenchStoreError("Workbench item is not referenced by a pane");
    }
  }
  if (terminalPaneId && !paneIds.has(terminalPaneId)) {
    throw new HostWorkbenchStoreError("Terminal pane does not exist");
  }
  const terminalItem = terminalItems[0];
  const terminalPane = terminalItem
    ? panes.find((pane) => pane.entries.some(
        (entry) => entry.kind === "item" && entry.id === terminalItem.id,
      ))
    : undefined;
  if (terminalItem && (!terminalPaneId || terminalPane?.id !== terminalPaneId)) {
    throw new HostWorkbenchStoreError("Terminal item does not match its remembered pane");
  }
  if (!terminalItem && terminalPaneId) {
    throw new HostWorkbenchStoreError("Terminal pane exists without a terminal item");
  }
  if (activeSessionId && terminalItem?.sessionId !== activeSessionId) {
    throw new HostWorkbenchStoreError("Active Session does not match the terminal item");
  }

  return {
    version: 1,
    hostId,
    ...(activeSessionId ? { activeSessionId } : {}),
    ...(terminalPaneId ? { terminalPaneId } : {}),
    layout,
    toolSidebar,
    panes,
    items,
    tabStacks,
    reviewComments,
  };
}

function sanitizeLayout(value: unknown): HostWorkbenchState["layout"] {
  if (!isRecord(value) || (value.kind !== "single" && value.kind !== "vertical")) {
    throw new HostWorkbenchStoreError("Workbench layout is invalid");
  }
  const ratio = Number(value.ratio);
  if (!Number.isFinite(ratio) || ratio < 0.2 || ratio > 0.8) {
    throw new HostWorkbenchStoreError("Workbench split ratio must be between 0.2 and 0.8");
  }
  return { kind: value.kind, ratio };
}

function sanitizeSidebar(value: unknown): HostWorkbenchState["toolSidebar"] {
  if (!isRecord(value)) throw new HostWorkbenchStoreError("Workbench sidebar is invalid");
  if (value.mode !== "explorer" && value.mode !== "git" && value.mode !== "review" && value.mode !== "voice" && value.mode !== "hidden") {
    throw new HostWorkbenchStoreError("Workbench sidebar mode is invalid");
  }
  if (value.side !== "left" && value.side !== "right") {
    throw new HostWorkbenchStoreError("Workbench sidebar side is invalid");
  }
  const width = Number(value.width);
  if (!Number.isFinite(width) || width < 200 || width > 560) {
    throw new HostWorkbenchStoreError("Workbench sidebar width must be between 200 and 560");
  }
  const explorerPath = optionalString(value.explorerPath, "explorerPath");
  const gitDirectory = optionalString(value.gitDirectory, "gitDirectory");
  const gitRepositoryPath = optionalString(value.gitRepositoryPath, "gitRepositoryPath");
  return {
    mode: value.mode,
    side: value.side,
    width: Math.round(width),
    ...(value.activityBarHidden === true ? { activityBarHidden: true } : {}),
    ...(explorerPath ? { explorerPath } : {}),
    ...(gitDirectory ? { gitDirectory } : {}),
    ...(gitRepositoryPath ? { gitRepositoryPath } : {}),
  };
}

function sanitizeReviewComment(value: unknown): WorkbenchReviewComment {
  if (!isRecord(value)) throw new HostWorkbenchStoreError("Workbench review comment is invalid");
  if (value.status !== "draft" && value.status !== "sent" && value.status !== "filled" && value.status !== "submitted" && value.status !== "resolved") {
    throw new HostWorkbenchStoreError("Workbench review comment status is invalid");
  }
  if (value.side !== undefined && value.side !== "before" && value.side !== "after") {
    throw new HostWorkbenchStoreError("Workbench review comment side is invalid");
  }
  const line = value.line === undefined ? undefined : Number(value.line);
  if (line !== undefined && (!Number.isSafeInteger(line) || line < 1)) {
    throw new HostWorkbenchStoreError("Workbench review comment line is invalid");
  }
  if ((line === undefined) !== (value.side === undefined)) {
    throw new HostWorkbenchStoreError("Workbench review comment line and side must be stored together");
  }
  const revision = optionalString(value.revision, "review revision");
  const context = optionalString(value.context, "review context");
  return {
    id: requiredString(value.id, "review comment id"),
    repositoryPath: requiredString(value.repositoryPath, "review repositoryPath"),
    path: requiredString(value.path, "review path"),
    ...(revision ? { revision } : {}),
    ...(value.side ? { side: value.side } : {}),
    ...(line !== undefined ? { line } : {}),
    body: requiredString(value.body, "review body"),
    ...(context ? { context } : {}),
    status: value.status === "sent" ? "filled" : value.status,
    ...(typeof value.deliveryId === "string" ? { deliveryId: value.deliveryId } : {}),
    createdAt: requiredString(value.createdAt, "review createdAt"),
  };
}

function sanitizeItem(value: unknown): WorkbenchItemRecord {
  if (!isRecord(value)) throw new HostWorkbenchStoreError("Workbench item is invalid");
  const kinds = new Set(["terminal", "file", "markdown-preview", "pdf", "image", "git-diff", "git-graph", "git-commit"]);
  if (typeof value.kind !== "string" || !kinds.has(value.kind)) {
    throw new HostWorkbenchStoreError("Workbench item kind is invalid");
  }
  const sessionId = optionalString(value.sessionId, "sessionId");
  if (value.kind === "terminal" && !sessionId) {
    throw new HostWorkbenchStoreError("Terminal item requires a sessionId");
  }
  const path = optionalString(value.path, "path");
  const repositoryPath = optionalString(value.repositoryPath, "repositoryPath");
  const revision = optionalString(value.revision, "revision");
  return {
    id: requiredString(value.id, "item id"),
    kind: value.kind as WorkbenchItemRecord["kind"],
    title: requiredString(value.title, "item title"),
    ...(sessionId ? { sessionId } : {}),
    ...(path ? { path } : {}),
    ...(repositoryPath ? { repositoryPath } : {}),
    ...(revision ? { revision } : {}),
    ...(typeof value.readOnly === "boolean" ? { readOnly: value.readOnly } : {}),
    ...(Number.isInteger(value.line) && (value.line as number) > 0 ? { line: value.line as number } : {}),
  };
}

function sanitizePane(value: unknown): WorkbenchPaneState {
  if (!isRecord(value) || !Array.isArray(value.entries)) {
    throw new HostWorkbenchStoreError("Workbench pane is invalid");
  }
  const entries = value.entries.map(sanitizeEntry);
  requireUnique(entries.map((entry) => `${entry.kind}:${entry.id}`), "pane entry");
  const activeEntryId = optionalString(value.activeEntryId, "activeEntryId");
  return {
    id: requiredString(value.id, "pane id"),
    entries,
    ...(activeEntryId ? { activeEntryId } : {}),
  };
}

function sanitizeEntry(value: unknown): WorkbenchEntryRef {
  if (!isRecord(value) || (value.kind !== "item" && value.kind !== "stack")) {
    throw new HostWorkbenchStoreError("Workbench pane entry is invalid");
  }
  return { kind: value.kind, id: requiredString(value.id, "entry id") };
}

function sanitizeStack(value: unknown): WorkbenchTabStackState {
  if (!isRecord(value) || !Array.isArray(value.itemIds) || value.itemIds.length < 2) {
    throw new HostWorkbenchStoreError("Workbench stack requires at least two items");
  }
  const itemIds = value.itemIds.map((itemId) => requiredString(itemId, "stack item id"));
  requireUnique(itemIds, "stack item");
  const customName = optionalString(value.customName, "customName");
  return {
    id: requiredString(value.id, "stack id"),
    paneId: requiredString(value.paneId, "stack pane id"),
    ...(customName ? { customName } : {}),
    itemIds,
    activeItemId: requiredString(value.activeItemId, "stack active item id"),
  };
}

function requiredString(value: unknown, field: string): string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > MAX_TEXT_LENGTH ||
    value.includes("\0")
  ) {
    throw new HostWorkbenchStoreError(`Workbench ${field} must be a valid non-empty string`);
  }
  return value;
}

function optionalString(value: unknown, field: string): string | undefined {
  if (value === undefined) return undefined;
  return requiredString(value, field);
}

function requireUnique(values: string[], field: string): void {
  if (new Set(values).size !== values.length) {
    throw new HostWorkbenchStoreError(`Workbench ${field} values must be unique`);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNodeError(value: unknown): value is NodeJS.ErrnoException {
  return value instanceof Error && "code" in value;
}
