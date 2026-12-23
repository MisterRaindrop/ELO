const candidateCommitKeys = new Set(["Enter", "Tab", " "]);
const cleanupDelayMs = 40;
const candidateWindowMs = 250;
const inputWindowMs = 500;
const pairedInputWindowMs = 20;

interface PendingInput {
  text: string;
  remainingText: string;
  suppressFirst: boolean;
  forwarded: boolean;
  expiresAt: number;
  armedAt: number;
  generation: number;
  fromCompositionEnd: boolean;
  pairedInputSeen: boolean;
}

/**
 * Works around Chromium/xterm IME edge cases without taking over normal keyboard input.
 *
 * Some macOS IMEs keep keyCode 229 active while they also expose their pre-edit text through the
 * hidden xterm textarea. xterm can then forward the pre-edit text once and forward the same text a
 * second time when Tab, Space or Enter commits the candidate. The hidden textarea may also retain
 * a completed dictation and replay it during a later IME event, or poison xterm's next
 * `_compositionPosition.start` when a second dictation turn starts within 40 ms and replaces the
 * textarea contents.
 */
export class ImeInputGuard {
  private readonly abortController = new AbortController();
  private composing = false;
  private generation = 0;
  private lastCandidateKeyAt = 0;
  private uncommittedTail = "";
  private pendingInput: PendingInput | undefined;
  private cleanupTimer: number | undefined;

  constructor(
    private readonly eventRoot: HTMLElement,
    private readonly textarea: HTMLTextAreaElement,
    private readonly now: () => number = Date.now,
    /** Told each time the hidden textarea is emptied (for the development trace). */
    private readonly onTextareaCleared?: () => void,
  ) {
    const options = { capture: true, signal: this.abortController.signal };
    eventRoot.addEventListener("keydown", this.handleKeyDown, options);
    eventRoot.addEventListener("keyup", this.handleKeyUp, options);
    eventRoot.addEventListener("compositionstart", this.handleCompositionStart, options);
    eventRoot.addEventListener("compositionend", this.handleCompositionEnd, options);
    eventRoot.addEventListener("input", this.handleInput, options);
  }

  shouldForward(data: string): boolean {
    const now = this.now();
    const pending = this.pendingInput;
    if (pending && pending.expiresAt < now) {
      this.pendingInput = undefined;
    } else if (pending) {
      if (data === pending.text) {
        if (pending.suppressFirst && !pending.forwarded) {
          pending.forwarded = true;
          pending.remainingText = "";
          this.uncommittedTail = "";
          this.scheduleTextareaCleanup(pending.generation);
          return false;
        }
        if (pending.forwarded) {
          this.scheduleTextareaCleanup(pending.generation);
          return false;
        }
        pending.forwarded = true;
        pending.remainingText = "";
        this.uncommittedTail = "";
        this.scheduleTextareaCleanup(pending.generation);
        return true;
      }

      if (
        !pending.forwarded &&
        data.length > 0 &&
        pending.remainingText.length > 0 &&
        pending.remainingText.startsWith(data)
      ) {
        pending.remainingText = pending.remainingText.slice(data.length);
        if (pending.remainingText.length === 0) {
          pending.forwarded = true;
          this.uncommittedTail = "";
        }
        this.scheduleTextareaCleanup(pending.generation);
        return !pending.suppressFirst;
      }
    }

    if (data === " ") {
      this.lastCandidateKeyAt = 0;
    }

    this.rememberUncommittedData(data);
    return true;
  }

  /**
   * Cancels timers and clears transient IME state (e.g. when the terminal switches connections
   * or reconnects) while keeping listeners attached for the lifetime of the terminal.
   */
  reset(): void {
    this.clearCleanupTimer();
    this.composing = false;
    this.generation += 1;
    this.lastCandidateKeyAt = 0;
    this.uncommittedTail = "";
    this.pendingInput = undefined;
    if (this.textarea.value.length > 0) {
      this.textarea.value = "";
      this.textarea.setSelectionRange(0, 0);
      this.onTextareaCleared?.();
    }
  }

  dispose(): void {
    this.abortController.abort();
    this.clearCleanupTimer();
  }

  private clearCleanupTimer(): void {
    if (this.cleanupTimer !== undefined) {
      window.clearTimeout(this.cleanupTimer);
      this.cleanupTimer = undefined;
    }
  }

  private readonly handleKeyDown = (event: KeyboardEvent): void => {
    if (event.repeat || event.ctrlKey || event.metaKey || event.altKey) return;
    if (candidateCommitKeys.has(event.key)) {
      this.lastCandidateKeyAt = this.now();
    }
  };

  private readonly handleKeyUp = (event: KeyboardEvent): void => {
    if (candidateCommitKeys.has(event.key)) {
      this.lastCandidateKeyAt = 0;
    }
  };

