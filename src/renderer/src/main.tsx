import React from "react";
import ReactDOM from "react-dom/client";
import { surfaceWorkbenchChannels as ch } from "../../shared/surface-workbench";
import { loadDisplaySettings, resolveColorScheme } from "./display-settings";
import "./styles.css";
import "./shell/redesign-tokens.css";
import "./skins/skins.css";

export function WorkspaceLoadRecovery(): React.JSX.Element {
  const english = document.documentElement.lang === "en";
  return (
    <main
      role="alert"
      aria-live="assertive"
      style={{
        alignItems: "center",
        background: "var(--mac-window, #1b1b1d)",
        color: "var(--mac-text, rgba(255, 255, 255, 0.92))",
        display: "flex",
        flexDirection: "column",
        fontFamily: "var(--mac-font, -apple-system, BlinkMacSystemFont, sans-serif)",
        gap: "14px",
        justifyContent: "center",
        minHeight: "100vh",
        padding: "32px",
        textAlign: "center",
      }}
    >
      <h1 style={{ fontSize: "18px", fontWeight: 600, margin: 0 }}>
        {english ? "Failed to load workspace" : "工作区加载失败"}
      </h1>
      <button
        type="button"
        onClick={() => window.location.reload()}
        style={{
          background: "var(--mac-primary, #f2f2f4)",
          border: 0,
          borderRadius: "var(--mac-radius-sm, 6px)",
          color: "var(--mac-on-primary, #121214)",
          cursor: "pointer",
          font: "inherit",
          fontWeight: 600,
          padding: "8px 16px",
        }}
      >
        {english ? "Reload" : "重新加载"}
      </button>
    </main>
  );
}

const StandaloneMarkdownPopoutApp = React.lazy(() => import("./workbench/surfaces/StandaloneMarkdownPopoutApp")
  .then(({ StandaloneMarkdownPopoutApp }) => ({ default: StandaloneMarkdownPopoutApp }))
  .catch(error => {
    void window.moshiMarkdownPopout?.ready({ restored: false }).catch(() => undefined);
    throw error;
  }));
const StandaloneCodePopoutApp = React.lazy(() => import("./workbench/surfaces/StandaloneCodePopoutApp")
  .then(({ StandaloneCodePopoutApp }) => ({ default: StandaloneCodePopoutApp })));
const VoiceCompanionWindow = React.lazy(() => import("./voice/VoiceCompanionWindow")
  .then(({ VoiceCompanionWindow }) => ({ default: VoiceCompanionWindow })));

const initialSettings = loadDisplaySettings();
const initialColorScheme = resolveColorScheme(
  initialSettings.appearance,
  typeof window.matchMedia === "function"
    ? window.matchMedia("(prefers-color-scheme: dark)").matches
    : true,
);
document.documentElement.dataset.theme = initialColorScheme;
document.documentElement.style.colorScheme = initialColorScheme;

export function surfaceRoute(hash: string): "markdown" | "code" | "invalid" | undefined {
  const prefix = "#surface-popout=";
  if (!hash.startsWith(prefix)) return undefined;
  const raw = hash.slice(prefix.length);
  if (!raw || raw === "code") return "code";
  try {
    const route = JSON.parse(decodeURIComponent(raw));
    if (route?.kind === "markdown" && typeof route.windowId === "string" && route.windowId.trim()) return "markdown";
    if (route && typeof route === "object" && !Array.isArray(route) && (route.kind === "code" || !("kind" in route))) return "code";
  } catch { /* Reject malformed routes before loading a workspace. */ }
  return "invalid";
}
const popout = surfaceRoute(window.location.hash);
const isVoiceCompanion =
  typeof window !== "undefined" && window.location.hash.startsWith("#voice-companion");

function mount(view: React.ReactNode): void {
  ReactDOM.createRoot(document.getElementById("root")!).render(<React.StrictMode>{view}</React.StrictMode>);
}

// Skins live in the main window's plugin state. Share only the resolved palette,
// including the plugin-disabled case, never wallpaper data or the skin library.
function publishCompanionAppearance(): void {
  const channel = window.BroadcastChannel ? new BroadcastChannel("elo.voice-companion.appearance") : undefined;
  const root = document.getElementById("root")!;
  let workspace: HTMLElement | null = null;
  let lastAppearance = "";
  const publish = (force = false): void => {
    if (!workspace) return;
    const { style } = workspace;
    const palette = Object.fromEntries(Array.from(style)
      .filter((key) => key.startsWith("--skin-"))
      .map((key) => [key, style.getPropertyValue(key)]));
    const data = { theme: document.documentElement.dataset.theme, skin: workspace.dataset.skin, palette };
    const signature = JSON.stringify(data);
    if (!force && signature === lastAppearance) return;
    lastAppearance = signature;
    channel?.postMessage(data);
    // Markdown uses per-window storage partitions, so BroadcastChannel cannot
    // reach it. The main process also filters the palette before delivery.
    void window.moshi?.invoke?.(ch.markdownPopoutAppearance, data).catch(() => undefined);
  };
  const appearance = new MutationObserver(() => publish());
  const attach = (): void => {
    const next = root.querySelector<HTMLElement>(".hub-layout");
    if (next === workspace) return;
    workspace = next;
    appearance.disconnect();
    if (!workspace) return;
    appearance.observe(workspace, { attributeFilter: ["data-skin", "style"] });
    appearance.observe(document.documentElement, { attributeFilter: ["data-theme"] });
    publish();
  };
  const layout = new MutationObserver(attach);
  layout.observe(root, { childList: true });
  attach();
  if (channel) channel.onmessage = ({ data }) => { if (data === "sync") publish(true); };
  window.addEventListener("pagehide", () => {
    layout.disconnect();
    appearance.disconnect();
    channel?.close();
  }, { once: true });
}

if (popout === "markdown") {
  mount(<React.Suspense fallback={null}><StandaloneMarkdownPopoutApp /></React.Suspense>);
} else if (popout === "invalid" || window.moshiMarkdownPopout) {
  mount(<WorkspaceLoadRecovery />);
} else if (popout === "code") {
  mount(
    <React.Suspense fallback={<div className="standalone-code-popout" aria-busy="true" />}>
      <StandaloneCodePopoutApp />
    </React.Suspense>,
  );
} else if (isVoiceCompanion) {
  mount(
    <React.Suspense fallback={<div className="voice-companion" aria-busy="true" />}>
      <VoiceCompanionWindow />
    </React.Suspense>,
  );
} else {
  void import("./App")
    .then(({ App }) => {
      publishCompanionAppearance();
      mount(<App />);
    })
    .catch((error: unknown) => {
      console.error("Failed to load workspace", error);
      mount(<WorkspaceLoadRecovery />);
    });
}
