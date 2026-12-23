import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

import {
  defaultBoardStages,
  unclassifiedTaskStage,
  type BoardStageRecord,
} from "../../shared/contracts";

const STORE_VERSION = 1;
const COLORS = ["#4fa3ff", "#a276ff", "#f2b84b", "#ff7c66", "#42d890", "#e56fc4"];

interface PersistedBoardStages {
  version: typeof STORE_VERSION;
  stages: BoardStageRecord[];
}

export interface BoardStageStoreOptions {
  dataDirectory?: string;
  fileName?: string;
  createId?: () => string;
}

export class BoardStageStore {
  readonly filePath: string;
  private readonly createId: () => string;
  private stages: BoardStageRecord[] | undefined;
  private operationQueue: Promise<void> = Promise.resolve();

  constructor(options: BoardStageStoreOptions = {}) {
    const dataDirectory =
      options.dataDirectory ??
      path.join(homedir(), "Library", "Application Support", "Moshi Hub");
    this.filePath = path.join(dataDirectory, options.fileName ?? "board-stages.json");
    this.createId = options.createId ?? randomUUID;
  }

  list(): Promise<BoardStageRecord[]> {
    return this.exclusive(async () => {
      await this.ensureLoaded();
      return cloneStages(this.stages!);
    });
  }

  create(title: string): Promise<BoardStageRecord> {
    return this.mutate((stages) => {
      const label = requireLabel(title);
      const duplicate = stages.find(
        (stage) =>
          stage.labelZh.toLocaleLowerCase() === label.toLocaleLowerCase() ||
          stage.labelEn.toLocaleLowerCase() === label.toLocaleLowerCase(),
      );
      if (duplicate) throw new Error(`Board stage already exists: ${label}`);
      const customCount = stages.filter((stage) => stage.id.startsWith("custom-")).length;
      const stage: BoardStageRecord = {
        id: `custom-${this.createId()}`,
        labelZh: label,
        labelEn: label,
        color: COLORS[customCount % COLORS.length]!,
      };
      const fallbackIndex = stages.findIndex((candidate) => candidate.id === unclassifiedTaskStage);
      stages.splice(fallbackIndex < 0 ? stages.length : fallbackIndex, 0, stage);
      return stage;
    });
  }

  move(stageId: string, beforeStageId: string): Promise<BoardStageRecord[]> {
    const id = requireId(stageId);
    const beforeId = requireId(beforeStageId);
    return this.mutate((stages) => {
      if (id === unclassifiedTaskStage) {
        throw new Error("The Uncategorized stage cannot be moved");
      }
      const sourceIndex = stages.findIndex((stage) => stage.id === id);
      const targetIndex = stages.findIndex((stage) => stage.id === beforeId);
      if (sourceIndex === -1) throw new Error(`Board stage not found: ${id}`);
      if (targetIndex === -1) throw new Error(`Board stage not found: ${beforeId}`);
      if (id === beforeId) return stages;

      const [stage] = stages.splice(sourceIndex, 1);
      const insertionIndex = stages.findIndex((candidate) => candidate.id === beforeId);
      stages.splice(insertionIndex, 0, stage!);
      return stages;
    });
  }

  rename(stageId: string, title: string, language: "zh-CN" | "en"): Promise<BoardStageRecord> {
    const id = requireId(stageId);
    const label = requireLabel(title);
    if (language !== "zh-CN" && language !== "en") {
      throw new Error("Unsupported board stage language");
    }
    return this.mutate((stages) => {
      const stage = stages.find((candidate) => candidate.id === id);
      if (!stage) throw new Error(`Board stage not found: ${id}`);
      const duplicate = stages.some(
        (candidate) =>
          candidate.id !== id &&
          (candidate.labelZh.toLocaleLowerCase() === label.toLocaleLowerCase() ||
            candidate.labelEn.toLocaleLowerCase() === label.toLocaleLowerCase()),
      );
      if (duplicate) throw new Error(`Board stage already exists: ${label}`);
      if (language === "zh-CN") stage.labelZh = label;
      else stage.labelEn = label;
      return stage;
    });
  }

  remove(stageId: string): Promise<BoardStageRecord> {
    const id = requireId(stageId);
    return this.mutate((stages) => {
      if (id === unclassifiedTaskStage) {
        throw new Error("The Uncategorized stage cannot be deleted");
      }
      const index = stages.findIndex((stage) => stage.id === id);
      if (index === -1) throw new Error(`Board stage not found: ${id}`);
      return stages.splice(index, 1)[0]!;
    });
  }

  private mutate<T>(operation: (stages: BoardStageRecord[]) => T): Promise<T> {
    return this.exclusive(async () => {
      await this.ensureLoaded();
      const next = cloneStages(this.stages!);
      const result = operation(next);
      await this.persist(next);
      this.stages = next;
      return structuredClone(result);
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
    if (this.stages !== undefined) return;
    try {
      const contents = await fs.readFile(this.filePath, "utf8");
      const parsed: unknown = JSON.parse(contents);
      if (!isRecord(parsed) || parsed.version !== STORE_VERSION || !Array.isArray(parsed.stages)) {
        throw new Error("Unsupported or invalid Moshi Hub board stage store");
      }
      const stages = parsed.stages.map(validateStage);
      if (!stages.some((stage) => stage.id === unclassifiedTaskStage)) {
        throw new Error("Board stage store is missing Uncategorized");
      }
      this.stages = stages;
    } catch (error) {
      if (isNodeError(error) && error.code === "ENOENT") {
        this.stages = cloneStages(defaultBoardStages);
        return;
      }
      throw error;
    }
  }

  private async persist(stages: BoardStageRecord[]): Promise<void> {
    const directory = path.dirname(this.filePath);
    const temporaryPath = `${this.filePath}.${process.pid}.${randomUUID()}.tmp`;
    const payload: PersistedBoardStages = { version: STORE_VERSION, stages };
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

function validateStage(value: unknown): BoardStageRecord {
  if (!isRecord(value)) throw new Error("Invalid board stage");
  return {
    id: requireId(value.id),
    labelZh: requireLabel(value.labelZh),
    labelEn: requireLabel(value.labelEn),
    color: requireColor(value.color),
  };
}

function requireId(value: unknown): string {
  if (typeof value !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u.test(value)) {
    throw new Error("Invalid board stage id");
  }
  return value;
}

function requireLabel(value: unknown): string {
  if (typeof value !== "string" || value.trim() === "" || value.length > 64 || /[\0\r\n]/u.test(value)) {
    throw new Error("Board stage name must be 1 to 64 characters");
  }
  return value.trim();
}

function requireColor(value: unknown): string {
  if (typeof value !== "string" || !/^#[0-9a-f]{6}$/iu.test(value)) {
    throw new Error("Invalid board stage color");
  }
  return value;
}

function cloneStages(stages: readonly BoardStageRecord[]): BoardStageRecord[] {
  return stages.map((stage) => ({ ...stage }));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}
