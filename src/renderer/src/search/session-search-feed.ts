// A conversation found by 对话搜索, shown read-only in the chat view: its pages come from the
// Agent's own record on its computer (as a structured chat's earlier rows do); nothing is sent.
import type { Language } from "../../../shared/contracts";
import { sessionSearchChannels, type SessionSearchHit, type SessionSearchTranscriptPage } from "../../../shared/session-search";
import type { ChatEvent, ChatFeed, ChatSnapshot } from "../chat/chat-feed";

type Invoke = <T>(channel: string, payload?: unknown) => Promise<T>;

/** An IPC error as the user should read it (without Electron's "Error invoking remote method…"). */
const userError = (error: unknown): string =>
  (error instanceof Error ? error.message : String(error)).replace(/^Error invoking remote method '[^']+': (?:Error: )?/u, "");

export class SessionSearchTranscriptFeed implements ChatFeed {
  private readonly listeners = new Set<(snapshot: ChatSnapshot) => void>();
  private current: ChatSnapshot;
  private earlier: SessionSearchTranscriptPage["earlier"];
  private started = false;
  private loading = false;
  private disposed = false;
  private readonly readOnly: string;
  private readonly empty: string;

  constructor(private readonly hit: SessionSearchHit, language: Language, private readonly invoke: Invoke) {
    const zh = language === "zh-CN";
    this.readOnly = zh ? "只读：这段对话没有在 ELO 里运行。要接着做，点上方的「在终端里继续」。" : "Read-only: this conversation is not running in ELO. To go on with it, use Continue in terminal above.";
    this.empty = zh ? "这段对话里没有能显示的消息。" : "Nothing in this conversation can be shown.";
    this.current = { agent: hit.agent, status: "starting", reason: zh ? "正在读取对话记录…" : "Reading the conversation…", events: [], hasEarlier: false };
  }

  subscribe(listener: (snapshot: ChatSnapshot) => void): () => void {
    this.listeners.add(listener);
    listener(this.current);
    if (!this.started) {
      this.started = true;
      void this.load();
    }
    return () => this.listeners.delete(listener);
  }

  private emit(next: ChatSnapshot): void {
    if (this.disposed) return;
    this.current = next;
    for (const listener of this.listeners) listener(next);
  }

  private request(before?: SessionSearchTranscriptPage["earlier"]): Promise<SessionSearchTranscriptPage> {
    return this.invoke<SessionSearchTranscriptPage>(sessionSearchChannels.transcript, {
      source: this.hit.source,
      agent: this.hit.agent,
      sessionId: this.hit.sessionId,
      ...(this.hit.cwd ? { cwd: this.hit.cwd } : {}),
      ...(this.hit.path.startsWith("/") ? { path: this.hit.path } : {}),
      ...(before ? { before } : {}),
    });
  }

  private async load(): Promise<void> {
    try {
      const page = await this.request();
      this.earlier = page.earlier;
      this.emit({
        agent: this.hit.agent,
        ...(page.model ? { model: page.model } : {}),
        status: "idle",
        cannotSend: this.readOnly,
        ...(page.events.length || page.earlier ? {} : { reason: this.empty }),
        events: page.events,
        hasEarlier: Boolean(page.earlier),
      });
    } catch (error) {
      this.emit({ agent: this.hit.agent, status: "unavailable", reason: userError(error), events: [], hasEarlier: false });
    }
  }

  async loadEarlier(): Promise<void> {
    const before = this.earlier;
    if (!before || this.loading) return;
    this.loading = true;
    try {
      const page = await this.request(before);
      this.earlier = page.earlier;
      // Pages never overlap (each ends where the later one starts), but an id seen already is not repeated.
      const seen = new Set(this.current.events.map((event) => event.id));
      const added: ChatEvent[] = page.events.filter((event) => !seen.has(event.id));
      this.emit({ ...this.current, events: [...added, ...this.current.events], hasEarlier: Boolean(page.earlier) });
    } finally {
      this.loading = false;
    }
  }

  send(): Promise<void> {
    return Promise.reject(new Error(this.readOnly));
  }

  answer(): Promise<void> {
    return Promise.reject(new Error(this.readOnly));
  }

  stop(): Promise<void> {
    return Promise.reject(new Error(this.readOnly));
  }

  dispose(): void {
    this.disposed = true;
    this.listeners.clear();
  }
}
