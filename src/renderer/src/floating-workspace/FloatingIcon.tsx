// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
export type FloatingIconName = "workspace" | "terminal" | "browser" | "markdown" | "plus" | "close" | "minus" | "maximize" | "restore" | "left" | "right" | "split-right" | "split-down" | "settings";
const paths: Record<FloatingIconName, React.ReactNode> = {
  workspace: <><rect x="3" y="3" width="18" height="18" rx="2" /><path d="M3 9h18M9 9v12" /></>,
  terminal: <><rect x="3" y="3" width="18" height="18" rx="2" /><path d="m7 8 4 4-4 4m7 0h3" /></>,
  browser: <><circle cx="12" cy="12" r="9" /><ellipse cx="12" cy="12" rx="4" ry="9" /><path d="M3 12h18" /></>,
  markdown: <><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8Zm0 0v6h6M8 13h8m-8 4h6" /></>,
  plus: <path d="M12 5v14M5 12h14" />, close: <path d="m6 6 12 12M6 18 18 6" />, minus: <path d="M5 12h14" />,
  maximize: <path d="M8 3H3v5m13-5h5v5M3 16v5h5m13-5v5h-5M3 3l6 6m12-6-6 6M3 21l6-6m12 6-6-6" />,
  restore: <path d="M3 9h6V3m6 0v6h6M9 21v-6H3m12 6v-6h6" />,
  left: <path d="m15 6-6 6 6 6" />, right: <path d="m9 6 6 6-6 6" />,
  "split-right": <><rect x="3" y="3" width="18" height="18" rx="2" /><path d="M12 3v18" /></>,
  "split-down": <><rect x="3" y="3" width="18" height="18" rx="2" /><path d="M3 12h18" /></>,
  settings: <><circle cx="12" cy="12" r="3" /><path d="m9 3-1 3-3 1v3l-2 2 2 2v3l3 1 1 3h6l1-3 3-1v-3l2-2-2-2V7l-3-1-1-3Z" /></>,
};
export function FloatingIcon({ name }: { name: FloatingIconName }): React.JSX.Element {
  return <svg className="floating-icon" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">{paths[name]}</svg>;
}
