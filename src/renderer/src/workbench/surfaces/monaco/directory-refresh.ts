import type { RemoteDirectoryEntry, RemoteDirectoryListing } from "../../../../../shared/contracts";

export type DirectoryChange = {
  path: string;
  loading: boolean;
  entries?: RemoteDirectoryEntry[];
  error?: string | null;
};

interface Request {
  path: string;
  version: number;
  silent: boolean;
  controller?: AbortController;
  done: Promise<boolean>;
  resolve: (current: boolean) => void;
}

function nextFrame(callback: () => void): () => void {
  if (typeof requestAnimationFrame === "function" && globalThis.document?.visibilityState !== "hidden") {
    const frame = requestAnimationFrame(callback);
    return () => cancelAnimationFrame(frame);
  }
  const timeout = setTimeout(callback, 16);
  return () => clearTimeout(timeout);
}

/** One queue per host/root lifetime. Repeated invalidations share one follow-up read. */
export class DirectoryRefreshQueue {
  private readonly requests = new Map<string, Request>();
  private readonly waiting = new Set<Request>();
  private readonly changes = new Map<string, DirectoryChange>();
  private active = 0;
  private cancelFrame?: () => void;
  private disposed = false;

  constructor(
    private readonly read: (path: string, signal: AbortSignal) => Promise<RemoteDirectoryListing>,
    private readonly publish: (changes: DirectoryChange[]) => void,
    private readonly concurrency = 4,
  ) {}

  refresh(path: string, silent = false): Promise<boolean> {
    if (this.disposed) return Promise.resolve(false);
    let request = this.requests.get(path);
    if (!request) {
      let resolve!: Request["resolve"];
      const done = new Promise<boolean>(finish => { resolve = finish; });
      request = { path, version: 0, silent, done, resolve };
      this.requests.set(path, request);
    }
    request.version++;
    request.silent &&= silent;
    // Replace even a completed result waiting for the next paint.
    this.changes.set(path, { path, loading: true, error: request.silent ? undefined : null });
    if (!request.controller) this.waiting.add(request);
    this.pump();
    this.schedule();
    return request.done;
  }

  cancelSubtree(path: string, includeRoot = true): void {
    const prefix = path === "/" ? "/" : path + "/";
    for (const [dir, request] of this.requests) {
      if (dir === path ? !includeRoot : !dir.startsWith(prefix)) continue;
      this.cancel(request);
      this.changes.set(dir, { path: dir, loading: false });
    }
    if (this.changes.size) this.schedule();
  }

  dispose(): void {
    this.disposed = true;
    this.cancelFrame?.();
    this.changes.clear();
    for (const request of this.requests.values()) this.cancel(request);
  }

  private cancel(request: Request): void {
    this.requests.delete(request.path);
    this.waiting.delete(request);
    request.controller?.abort();
    request.resolve(false);
  }

  private pump(): void {
    while (this.active < this.concurrency && this.waiting.size) {
      const request = this.waiting.values().next().value!;
      this.waiting.delete(request);
      this.active++;
      void this.run(request);
    }
  }

  private async run(request: Request): Promise<void> {
    const { path, version } = request;
    const controller = new AbortController();
    request.controller = controller;
    let change: DirectoryChange;
    try {
      const listing = await this.read(path, controller.signal);
      change = { path, loading: false, entries: listing.entries ?? [], error: request.silent ? undefined : null };
    } catch (error) {
      change = { path, loading: false };
      if (!request.silent) change.error = error instanceof Error ? error.message : String(error);
    }
    this.active--;
    request.controller = undefined;
    if (this.disposed) return;
    if (this.requests.get(path) === request) {
      if (version !== request.version) this.waiting.add(request);
      else this.changes.set(path, change);
    }
    this.schedule();
  }

  private schedule(): void {
    this.cancelFrame ??= nextFrame(() => {
      this.cancelFrame = undefined;
      const changes = Array.from(this.changes.values());
      this.changes.clear();
      for (const change of changes) {
        if (change.loading) continue;
        this.requests.get(change.path)?.resolve(true);
        this.requests.delete(change.path);
      }
      if (changes.length) this.publish(changes);
      this.pump();
    });
  }
}
