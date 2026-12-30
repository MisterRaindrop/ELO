export interface DesktopCDPElementSummary {
  tagName: string;
  id?: string;
  className?: string;
  selector: string;
  text?: string;
  rect?: { x: number; y: number; width: number; height: number };
  styles: Record<string, string>;
}

export interface DesktopInspectOverlay {
  cdp?: DesktopCDPElementSummary;
}

export type LocalWindowInspector = (params: {
  pid: number;
  bundleID: string;
  windowTitle: string;
  x: number;
  y: number;
}) => Promise<DesktopInspectOverlay | undefined>;

export function isNormalizedCoordinate(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1;
}

const keyModifiers = new Set(["cmd", "shift", "opt", "ctrl"]);
const inputID = /^[A-Za-z0-9._:-]{1,64}$/u;

export function sanitizeDesktopInput(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const input = value as Record<string, unknown>;
  const event = sanitizeEvent(input);
  if (!event) return undefined;
  for (const name of ["opId", "gestureId"]) {
    const id = input[name];
    if (id === undefined) continue;
    if (typeof id !== "string" || !inputID.test(id)) return undefined;
    event[name] = id;
  }
  if (input.inputSeq !== undefined) {
    if (typeof input.inputSeq !== "number" || !Number.isSafeInteger(input.inputSeq) || input.inputSeq < 0) return undefined;
    event.inputSeq = input.inputSeq;
  }
  return event;
}

function sanitizeEvent({ button, type, x, y, dx, dy, text, key, keyCode, modifiers }: Record<string, unknown>): Record<string, unknown> | undefined {
  if (button !== undefined) return button === "home" && type === undefined ? { button } : undefined;
  if (type === "text") {
    return typeof text === "string" && text.length > 0 && text.length <= 512 ? { type, text } : undefined;
  }
  if (type === "key") {
    if (key === undefined && keyCode === undefined) return undefined;
    if (key !== undefined && (typeof key !== "string" || !key.length || key.length > 32)) return undefined;
    if (keyCode !== undefined && (typeof keyCode !== "number" || !Number.isInteger(keyCode) || keyCode < 0 || keyCode > 255)) return undefined;
    const event: Record<string, unknown> = { type };
    if (key !== undefined) event.key = key;
    if (keyCode !== undefined) event.keyCode = keyCode;
    if (modifiers !== undefined) {
      if (!Array.isArray(modifiers) || modifiers.length > keyModifiers.size) return undefined;
      const unique = new Set<string>();
      for (const modifier of modifiers) {
        if (!keyModifiers.has(modifier) || unique.has(modifier)) return undefined;
        unique.add(modifier);
      }
      event.modifiers = [...unique];
    }
    return event;
  }
  if (type === "cancel" && x === undefined && y === undefined) return { type };
  if (!isNormalizedCoordinate(x) || !isNormalizedCoordinate(y)) return undefined;
  if (type === "scroll") {
    if (typeof dx !== "number" || !Number.isFinite(dx) || Math.abs(dx) > 4000
      || typeof dy !== "number" || !Number.isFinite(dy) || Math.abs(dy) > 4000) return undefined;
    return { type, x, y, dx, dy };
  }
  if (typeof type === "string" && ["begin", "move", "end", "cancel", "tap", "doubleTap", "rightClick", "hover"].includes(type)) {
    return { type, x, y };
  }
  return undefined;
}

interface ElectronWindow {
  isDestroyed(): boolean;
  getTitle(): string;
  webContents: { executeJavaScript(code: string, userGesture?: boolean): Promise<unknown> };
}

function isElementSummary(value: unknown): value is DesktopCDPElementSummary {
  if (!value || typeof value !== "object") return false;
  const { tagName, selector, id, className, text, rect, styles } = value as Partial<DesktopCDPElementSummary>;
  return typeof tagName === "string" && typeof selector === "string"
    && [id, className, text].every((field) => field === undefined || typeof field === "string")
    && (rect === undefined || (rect !== null && [rect.x, rect.y, rect.width, rect.height].every(Number.isFinite)))
    && !!styles && typeof styles === "object" && !Array.isArray(styles)
    && Object.values(styles).every((style) => typeof style === "string");
}

export function createElectronSelfInspector(
  getWindows: () => ReadonlyArray<ElectronWindow>,
  currentPid = process.pid,
): LocalWindowInspector {
  return async ({ pid, windowTitle, x, y }) => {
    if (pid !== currentPid || !isNormalizedCoordinate(x) || !isNormalizedCoordinate(y)) return undefined;
    try {
      const windows = getWindows().filter((window) => !window.isDestroyed());
      const target = windows.length === 1 ? windows[0] : windows.find((window) => window.getTitle() === windowTitle);
      if (!target) return undefined;
      // Only the validated numbers enter the renderer script. Titles and input text stay out of it.
      const cdp = await target.webContents.executeJavaScript(String.raw`(() => {
        const nx = ${x}, ny = ${y};
        const el = document.elementFromPoint(nx * window.innerWidth, ny * window.innerHeight);
        if (!el || !window.innerWidth || !window.innerHeight) return undefined;
        const tagName = el.tagName.toLowerCase();
        const id = el.id || undefined;
        const className = el.getAttribute("class")?.trim() || undefined;
        const classes = className ? className.split(/\s+/).slice(0, 3) : [];
        const selector = id ? "#" + CSS.escape(id) : tagName + classes.map(c => "." + CSS.escape(c)).join("");
        const text = (el.innerText ?? el.textContent ?? "").trim().replace(/\s+/g, " ").slice(0, 240) || undefined;
        const r = el.getBoundingClientRect();
        const rect = {
          x: r.x / window.innerWidth, y: r.y / window.innerHeight,
          width: r.width / window.innerWidth, height: r.height / window.innerHeight,
        };
        const s = getComputedStyle(el);
        const styles = {
          fontSize: s.fontSize, fontWeight: s.fontWeight, fontFamily: s.fontFamily,
          color: s.color, backgroundColor: s.backgroundColor, padding: s.padding, margin: s.margin,
          borderRadius: s.borderRadius, display: s.display, gap: s.gap, lineHeight: s.lineHeight,
        };
        return { tagName, id, className, selector, text, rect, styles };
      })()`, false);
      return isElementSummary(cdp) ? { cdp } : undefined;
    } catch {
      return undefined;
    }
  };
}
