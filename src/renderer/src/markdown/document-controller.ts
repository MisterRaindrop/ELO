import type { Text } from "@codemirror/state";
import {
  surfaceWorkbenchChannels as ch,
  type MarkdownAssetRequest, type MarkdownAssetResult, type MarkdownDocumentChangedEvent,
  type MarkdownDocumentRequest, type MarkdownDocumentResult, type MarkdownSaveRequest,
  type MarkdownSaveResult, type MarkdownWatchRequest, type MarkdownWatchResult,
} from "../../../shared/surface-workbench";

export interface MarkdownDocumentClient {
  read(request: MarkdownDocumentRequest): Promise<MarkdownDocumentResult>;
  save(request: MarkdownSaveRequest): Promise<MarkdownSaveResult>;
  asset(request: MarkdownAssetRequest): Promise<MarkdownAssetResult>;
  watchStart(request: MarkdownWatchRequest): Promise<MarkdownWatchResult>;
  watchStop(request: MarkdownWatchRequest): Promise<void>;
  onChange(listener: (event: MarkdownDocumentChangedEvent) => void): () => void;
}

export const workbenchMarkdownClient: MarkdownDocumentClient = {
  read: request => window.moshi.invoke(ch.markdownDocumentRead, request),
  save: request => window.moshi.invoke(ch.markdownDocumentSave, request),
  asset: request => window.moshi.invoke(ch.markdownAssetRead, request),
  watchStart: request => window.moshi.invoke(ch.markdownWatchStart, request),
  watchStop: request => window.moshi.invoke(ch.markdownWatchStop, request),
  onChange: listener => window.moshi.onSurfaceWorkbench?.(event => {
    if (event.type === "markdown-doc-changed") listener(event);
  }) ?? (() => {}),
};

export type MarkdownMode = "live" | "source";
export interface MarkdownTransfer {
  draft: string;
  diskVersion: string;
  dirty: boolean;
  mode: MarkdownMode;
  outlineOpen: boolean;
  scrollLine: number;
  scrollTop?: number;
  viewportWidth?: number;
  cursor: { anchor: number; head: number };
}

// CM's immutable text tree shares unchanged lines. Avoid flattening multi-MiB
// documents on every keystroke. Only serialize for IPC or comparison with a string.
function matches(a: string | Text, b?: string | Text): boolean {
  if (b === undefined || a.length !== b.length) return false;
  return typeof a !== "string" && typeof b !== "string" ? a.eq(b) : a.toString() === b.toString();
}

type Conflict = { diskVersion: string; diskContent?: string | null; modifiedAt?: number };
interface Snapshot {
  ready: boolean;
  loading: boolean;
  saving: boolean;
  dirty: boolean;
  diskVersion: string;
  conflict?: Conflict;
  error?: "binary" | "too-large" | "read" | "save";
  watchFailed?: boolean;
  revision: number;
}

/** One lifetime per tab. Only changes of the disk baseline and status need a React render. */
export class MarkdownDocumentController {
  private snapshot: Snapshot;
  private text: string | Text;
  private baseline?: string | Text;
  private changes = 0;
  private epoch = 0;
  private readId = 0;
  private listeners = new Set<() => void>();
  private watch?: MarkdownWatchRequest;
  private removeListener?: () => void;
  private autoTimer?: ReturnType<typeof setTimeout>;
  private pendingVersion?: string;
  private ignoredVersion?: string;
  private writing?: Promise<void>;
  private queued?: { force: boolean };
  private autoSave = false;
  private composing = false;

  constructor(readonly client: MarkdownDocumentClient, readonly document: MarkdownDocumentRequest, initial?: MarkdownTransfer) {
    this.text = initial?.draft ?? "";
    this.baseline = initial?.dirty ? undefined : this.text;
    this.snapshot = {
      ready: !!initial, dirty: initial?.dirty ?? false, loading: !initial, saving: false,
      diskVersion: initial?.diskVersion ?? "", revision: 0,
    };
  }

