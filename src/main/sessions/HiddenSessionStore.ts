import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

const STORE_VERSION = 1;

interface PersistedHiddenSessions {
  version: typeof STORE_VERSION;
  sessionIds: string[];
}

export interface HiddenSessionStoreOptions {
  dataDirectory?: string;
  fileName?: string;
}

/**
 * Hub-local suppression list for remotely discovered ccmux sessions.
 * Hiding a row here never changes or stops the remote tmux session.
 */
export class HiddenSessionStore {
  readonly filePath: string;
  private sessionIds: Set<string> | undefined;
  private operationQueue: Promise<void> = Promise.resolve();

  constructor(options: HiddenSessionStoreOptions = {}) {
    const dataDirectory =
      options.dataDirectory ??
      path.join(homedir(), "Library", "Application Support", "Moshi Hub");
    this.filePath = path.join(dataDirectory, options.fileName ?? "hidden-sessions.json");
  }

  list(): Promise<string[]> {
    return this.exclusive(async () => {
      await this.ensureLoaded();
      return [...this.sessionIds!];
    });
  }

  hide(sessionId: string): Promise<void> {
    return this.mutate((sessionIds) => sessionIds.add(requireSessionId(sessionId)));
  }

  show(sessionId: string): Promise<void> {
    return this.mutate((sessionIds) => sessionIds.delete(requireSessionId(sessionId)));
  }

  removeHost(hostId: string): Promise<void> {
    const prefix = `ccmux:${encodeURIComponent(requireSessionId(hostId))}:`;
    return this.mutate((sessionIds) => {
      for (const sessionId of sessionIds) {
        if (sessionId.startsWith(prefix)) sessionIds.delete(sessionId);
      }
    });
  }

  private mutate(operation: (sessionIds: Set<string>) => unknown): Promise<void> {
    return this.exclusive(async () => {
      await this.ensureLoaded();
      const next = new Set(this.sessionIds!);
      operation(next);
      await this.persist(next);
      this.sessionIds = next;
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
    if (this.sessionIds !== undefined) return;
    try {
      const contents = await fs.readFile(this.filePath, "utf8");
      const parsed: unknown = JSON.parse(contents);
      if (
        !isRecord(parsed) ||
        parsed.version !== STORE_VERSION ||
        !Array.isArray(parsed.sessionIds)
      ) {
        throw new Error("Unsupported or invalid Moshi Hub hidden session store");
      }
      this.sessionIds = new Set(parsed.sessionIds.map(requireSessionId));
    } catch (error) {
      if (isNodeError(error) && error.code === "ENOENT") {
        this.sessionIds = new Set();
        return;
      }
      throw error;
    }
  }

  private async persist(sessionIds: Set<string>): Promise<void> {
    const directory = path.dirname(this.filePath);
    const temporaryPath = this.filePath + "." + process.pid + "." + randomUUID() + ".tmp";
    const payload: PersistedHiddenSessions = {
      version: STORE_VERSION,
      sessionIds: [...sessionIds].sort(),
    };
    await fs.mkdir(directory, { recursive: true, mode: 0o700 });
    try {
      await fs.writeFile(temporaryPath, JSON.stringify(payload, null, 2) + "\n", {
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

function requireSessionId(value: unknown): string {
  if (
    typeof value !== "string" ||
    value.trim() === "" ||
    value.length > 4_096 ||
    /[\0\r\n]/u.test(value)
  ) {
    throw new Error("Invalid hidden session id");
  }
  return value.trim();
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}
