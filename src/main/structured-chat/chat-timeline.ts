// The rows of one structured chat as main keeps them, and the patches that tell the window what
// changed since the last one. Rows are appended as the Agent works, updated in place (streamed
// text, a tool's output), and prepended when earlier history is read from the Agent's record.
// Bounded: the oldest rows are dropped past MAX_ROWS (or MAX_TOTAL_CHARS); each row's text is
// clipped.
import type { ChatInteractionAnswer, ChatPromptAnswerOutcome } from "../../shared/chat-interaction";
import type { ChatEvent, ChatPrompt } from "../../shared/structured-chat";

/** Rows kept while the conversation grows; older ones are dropped. */
export const MAX_ROWS = 3_000;
/** Rows kept at most, earlier history included; past it no earlier page is read. */
export const MAX_ROWS_WITH_HISTORY = 6_000;
export const MAX_TOTAL_CHARS = 16_000_000;
/** A user or assistant message (Markdown). */
export const MAX_MESSAGE_CHARS = 64_000;
/** A tool's input or output, as the phone's chat view clips them. */
export const MAX_TOOL_CHARS = 24_000;

export function clipText(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

function clipEvent(event: ChatEvent): ChatEvent {
  const max = event.kind === "tool" || event.kind === "result" ? MAX_TOOL_CHARS : MAX_MESSAGE_CHARS;
  return event.text.length > max ? { ...event, text: clipText(event.text, max) } : event;
}

function eventChars(event: ChatEvent): number {
  const attachmentChars = event.attachments?.reduce((sum, file) =>
    sum + file.id.length + file.name.length + (file.hostPath?.length ?? 0) + (file.thumbnailDataUrl?.length ?? 0), 0) ?? 0;
  return event.text.length + attachmentChars + (event.turnActivity ? JSON.stringify(event.turnActivity).length : 0);
}

export interface TimelinePatch {
  reset: boolean;
  upsert: ChatEvent[];
  prepend: ChatEvent[];
  remove: string[];
}

export class ChatTimeline {
  private rows: ChatEvent[] = [];
  private index = new Map<string, number>();
  /** Where history rows begin in the Agent's record, for reading the page before them. */
  private offsets = new Map<string, number>();
  private totalChars = 0;
  private dirty = new Set<string>();
  /** Rows added since the last patch (the window has not seen them). */
  private added = new Set<string>();
  private removed = new Set<string>();
  private prepended: ChatEvent[] = [];
  private resetPending = false;
  /** The page of the Agent's record before the oldest history row, when there is one. */
  earlier?: { identity: string; start: number };

  get events(): readonly ChatEvent[] {
    return this.rows;
  }

  get size(): number {
    return this.rows.length;
  }

  get hasEarlier(): boolean {
    return !!this.earlier && this.earlier.start > 0 && this.rows.length < MAX_ROWS_WITH_HISTORY;
  }

  get(id: string): ChatEvent | undefined {
    const at = this.index.get(id);
    return at === undefined ? undefined : this.rows[at];
  }

  has(id: string): boolean {
    return this.index.has(id);
  }

  /** Appends a new row, or replaces the row with the same id where it is. */
  upsert(event: ChatEvent): void {
    const clipped = clipEvent(event);
    const at = this.index.get(clipped.id);
    if (at === undefined) {
      this.rows.push(clipped);
      this.index.set(clipped.id, this.rows.length - 1);
      this.totalChars += eventChars(clipped);
      this.dirty.add(clipped.id);
      this.added.add(clipped.id);
      this.trim();
      return;
    }
    const previous = this.rows[at];
    this.totalChars += eventChars(clipped) - eventChars(previous);
    this.rows[at] = {
      ...clipped,
      ...(previous.startedAt !== undefined ? { startedAt: previous.startedAt } : {}),
      ...(previous.turnId !== undefined && clipped.turnId === undefined ? { turnId: previous.turnId } : {}),
    };
    this.dirty.add(clipped.id);
  }

  /** Changes an existing row; false when there is none. */
  update(id: string, change: (event: ChatEvent) => ChatEvent): boolean {
    const current = this.get(id);
    if (!current) return false;
    this.upsert(change(current));
    return true;
  }

  /** Adds streamed text to a row, made with `start` when it does not exist yet. */
  appendText(id: string, text: string, start: Omit<ChatEvent, "id" | "text">): void {
    const current = this.get(id);
    this.upsert(current ? { ...current, text: current.text + text } : { ...start, id, text });
  }

  /** Rows read from the Agent's record, older than everything shown. `offsets[i]` is where row i's record begins. */
  prepend(events: readonly ChatEvent[], offsets: readonly number[], earlier: { identity: string; start: number } | undefined): void {
    // Same ids as the shown rows would be a page read twice; only the new ones go in.
    const seen = new Set<string>();
    const page: Array<{ event: ChatEvent; offset: number | undefined }> = [];
    events.forEach((event, at) => {
      if (this.index.has(event.id) || seen.has(event.id)) return;
      seen.add(event.id);
      page.push({ event: clipEvent(event), offset: offsets[at] });
    });
    // Within the bounds, the newest rows of the page are kept; nothing older is read after them.
    let rowsLeft = Math.max(0, MAX_ROWS_WITH_HISTORY - this.rows.length);
    let charsLeft = Math.max(0, MAX_TOTAL_CHARS - this.totalChars);
    let first = page.length;
    while (first > 0 && rowsLeft > 0 && charsLeft >= eventChars(page[first - 1].event)) {
      first -= 1;
      rowsLeft -= 1;
      charsLeft -= eventChars(page[first].event);
    }
    const kept = page.slice(first);
    const fresh = kept.map((item) => item.event);
    for (const item of kept) if (item.offset !== undefined) this.offsets.set(item.event.id, item.offset);
    this.rows = [...fresh, ...this.rows];
    this.reindex();
    this.totalChars += fresh.reduce((sum, event) => sum + eventChars(event), 0);
    this.prepended = [...fresh, ...this.prepended];
    this.earlier = first === 0 ? earlier : undefined;
  }

  /** Replaces every row (the first read of a stopped chat's history); the window takes a new snapshot. */
  replaceAll(events: readonly ChatEvent[], offsets: readonly number[], earlier: { identity: string; start: number } | undefined): void {
    this.rows = [];
    this.index.clear();
    this.offsets.clear();
    this.totalChars = 0;
    this.dirty.clear();
    this.added.clear();
    this.removed.clear();
    this.prepended = [];
    this.resetPending = true;
    this.prepend(events, offsets, earlier);
    this.prepended = [];
  }

  /** What changed since the last call; undefined when nothing did. */
  takePatch(): TimelinePatch | undefined {
    if (!this.resetPending && this.dirty.size === 0 && this.removed.size === 0 && this.prepended.length === 0) return undefined;
    const patch: TimelinePatch = {
      reset: this.resetPending,
      // A row added and dropped again since the last patch is not sent.
      upsert: this.resetPending ? [] : [...this.dirty].flatMap((id) => {
        const event = this.get(id);
        return event ? [event] : [];
      }),
      prepend: this.resetPending ? [] : this.prepended,
      remove: this.resetPending ? [] : [...this.removed],
    };
    this.resetPending = false;
    this.dirty.clear();
    this.added.clear();
    this.removed.clear();
    this.prepended = [];
    return patch;
  }

  private trim(): void {
    if (this.rows.length <= MAX_ROWS && this.totalChars <= MAX_TOTAL_CHARS) return;
    // Dropped in a batch, so a long conversation does not reindex on every row.
    let drop = Math.max(0, this.rows.length - (MAX_ROWS - 200));
    let chars = this.totalChars;
    for (let at = 0; at < drop; at += 1) chars -= eventChars(this.rows[at]);
    while (chars > MAX_TOTAL_CHARS * 0.9 && drop < this.rows.length - 1) {
      chars -= eventChars(this.rows[drop]);
      drop += 1;
    }
    const gone = this.rows.splice(0, drop);
    this.totalChars = chars;
    const unsent = new Set([...this.added, ...this.prepended.map((event) => event.id)]);
    for (const event of gone) {
      this.offsets.delete(event.id);
      this.dirty.delete(event.id);
      this.added.delete(event.id);
      // The window never saw a row added since the last patch; only shown rows are removed there.
      if (!unsent.has(event.id)) this.removed.add(event.id);
    }
    const goneIds = new Set(gone.map((event) => event.id));
    this.prepended = this.prepended.filter((event) => !goneIds.has(event.id));
    this.reindex();
    // The page before the oldest kept history row can still be read; once live rows go, it cannot.
    const first = this.rows[0];
    const offset = first ? this.offsets.get(first.id) : undefined;
    this.earlier = offset !== undefined && this.earlier ? { identity: this.earlier.identity, start: offset } : undefined;
  }

  private reindex(): void {
    this.index.clear();
    this.rows.forEach((event, at) => this.index.set(event.id, at));
  }
}

/** A prompt the Agent waits on, and how to answer it. */
export interface PendingPrompt {
  prompt: ChatPrompt;
  /** Throws a user-facing Error for an answer that does not fit the prompt; may return explicit receipt semantics. */
  answer(
    optionIds: readonly string[],
    text: string | undefined,
    structured?: ChatInteractionAnswer,
  ): ChatPromptAnswerOutcome | boolean | void;
}

/** Prompts in the order the Agent asked; the window shows the first. */
export class PromptQueue {
  private items: PendingPrompt[] = [];

  get current(): PendingPrompt | undefined {
    return this.items[0];
  }

  get size(): number {
    return this.items.length;
  }

  add(prompt: PendingPrompt): void {
    this.items.push(prompt);
  }

  /** Puts a prompt where an answered one was (the next question of the same request). */
  replace(id: string, next: PendingPrompt): void {
    const at = this.items.findIndex((item) => item.prompt.id === id);
    if (at === -1) this.items.unshift(next);
    else this.items[at] = next;
  }

  find(id: string): PendingPrompt | undefined {
    return this.items.find((item) => item.prompt.id === id);
  }

  remove(id: string): boolean {
    const before = this.items.length;
    this.items = this.items.filter((item) => item.prompt.id !== id);
    return this.items.length !== before;
  }

  clear(): void {
    this.items = [];
  }
}
