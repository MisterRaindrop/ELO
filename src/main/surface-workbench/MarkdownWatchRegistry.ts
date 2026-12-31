import fs from "node:fs";
import { posix } from "node:path";
import type { HostRecord } from "../../shared/contracts";
import {
  isValidSurfaceId,
  type MarkdownDocumentChangedEvent,
  type MarkdownWatchRequest,
  type MarkdownWatchResult,
} from "../../shared/surface-workbench";
import { markdownPath, type MarkdownDocumentService } from "./MarkdownDocumentService";

interface Subscription {
  ownerId: number;
  request: MarkdownWatchRequest;
  notify(event: MarkdownDocumentChangedEvent): void;
  group: DirectoryWatch;
}

interface TrackedFile {
  version?: string;
  subscribers: Set<Subscription>;
}

interface DirectoryWatch {
  key: string;
  host: HostRecord;
  local: boolean;
  files: Map<string, TrackedFile>;
  controller: AbortController;
  watcher?: fs.FSWatcher;
  debounce?: ReturnType<typeof setTimeout>;
  timer?: ReturnType<typeof setInterval>;
  pending?: Promise<void>;
  rescan?: boolean;
}

function subscriptionKey(ownerId: number, subscriberId: string): string {
  if (!isValidSurfaceId(subscriberId)) throw new Error("Invalid Markdown subscriber");
  return JSON.stringify([ownerId, subscriberId]);
}

/** Separate from the recursive Code index watcher. A renderer owns only its own subscriptions. */
export class MarkdownWatchRegistry {
  private readonly directories = new Map<string, DirectoryWatch>();
  private readonly subscriptions = new Map<string, Subscription>();

  constructor(private readonly documents: Pick<MarkdownDocumentService, "readVersions">) {}

  async subscribe(host: HostRecord, local: boolean, request: MarkdownWatchRequest,
    notify: Subscription["notify"], ownerId = 0): Promise<MarkdownWatchResult> {
    if (host.id !== request.hostId) throw new Error("Invalid Markdown watch host");
    const filePath = markdownPath(request.filePath);
    const key = subscriptionKey(ownerId, request.subscriberId);
    const prior = this.subscriptions.get(key);
    if (prior && prior.request.filePath === filePath && prior.request.hostId === host.id) {
      prior.notify = notify;
      return this.baseline(key, prior);
    }
    if (prior) this.remove(key, prior);
    const group = this.directory(host, local, posix.dirname(filePath));
    const file: TrackedFile = group.files.get(filePath) ?? { subscribers: new Set() };
    const sub = { ownerId, request: { hostId: host.id, filePath, subscriberId: request.subscriberId }, notify, group };
    group.files.set(filePath, file);
    file.subscribers.add(sub);
    this.subscriptions.set(key, sub);
    return this.baseline(key, sub);
  }

  private async baseline(key: string, sub: Subscription): Promise<MarkdownWatchResult> {
    const file = sub.group.files.get(sub.request.filePath)!;
    try {
      if (file.version === undefined) await this.scan(sub.group);
      if (this.subscriptions.get(key) !== sub) throw new Error("Markdown subscription cancelled");
      if (file.version === undefined) throw new Error("Markdown version unavailable");
      return { diskVersion: file.version };
    } catch (error) {
      if (this.subscriptions.get(key) === sub) this.remove(key, sub);
      throw error;
    }
  }

  private directory(host: HostRecord, local: boolean, root: string): DirectoryWatch {
    const key = JSON.stringify([host.id, root]);
    const current = this.directories.get(key);
    if (current) return current;
    const group: DirectoryWatch = { key, host, local, files: new Map(), controller: new AbortController() };
    this.directories.set(key, group);
    // Transient transport errors do not invalidate the last successful version.
    const refresh = () => { void this.scan(group).catch(() => undefined); };
    const poll = () => {
      if (group.controller.signal.aborted || group.timer) return;
      group.watcher?.close();
      group.watcher = undefined;
      // A local stat is cheap enough for a responsive fallback on systems where
      // native directory watches are unavailable (including an async EMFILE).
      group.timer = setInterval(() => { if (!group.pending) refresh(); }, local ? 1000 : 4000);
      group.timer.unref();
    };
    if (local) {
      try {
        // Watch the directory inode. Editors often replace the entire target via rename.
        group.watcher = fs.watch(root, { persistent: false }, () => {
          if (group.controller.signal.aborted) return;
          // A busy directory must not keep pushing the refresh back indefinitely.
          group.debounce ??= setTimeout(() => {
            group.debounce = undefined;
            refresh();
          }, 100);
        });
        group.watcher.on("error", poll);
      } catch {
        poll();
      }
    } else {
      poll();
    }
    return group;
  }

  private scan(group: DirectoryWatch): Promise<void> {
    if (group.pending) {
      group.rescan = true;
      return group.pending;
    }
    group.pending = this.refresh(group);
    return group.pending;
  }

  private async refresh(group: DirectoryWatch): Promise<void> {
    const { signal } = group.controller;
    // Coalesce same-tick subscriptions into one SSH stat batch. Re-snapshot the
    // union if another file is subscribed or renamed while the read is in flight.
    await Promise.resolve();
    try {
      do {
        signal.throwIfAborted();
        group.rescan = false;
        const files = [...group.files.entries()];
        const versions = await this.documents.readVersions(group.host, group.local, files.map(([path]) => path), signal);
        signal.throwIfAborted();
        files.forEach(([path, file], i) => {
          const diskVersion = versions[i];
          if (!diskVersion || group.files.get(path) !== file || file.version === diskVersion) return;
          const initial = file.version === undefined;
          file.version = diskVersion;
          if (initial) return;
          for (const sub of file.subscribers) {
            sub.notify({ ...sub.request, type: "markdown-doc-changed", diskVersion });
          }
        });
      } while (group.rescan);
    } finally {
      group.pending = undefined;
    }
  }

  unsubscribe(request: MarkdownWatchRequest, ownerId = 0): void {
    const key = subscriptionKey(ownerId, request.subscriberId);
    const sub = this.subscriptions.get(key);
    if (sub && sub.request.hostId === request.hostId && sub.request.filePath === markdownPath(request.filePath)) {
      this.remove(key, sub);
    }
  }

  private remove(key: string, sub: Subscription): void {
    this.subscriptions.delete(key);
    const { group, request } = sub;
    const file = group.files.get(request.filePath)!;
    file.subscribers.delete(sub);
    if (file.subscribers.size) return;
    group.files.delete(request.filePath);
    if (group.files.size) return;
    this.directories.delete(group.key);
    group.controller.abort();
    group.watcher?.close();
    clearTimeout(group.debounce);
    clearInterval(group.timer);
  }

  unsubscribeOwner(ownerId: number): void {
    for (const [key, sub] of this.subscriptions) if (sub.ownerId === ownerId) this.remove(key, sub);
  }

  invalidateHost(hostId: string): void {
    for (const [key, sub] of this.subscriptions) if (sub.request.hostId === hostId) this.remove(key, sub);
  }

  dispose(): void {
    for (const [key, sub] of this.subscriptions) this.remove(key, sub);
  }
}