  get content(): string { return this.text.toString(); }
  getSnapshot = (): Snapshot => this.snapshot;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };
  private update(next: Partial<Snapshot>): void {
    this.snapshot = { ...this.snapshot, ...next };
    for (const listener of this.listeners) listener();
  }

  async start(): Promise<void> {
    const epoch = ++this.epoch;
    const watch = this.watch = { ...this.document, subscriberId: crypto.randomUUID() };
    // Install the listener first, but don't make initial display wait an extra
    // SSH round trip. Reconcile the watch baseline after both operations finish.
    let baseline: Promise<MarkdownWatchResult | undefined>;
    try {
      this.removeListener = this.client.onChange(event => {
        if (epoch === this.epoch && event.subscriberId === watch.subscriberId &&
            event.hostId === watch.hostId && event.filePath === watch.filePath) this.changed(event.diskVersion);
      });
      baseline = this.client.watchStart(watch).catch(() => {
        if (epoch === this.epoch) this.update({ watchFailed: true });
        return undefined;
      });
    } catch {
      this.update({ watchFailed: true });
      baseline = Promise.resolve(undefined);
    }
    const [result] = await Promise.all([baseline, this.snapshot.ready ? undefined : this.reload()]);
    if (epoch !== this.epoch) return;
    if (this.snapshot.ready && result?.diskVersion) this.changed(result.diskVersion);
    this.scheduleSave();
  }

  dispose(): void {
    this.epoch++;
    this.readId++;
    clearTimeout(this.autoTimer);
    this.removeListener?.();
    this.removeListener = undefined;
    if (this.watch) void this.client.watchStop(this.watch).catch(() => undefined);
    this.watch = undefined;
    this.queued = undefined;
  }

  edit(text: string | Text): void {
    if (text === this.text) return;
    this.text = text;
    this.changes++;
    const dirty = !matches(text, this.baseline);
    if (dirty !== this.snapshot.dirty) this.update({ dirty });
    if (!dirty && this.snapshot.conflict && !this.snapshot.saving) {
      // Undoing the last local edit makes a pending disk change safe to load.
      this.changed(this.snapshot.conflict.diskVersion);
    }
    this.scheduleSave();
  }

  setComposing(active: boolean): void {
    this.composing = active;
    if (!active) this.consumePending();
    this.scheduleSave();
  }

  setAutoSave(enabled: boolean): void {
    this.autoSave = enabled;
    this.scheduleSave();
  }

  private scheduleSave(): void {
    clearTimeout(this.autoTimer);
    if (this.autoSave && this.snapshot.dirty && !this.snapshot.conflict && !this.ignoredVersion && !this.composing) {
      this.autoTimer = setTimeout(() => { void this.save(); }, 900);
    }
  }

  private changed(version: string): void {
    if (this.snapshot.saving || this.snapshot.loading || this.composing) {
      this.pendingVersion = version;
    } else if (version !== this.snapshot.diskVersion && version !== this.ignoredVersion) {
      if (this.snapshot.dirty) {
        clearTimeout(this.autoTimer);
        if (this.snapshot.conflict?.diskVersion !== version) this.update({ conflict: { diskVersion: version } });
      } else void this.reload();
    }
  }

  private consumePending(): void {
    const version = this.pendingVersion;
    this.pendingVersion = undefined;
    if (version) this.changed(version);
  }

  ignore(): void {
    clearTimeout(this.autoTimer);
    this.ignoredVersion = this.snapshot.conflict?.diskVersion;
    this.update({ conflict: undefined });
  }

  async reload(): Promise<void> {
    if (this.snapshot.saving || this.composing) return;
    const id = ++this.readId;
    const changes = this.changes;
    clearTimeout(this.autoTimer);
    this.update({ loading: true, error: undefined });
    try {
      const doc = await this.client.read(this.document);
      if (id !== this.readId) return;
      if (doc.kind !== "text") {
        this.update({ error: doc.kind });
      } else if (changes !== this.changes || this.composing) {
        // A clean external refresh can race the very first local keystroke.
        if (doc.diskVersion !== this.snapshot.diskVersion) this.pendingVersion = doc.diskVersion;
      } else {
        this.baseline = this.text = doc.content;
        this.ignoredVersion = undefined;
        this.update({
          ready: true, dirty: false, conflict: undefined, diskVersion: doc.diskVersion, revision: this.snapshot.revision + 1,
        });
      }
    } catch {
      if (id === this.readId) this.update({ error: "read" });
    } finally {
      if (id === this.readId) {
        this.update({ loading: false });
        this.consumePending();
        if (changes !== this.changes) this.scheduleSave();
      }
    }
  }

  save(force = false): Promise<void> {
    clearTimeout(this.autoTimer);
    if (this.writing) {
      this.queued = { force };
      return this.writing;
    }
    if (!this.snapshot.ready || this.composing || !this.snapshot.dirty || this.snapshot.loading ||
        (this.snapshot.conflict && !force)) return Promise.resolve();
    const epoch = this.epoch;
    this.writing = this.write(force, epoch).finally(async () => {
      this.writing = undefined;
      if (epoch !== this.epoch) return;
      const queued = this.queued;
      this.queued = undefined;
      this.update({ saving: false });
      this.consumePending();
      if (queued) await this.save(queued.force);
    });
    return this.writing;
  }

  private async write(force: boolean, epoch: number): Promise<void> {
    const content = this.text;
    this.update({ saving: true, error: undefined });
    try {
      const result = await this.client.save({
        ...this.document, content: content.toString(), expectedDiskVersion: this.snapshot.diskVersion, forceOverwrite: force,
      });
      if (epoch !== this.epoch) return;
      if (result.ok) {
        this.baseline = content;
        this.ignoredVersion = undefined;
        this.update({ dirty: !matches(this.text, content), diskVersion: result.diskVersion, conflict: undefined });
      } else if (result.kind === "conflict") {
        this.update({ conflict: result });
      } else this.update({ error: result.kind });
    } catch {
      if (epoch === this.epoch) this.update({ error: "save" });
    }
  }
}
