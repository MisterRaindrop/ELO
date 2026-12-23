import { createHash, randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

import {
  type CreateTaskInput,
  type TaskChecklistItem,
  type TaskPriority,
  type TaskRecord,
  type TaskStage,
} from "../../shared/contracts";

const STORE_VERSION = 1;
const DEFAULT_FILE_NAME = "tasks.json";
const priorities: readonly TaskPriority[] = ["low", "medium", "high"];

interface PersistedTaskStore {
  version: typeof STORE_VERSION;
  tasks: TaskRecord[];
  creationReceipts?: CreationReceipt[];
}

interface CreationReceipt { key: string; fingerprint: string; taskId: string }
export type RecoverableTaskInput = CreateTaskInput & TaskUpdateInput & { sessionId?: string };

export interface TaskStoreOptions {
  /** Override this in tests. Defaults to the user's macOS application data directory. */
  dataDirectory?: string;
  fileName?: string;
  now?: () => Date;
  createId?: () => string;
}

export interface TaskUpdateInput {
  title?: string;
  description?: string;
  completed?: boolean;
  priority?: TaskPriority;
  repo?: string;
  checklist?: TaskChecklistItem[];
}

export interface TaskEditInput {
  title: string;
  description: string;
  repo: string;
  completed: boolean;
  priority: TaskPriority;
  checklist: TaskChecklistItem[];
  stage: TaskStage;
  sessionId: string;
}

/** Content plus timestamp: detects edits even when the clock does not advance. */
export function taskEditRevision(task: TaskRecord): string {
  return createHash("sha256").update(JSON.stringify([
    task.id, task.createdAt, task.updatedAt, task.title, task.description ?? "",
    task.repo ?? "", task.completed ?? false, task.priority, task.stage, task.sessionId ?? "",
    task.checklist.map((item) => [item.id, item.title, item.done]),
  ])).digest("hex");
}

function editFields(input: TaskEditInput) {
  if (!input || typeof input.description !== "string" || typeof input.repo !== "string" || typeof input.sessionId !== "string") {
    throw new Error("任务编辑内容不完整，请重新打开编辑页。");
  }
  assertStage(input.stage); assertPriority(input.priority);
  return {
    title: requireText(input.title, "Task title"), description: optionalText(input.description),
    repo: optionalText(input.repo), completed: requireBoolean(input.completed, "completed"),
    priority: input.priority, checklist: validateChecklist(input.checklist),
    stage: input.stage, sessionId: optionalText(input.sessionId),
  };
}

export interface ChecklistUpdateInput {
  title?: string;
  done?: boolean;
}

export class TaskNotFoundError extends Error {
  constructor(taskId: string) {
    super(`Task not found: ${taskId}`);
    this.name = "TaskNotFoundError";
  }
}

export class ChecklistItemNotFoundError extends Error {
  constructor(taskId: string, itemId: string) {
    super(`Checklist item not found: ${taskId}/${itemId}`);
    this.name = "ChecklistItemNotFoundError";
  }
}

/**
 * A small, single-process task repository. Mutations are serialized so rapid UI
 * actions cannot overwrite each other, and each save uses a same-directory
 * temporary file followed by rename.
 */
export class TaskStore {
  readonly filePath: string;

  private readonly now: () => Date;
  private readonly createId: () => string;
  private tasks: TaskRecord[] | undefined;
  private creationReceipts: CreationReceipt[] = [];
  private operationQueue: Promise<void> = Promise.resolve();

  constructor(options: TaskStoreOptions = {}) {
    const dataDirectory =
      options.dataDirectory ??
      path.join(homedir(), "Library", "Application Support", "Moshi Hub");

    this.filePath = path.join(dataDirectory, options.fileName ?? DEFAULT_FILE_NAME);
    this.now = options.now ?? (() => new Date());
    this.createId = options.createId ?? randomUUID;
  }

  list(): Promise<TaskRecord[]> {
    return this.exclusive(async () => {
      await this.ensureLoaded();
      return cloneTasks(this.tasks!);
    });
  }

  create(input: CreateTaskInput): Promise<TaskRecord> {
    return this.mutate((tasks) => {
      const timestamp = this.timestamp();
      const task: TaskRecord = {
        id: this.createId(),
        title: requireText(input.title, "Task title"),
        ...(optionalText(input.description) === undefined
          ? {}
          : { description: optionalText(input.description) }),
        completed: false,
        stage: input.stage ?? "plan",
        priority: input.priority ?? "medium",
        checklist: [],
        createdAt: timestamp,
        updatedAt: timestamp,
      };

      assertPriority(task.priority);
      assertStage(task.stage);
      tasks.push(task);
      return task;
    });
  }

  /** A receipt and the complete task are committed in the same atomic rename.
   * Receipts survive deletion, so an old phone retry cannot resurrect a task.
   * The caller derives key from the authenticated device and its operation ID.
   */
  createOnce(input: RecoverableTaskInput, key: string, validateNew: () => Promise<void> = async () => {}): Promise<string> {
    return this.exclusive(async () => {
      await this.ensureLoaded();
      if (!/^[a-f0-9]{64}$/u.test(key)) throw new Error("Invalid task creation key");
      const fields = {
        title: requireText(input?.title, "Task title"), description: optionalText(input.description),
        stage: input.stage ?? "plan", priority: input.priority ?? "medium",
        completed: input.completed === undefined ? false : requireBoolean(input.completed, "completed"),
        repo: optionalText(input.repo), checklist: validateChecklist(input.checklist ?? []),
        sessionId: optionalText(input.sessionId),
      };
      assertStage(fields.stage); assertPriority(fields.priority);
      const fingerprint = createHash("sha256").update(JSON.stringify(fields)).digest("hex");
      const previous = this.creationReceipts.find((receipt) => receipt.key === key);
      if (previous) {
        if (previous.fingerprint !== fingerprint) throw new Error("此创建编号已用于其他内容，请先确认原任务。");
        if (!this.tasks!.some((task) => task.id === previous.taskId)) throw new Error("这次创建的任务已被删除，不会重新创建。");
        return previous.taskId;
      }
      await validateNew();
      const timestamp = this.timestamp();
      const task: TaskRecord = { ...fields, id: this.createId(), createdAt: timestamp, updatedAt: timestamp };
      const next = cloneTasks(this.tasks!);
      if (fields.sessionId) for (const existing of next) {
        if (existing.sessionId === fields.sessionId) { delete existing.sessionId; existing.updatedAt = timestamp; }
      }
      next.push(task);
      const receipts = [...this.creationReceipts, { key, fingerprint, taskId: task.id }];
      await this.persist(next, receipts);
      this.tasks = next; this.creationReceipts = receipts;
      return task.id;
    });
  }

  remove(taskId: string): Promise<TaskRecord> {
    return this.mutate((tasks) => {
      const index = tasks.findIndex((candidate) => candidate.id === taskId);
      if (index === -1) throw new TaskNotFoundError(taskId);
      return tasks.splice(index, 1)[0]!;
    });
  }

  /** Full mobile editor commit. A stale retry may confirm identical saved fields,
   * but can never replay them over a newer edit. No separate stage/link writes.
   */
  edit(taskId: string, revision: string, input: TaskEditInput, validate: () => Promise<void> = async () => {}): Promise<TaskRecord> {
    return this.exclusive(async () => {
      await this.ensureLoaded();
      if (typeof revision !== "string" || !/^[a-f0-9]{64}$/u.test(revision)) throw new Error("请刷新任务后重新编辑。");
      const fields = editFields(input);
      const current = findTask(this.tasks!, taskId);
      const previousFields = editFields({ ...current, completed: current.completed ?? false, description: current.description ?? "", repo: current.repo ?? "", sessionId: current.sessionId ?? "" });
      if (JSON.stringify(fields) === JSON.stringify(previousFields)) return clone(current);
      if (taskEditRevision(current) !== revision) throw new Error("任务已在其他位置修改。当前输入已保留，请载入 Mac 最新内容后重新编辑。");
      if (fields.sessionId && this.tasks!.some((task) => task.id !== taskId && task.sessionId === fields.sessionId)) {
        throw new Error("该会话已关联其他任务，请选择其他会话或先解除原关联。");
      }
      await validate();
      const next = cloneTasks(this.tasks!);
      const index = next.findIndex((task) => task.id === taskId);
      const updated = { ...current, ...fields, updatedAt: this.timestamp() };
      next[index] = updated;
      if (current.stage !== fields.stage) {
        next.splice(index, 1);
        let destination = next.length;
        for (let i = next.length - 1; i >= 0; i--) if (next[i]!.stage === fields.stage) { destination = i + 1; break; }
        next.splice(destination, 0, updated);
      }
      await this.persist(next);
      this.tasks = next;
      return clone(updated);
    });
  }

  update(taskId: string, input: TaskUpdateInput): Promise<TaskRecord> {
    return this.mutate((tasks) => {
      const task = findTask(tasks, taskId);

      if (input.title !== undefined) task.title = requireText(input.title, "Task title");
      if (input.description !== undefined) {
        const description = optionalText(input.description);
        if (description === undefined) delete task.description;
        else task.description = description;
      }
      if (input.completed !== undefined) {
        if (typeof input.completed !== "boolean") {
          throw new Error("Task completed state must be a boolean");
        }
        task.completed = input.completed;
      }
      if (input.priority !== undefined) {
        assertPriority(input.priority);
        task.priority = input.priority;
      }
      if (input.repo !== undefined) {
        const repo = optionalText(input.repo);
        if (repo === undefined) delete task.repo;
        else task.repo = repo;
      }
      if (input.checklist !== undefined) {
        task.checklist = validateChecklist(input.checklist);
      }

      task.updatedAt = this.timestamp();
      return task;
    });
  }

  move(taskId: string, stage: TaskStage, beforeTaskId?: string): Promise<TaskRecord> {
    assertStage(stage);
    return this.mutate((tasks) => {
      const sourceIndex = tasks.findIndex((candidate) => candidate.id === taskId);
      if (sourceIndex === -1) throw new TaskNotFoundError(taskId);
      if (beforeTaskId === taskId) return tasks[sourceIndex]!;

      const [task] = tasks.splice(sourceIndex, 1);
      if (!task) throw new TaskNotFoundError(taskId);
      task.stage = stage;
      task.updatedAt = this.timestamp();

      let insertionIndex = tasks.length;
      if (beforeTaskId !== undefined) {
        insertionIndex = tasks.findIndex((candidate) => candidate.id === beforeTaskId);
        if (insertionIndex === -1) throw new TaskNotFoundError(beforeTaskId);
        if (tasks[insertionIndex]?.stage !== stage) {
          throw new Error("The target task is not in the destination stage");
        }
      } else {
        for (let index = tasks.length - 1; index >= 0; index -= 1) {
          if (tasks[index]?.stage === stage) {
            insertionIndex = index + 1;
            break;
          }
        }
      }
      tasks.splice(insertionIndex, 0, task);
      return task;
    });
  }

  moveStageTasks(fromStage: TaskStage, toStage: TaskStage): Promise<number> {
    assertStage(fromStage);
    assertStage(toStage);
    return this.mutate((tasks) => {
      const timestamp = this.timestamp();
      let moved = 0;
      for (const task of tasks) {
        if (task.stage !== fromStage) continue;
        task.stage = toStage;
        task.updatedAt = timestamp;
        moved += 1;
      }
      return moved;
    });
  }

  /** Enforces the V1 one-task-to-one-session relationship. */
  linkSession(taskId: string, sessionId: string): Promise<TaskRecord> {
    const normalizedSessionId = requireText(sessionId, "Session id");

    return this.mutate((tasks) => {
      const target = findTask(tasks, taskId);
      const timestamp = this.timestamp();

      for (const task of tasks) {
        if (task.id !== taskId && task.sessionId === normalizedSessionId) {
          delete task.sessionId;
          task.updatedAt = timestamp;
        }
      }

      target.sessionId = normalizedSessionId;
      target.updatedAt = timestamp;
      return target;
    });
  }

  unlinkSession(taskId: string): Promise<TaskRecord> {
    return this.mutate((tasks) => {
      const task = findTask(tasks, taskId);
      delete task.sessionId;
      task.updatedAt = this.timestamp();
      return task;
    });
  }

  addChecklistItem(taskId: string, title: string): Promise<TaskChecklistItem> {
    return this.mutate((tasks) => {
      const task = findTask(tasks, taskId);
      const item: TaskChecklistItem = {
        id: this.createId(),
        title: requireText(title, "Checklist item title"),
        done: false,
      };

      task.checklist.push(item);
      task.updatedAt = this.timestamp();
      return item;
    });
  }

  updateChecklistItem(
    taskId: string,
    itemId: string,
    input: ChecklistUpdateInput,
  ): Promise<TaskChecklistItem> {
    return this.mutate((tasks) => {
      const task = findTask(tasks, taskId);
      const item = task.checklist.find((candidate) => candidate.id === itemId);
      if (!item) throw new ChecklistItemNotFoundError(taskId, itemId);

      if (input.title !== undefined) {
        item.title = requireText(input.title, "Checklist item title");
      }
      if (input.done !== undefined) item.done = input.done;
      task.updatedAt = this.timestamp();
      return item;
    });
  }

  removeChecklistItem(taskId: string, itemId: string): Promise<TaskRecord> {
    return this.mutate((tasks) => {
      const task = findTask(tasks, taskId);
      const index = task.checklist.findIndex((candidate) => candidate.id === itemId);
      if (index === -1) throw new ChecklistItemNotFoundError(taskId, itemId);

      task.checklist.splice(index, 1);
      task.updatedAt = this.timestamp();
      return task;
    });
  }

  private timestamp(): string {
    return this.now().toISOString();
  }

  private async mutate<T>(operation: (tasks: TaskRecord[]) => T): Promise<T> {
    return this.exclusive(async () => {
      await this.ensureLoaded();
      const nextTasks = cloneTasks(this.tasks!);
      const result = operation(nextTasks);
      await this.persist(nextTasks);
      this.tasks = nextTasks;
      return clone(result);
    });
  }

  private exclusive<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.operationQueue.then(operation);
    this.operationQueue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  private async ensureLoaded(): Promise<void> {
    if (this.tasks !== undefined) return;

    try {
      const contents = await fs.readFile(this.filePath, "utf8");
      const parsed: unknown = JSON.parse(contents);
      const tasks = parsePersistedStore(parsed);
      const receipts = parseCreationReceipts(parsed);
      this.tasks = tasks; this.creationReceipts = receipts;
    } catch (error) {
      if (isNodeError(error) && error.code === "ENOENT") {
        this.tasks = [];
        return;
      }
      throw error;
    }
  }

  private async persist(tasks: TaskRecord[], receipts = this.creationReceipts): Promise<void> {
    const directory = path.dirname(this.filePath);
    const temporaryPath = `${this.filePath}.${process.pid}.${randomUUID()}.tmp`;
    const payload: PersistedTaskStore = {
      version: STORE_VERSION,
      tasks,
      ...(receipts.length ? { creationReceipts: receipts } : {}),
    };

    await fs.mkdir(directory, { recursive: true, mode: 0o700 });
    try {
      await fs.writeFile(temporaryPath, `${JSON.stringify(payload, null, 2)}\n`, {
        encoding: "utf8",
        mode: 0o600,
      });
      await fs.rename(temporaryPath, this.filePath);
    } catch (error) {
      await fs.unlink(temporaryPath).catch(() => undefined);
      throw error;
    }
  }
}

function parseCreationReceipts(value: unknown): CreationReceipt[] {
  if (!isObject(value) || value.creationReceipts === undefined) return [];
  if (!Array.isArray(value.creationReceipts)) throw new Error("Invalid task creation receipts");
  const keys = new Set<string>();
  return value.creationReceipts.map((entry: unknown) => {
    if (!isObject(entry) || typeof entry.key !== "string" || !/^[a-f0-9]{64}$/u.test(entry.key) ||
        typeof entry.fingerprint !== "string" || !/^[a-f0-9]{64}$/u.test(entry.fingerprint) || keys.has(entry.key)) {
      throw new Error("Invalid task creation receipt");
    }
    keys.add(entry.key);
    return { key: entry.key, fingerprint: entry.fingerprint, taskId: requireText(entry.taskId, "Task id") };
  });
}

function parsePersistedStore(value: unknown): TaskRecord[] {
  if (!isObject(value) || value.version !== STORE_VERSION || !Array.isArray(value.tasks)) {
    throw new Error("Unsupported or invalid Moshi Hub task store");
  }

  return value.tasks.map(validateTask);
}

function validateTask(value: unknown): TaskRecord {
  if (!isObject(value)) throw new Error("Invalid task record");

  const stage = value.stage;
  const priority = value.priority;
  assertStage(stage);
  assertPriority(priority);

  const createdAt = requireIsoDate(value.createdAt, "createdAt");
  const updatedAt = requireIsoDate(value.updatedAt, "updatedAt");
  const task: TaskRecord = {
    id: requireText(value.id, "Task id"),
    title: requireText(value.title, "Task title"),
    completed: value.completed === undefined ? false : requireBoolean(value.completed, "completed"),
    stage,
    priority,
    checklist: validateChecklist(value.checklist),
    createdAt,
    updatedAt,
  };

  for (const field of ["description", "repo", "sessionId"] as const) {
    if (value[field] !== undefined) task[field] = requireText(value[field], field);
  }

  return task;
}

function validateChecklist(value: unknown): TaskChecklistItem[] {
  if (!Array.isArray(value)) throw new Error("Invalid task checklist");

  const ids = new Set<string>();
  return value.map((candidate) => {
    if (!isObject(candidate) || typeof candidate.done !== "boolean") {
      throw new Error("Invalid checklist item");
    }
    const item = {
      id: requireText(candidate.id, "Checklist item id"),
      title: requireText(candidate.title, "Checklist item title"),
      done: candidate.done,
    };
    if (ids.has(item.id)) throw new Error(`Duplicate checklist item id: ${item.id}`);
    ids.add(item.id);
    return item;
  });
}

function requireIsoDate(value: unknown, field: string): string {
  const text = requireText(value, field);
  if (Number.isNaN(Date.parse(text))) throw new Error(`Invalid ${field}`);
  return text;
}

function requireBoolean(value: unknown, field: string): boolean {
  if (typeof value !== "boolean") throw new Error(`Invalid ${field}`);
  return value;
}

function requireText(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`${field} must not be empty`);
  }
  return value.trim();
}

function optionalText(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") throw new Error("Expected text");
  const normalized = value.trim();
  return normalized === "" ? undefined : normalized;
}

function assertStage(value: unknown): asserts value is TaskStage {
  if (
    typeof value !== "string" ||
    !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u.test(value)
  ) {
    throw new Error(`Invalid task stage: ${String(value)}`);
  }
}

function assertPriority(value: unknown): asserts value is TaskPriority {
  if (typeof value !== "string" || !(priorities as readonly string[]).includes(value)) {
    throw new Error(`Invalid task priority: ${String(value)}`);
  }
}

function findTask(tasks: TaskRecord[], taskId: string): TaskRecord {
  const task = tasks.find((candidate) => candidate.id === taskId);
  if (!task) throw new TaskNotFoundError(taskId);
  return task;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}

function cloneTasks(tasks: TaskRecord[]): TaskRecord[] {
  return tasks.map(clone);
}

function clone<T>(value: T): T {
  return structuredClone(value);
}
