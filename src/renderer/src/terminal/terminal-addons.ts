import type { IDisposable, Terminal } from "@xterm/xterm";
import type { TerminalLigaturesMode } from "../display-settings";

/** Fonts known to draw ligatures; a substring also matches variants such as "JetBrainsMono NF". */
const ligatureFontTokens = [
  "fira code", "fira mono", "jetbrains mono", "jetbrainsmono", "cascadia code", "cascadia mono",
  "iosevka", "victor mono", "hasklig", "monoid", "operator mono", "dank mono", "mononoki",
  "pragmatapro", "recursive", "monolisa", "commit mono", "geist mono", "maple mono", "departure mono",
];

/** Only the first family counts: a fallback must not turn ligatures on for the font the user chose. */
export function fontHasKnownLigatures(fontFamily: string | undefined): boolean {
  const primary = fontFamily?.split(",")[0]?.replace(/["']/gu, "").trim().toLowerCase() ?? "";
  return !!primary && ligatureFontTokens.some((token) => primary.includes(token));
}

/** On and off hold whatever the font; auto follows the font. */
export function ligaturesEnabled(mode: TerminalLigaturesMode, fontFamily: string | undefined): boolean {
  return mode === "on" || (mode === "auto" && fontHasKnownLigatures(fontFamily));
}

/**
 * Loads an addon's code once, the first time a terminal needs it, off the path that opens a
 * terminal. A failed load is not retried until `rearm` (the setting turned off and on).
 */
function lazyAddon<T>(load: () => Promise<T>): { get(): Promise<T | undefined>; rearm(): void } {
  let pending: Promise<T | undefined> | undefined;
  return {
    get: () => pending ??= load().catch((error: unknown) => {
      console.warn("[terminal] addon failed to load", error);
      return undefined;
    }),
    rearm: () => { pending = undefined; },
  };
}

const imageAddon = lazyAddon(() => import("@xterm/addon-image").then((module) => module.ImageAddon));
const ligaturesAddon = lazyAddon(() => import("@xterm/addon-ligatures").then((module) => module.LigaturesAddon));
/** Cap per-terminal inline image storage (MB); xterm's default is 128 MB per terminal. */
const inlineImageStorageLimitMb = 16;

/**
 * Attaches an addon loaded on demand; the returned function takes it off again (or stops a load
 * still on its way). `onAttached` runs once it is on, to repaint.
 */
function attachLazy<T extends IDisposable, Ctor>(
  terminal: Terminal,
  loader: { get(): Promise<Ctor | undefined> },
  create: (Addon: Ctor) => T,
  onAttached?: () => void,
): () => void {
  let cancelled = false;
  let addon: T | undefined;
  void loader.get().then((Addon) => {
    if (cancelled || !Addon) return;
    try {
      addon = create(Addon);
      terminal.loadAddon(addon as never);
      onAttached?.();
    } catch (error) {
      console.warn("[terminal] addon failed to attach", error);
      try { addon?.dispose(); } catch { /* never activated */ }
      addon = undefined;
    }
  });
  return () => {
    cancelled = true;
    try { addon?.dispose(); } catch { /* the terminal went first and took it */ }
    addon = undefined;
  };
}

/** Pictures drawn by sixel or the iTerm2 image protocol. */
export function attachInlineImages(terminal: Terminal, onAttached?: () => void): () => void {
  return attachLazy(terminal, imageAddon, (Addon) => new Addon({ storageLimit: inlineImageStorageLimitMb }), onAttached);
}

/** Ligatures for the terminal's font; the font's ligature table is read through the browser's local fonts. */
export function attachLigatures(terminal: Terminal, onAttached?: () => void): () => void {
  return attachLazy(terminal, ligaturesAddon, (Addon) => new Addon(), onAttached);
}

export function rearmInlineImages(): void {
  imageAddon.rearm();
}

export function rearmLigatures(): void {
  ligaturesAddon.rearm();
}
