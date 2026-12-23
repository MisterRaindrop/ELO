/**
 * Development aid: a record of what the keyboard, the input method and dictation do to a terminal's
 * hidden textarea, and what goes out to the terminal as a result. Kept only in memory, only in the
 * development build, read from the console as `window.__moshiImeTrace`.
 */
export interface ImeTraceRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface ImeTraceMetadata {
  paneId?: string;
  connectionId?: string;
  cursorX?: number;
  cursorY?: number;
  viewportY?: number;
  baseY?: number;
  compositionRect?: ImeTraceRect;
  textareaRect?: ImeTraceRect;
}

export interface ImeTraceEntry extends ImeTraceMetadata {
  t: number;
  kind: string;
  detail?: string;
  value: string;
  selection: string;
}

const maxEntries = 3_000;

declare global {
  interface Window {
    __moshiImeTrace?: ImeTraceEntry[];
  }
}

function clip(text: string): string {
  return text.length <= 120 ? text : `${text.slice(0, 50)}…(${text.length})…${text.slice(-50)}`;
}

function toTraceRect(rect: DOMRect | DOMRectReadOnly): ImeTraceRect {
  return {
    left: Math.round(rect.left),
    top: Math.round(rect.top),
    width: Math.round(rect.width),
    height: Math.round(rect.height),
  };
}

function readDomCompositionGeometry(
  root: HTMLElement,
  textarea: HTMLTextAreaElement,
): Pick<ImeTraceMetadata, "compositionRect" | "textareaRect"> {
  const activeComposition =
    root.querySelector<HTMLElement>(".mh-composition-overlay.active") ??
    root.querySelector<HTMLElement>(".composition-view.active");
  if (!activeComposition) return {};
  return {
    compositionRect: toTraceRect(activeComposition.getBoundingClientRect()),
    textareaRect: toTraceRect(textarea.getBoundingClientRect()),
  };
}

function pickDefinedMetadata(meta: ImeTraceMetadata): ImeTraceMetadata {
  const out: ImeTraceMetadata = {};
  if (meta.paneId !== undefined) out.paneId = meta.paneId;
  if (meta.connectionId !== undefined) out.connectionId = meta.connectionId;
  if (meta.cursorX !== undefined) out.cursorX = meta.cursorX;
  if (meta.cursorY !== undefined) out.cursorY = meta.cursorY;
  if (meta.viewportY !== undefined) out.viewportY = meta.viewportY;
  if (meta.baseY !== undefined) out.baseY = meta.baseY;
  if (meta.compositionRect !== undefined) out.compositionRect = meta.compositionRect;
  if (meta.textareaRect !== undefined) out.textareaRect = meta.textareaRect;
  return out;
}

export function attachImeTrace(
  root: HTMLElement,
  textarea: HTMLTextAreaElement,
  getMetadata?: () => ImeTraceMetadata | undefined,
): {
  record(kind: string, detail?: string, extra?: ImeTraceMetadata): void;
  dispose(): void;
} {
  const trace = (window.__moshiImeTrace ??= []);
  const record = (kind: string, detail?: string, extra?: ImeTraceMetadata): void => {
    const baseMeta = getMetadata?.();
    const domMeta = readDomCompositionGeometry(root, textarea);
    const mergedMeta = pickDefinedMetadata({
      ...domMeta,
      ...baseMeta,
      ...extra,
    });
    trace.push({
      t: Math.round(performance.now()),
      kind,
      ...(detail !== undefined ? { detail } : {}),
      value: clip(textarea.value),
      selection: `${textarea.selectionStart}-${textarea.selectionEnd}`,
      ...mergedMeta,
    });
    if (trace.length > maxEntries) trace.splice(0, trace.length - maxEntries);
  };
  const controller = new AbortController();
  const options = { capture: true, signal: controller.signal };
  root.addEventListener("keydown", (event) => record("keydown", `${event.key} code=${event.code} keyCode=${event.keyCode} composing=${event.isComposing}`), options);
  root.addEventListener("keyup", (event) => record("keyup", `${event.key} keyCode=${event.keyCode}`), options);
  for (const type of ["compositionstart", "compositionupdate", "compositionend"] as const) {
    root.addEventListener(type, (event) => record(type, JSON.stringify(event.data)), options);
  }
  root.addEventListener("beforeinput", (event) => record("beforeinput", `${event.inputType} ${JSON.stringify(event.data)} composing=${event.isComposing}`), options);
  root.addEventListener("input", (event) => {
    const input = event as InputEvent;
    record("input", `${input.inputType} ${JSON.stringify(input.data)} composing=${input.isComposing}`);
  }, options);
  // What the textarea holds a moment later: xterm compares it on a 0 ms timer.
  root.addEventListener("keydown", () => window.setTimeout(() => record("after-keydown"), 0), options);
  return { record, dispose: () => controller.abort() };
}