  private readonly handleCompositionStart = (): void => {
    const hasUnforwardedPending =
      this.pendingInput !== undefined &&
      !this.pendingInput.forwarded &&
      this.pendingInput.expiresAt >= this.now();
    const canClearStaleTextarea = this.textarea.value.length > 0 && !hasUnforwardedPending;

    this.clearCleanupTimer();
    this.composing = true;
    this.generation += 1;
    this.lastCandidateKeyAt = 0;
    this.uncommittedTail = "";
    if (!hasUnforwardedPending) {
      this.pendingInput = undefined;
    }

    // Clear stale already-forwarded text before xterm's bubble-phase compositionstart reads
    // `textarea.value.length` as `_compositionPosition.start`.
    if (canClearStaleTextarea) {
      this.textarea.value = "";
      this.textarea.setSelectionRange(0, 0);
      this.onTextareaCleared?.();
    }
  };

  private readonly handleCompositionEnd = (event: CompositionEvent): void => {
    this.composing = false;
    if (event.data) {
      this.armInput(event.data, { fromCompositionEnd: true });
      return;
    }
    if (this.textarea.value.length > 0) {
      this.generation += 1;
      this.scheduleTextareaCleanup(this.generation);
    }
  };

  private readonly handleInput = (event: Event): void => {
    const inputEvent = event as InputEvent;
    if (inputEvent.isComposing || !inputEvent.data) return;

    const { inputType, data } = inputEvent;
    const now = this.now();
    const pending = this.pendingInput;

    // Companion input event immediately following `compositionend` for the same commit:
    // preserve `forwarded` and `suppressFirst` instead of overwriting the pending transaction.
    if (
      pending &&
      pending.fromCompositionEnd &&
      !pending.pairedInputSeen &&
      pending.expiresAt >= now &&
      pending.text === data &&
      (inputType === "insertFromComposition" ||
        inputType === "insertFromDictation" ||
        inputType === "insertReplacementText" ||
        (inputType === "insertText" && now - pending.armedAt <= pairedInputWindowMs))
    ) {
      pending.pairedInputSeen = true;
      this.scheduleTextareaCleanup(pending.generation);
      return;
    }

    // Standalone dictation/replacement events are not consumed by xterm's `_inputEvent`
    // (which only handles `insertText`). Avoid corrupting pending state or candidate keys.
    if (inputType === "insertFromDictation" || inputType === "insertReplacementText") {
      const hasUnforwardedPending =
        pending !== undefined && !pending.forwarded && pending.expiresAt >= now;
      if (!this.composing && !hasUnforwardedPending && this.textarea.value.length > 0) {
        this.generation += 1;
        this.scheduleTextareaCleanup(this.generation);
      }
      return;
    }

    if (inputType === "insertText" || inputType === "insertFromComposition") {
      this.armInput(data, { fromCompositionEnd: false });
    }
  };

  private armInput(text: string, options: { fromCompositionEnd: boolean }): void {
    const now = this.now();
    this.generation += 1;
    const committedCandidate =
      this.lastCandidateKeyAt !== 0 && now - this.lastCandidateKeyAt <= candidateWindowMs;
    this.lastCandidateKeyAt = 0;
    this.pendingInput = {
      text,
      remainingText: text,
      suppressFirst: committedCandidate && this.uncommittedTail.endsWith(text),
      forwarded: false,
      expiresAt: now + inputWindowMs,
      armedAt: now,
      generation: this.generation,
      fromCompositionEnd: options.fromCompositionEnd,
      pairedInputSeen: false,
    };
    this.scheduleTextareaCleanup(this.generation);
  }

  private rememberUncommittedData(data: string): void {
    if (data === "\x7f") {
      this.uncommittedTail = Array.from(this.uncommittedTail).slice(0, -1).join("");
      return;
    }
    if (data === "\r" || data === "\n") {
      if (this.now() - this.lastCandidateKeyAt > candidateWindowMs) this.uncommittedTail = "";
      return;
    }
    if ([...data].some((character) => character < " " || character === "\x7f")) return;
    this.uncommittedTail = `${this.uncommittedTail}${data}`.slice(-1_024);
  }

  private scheduleTextareaCleanup(generation: number): void {
    this.clearCleanupTimer();
    this.cleanupTimer = window.setTimeout(() => {
      this.cleanupTimer = undefined;
      if (this.composing || generation !== this.generation) return;
      if (this.textarea.value.length > 0) {
        this.textarea.value = "";
        this.textarea.setSelectionRange(0, 0);
        this.onTextareaCleared?.();
      }
      if (this.pendingInput && !this.pendingInput.forwarded && !this.pendingInput.suppressFirst) {
        this.pendingInput = undefined;
      }
    }, cleanupDelayMs);
  }
}
