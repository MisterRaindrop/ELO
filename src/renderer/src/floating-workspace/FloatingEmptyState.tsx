// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
import type { FloatingCopy } from "./copy";
import { FloatingIcon, type FloatingIconName } from "./FloatingIcon";
export interface EmptyAction { label: string; icon: FloatingIconName; keys: string[]; run: () => void }
export function FloatingShortcutKeys({ keys }: { keys: string[] }): React.JSX.Element {
  return <span className="floating-shortcut" aria-hidden="true">{keys.map((key, index) => <kbd key={`${key}-${index}`}>{key}</kbd>)}</span>;
}
export function FloatingEmptyState({ actions, focus, t }: { actions: EmptyAction[]; focus: () => void; t: FloatingCopy }): React.JSX.Element {
  return <div className="floating-workspace__empty" data-floating-empty-state onPointerDown={(event) => { if (!(event.target as Element).closest("button")) focus(); }}>
    <div className="floating-workspace__empty-actions" aria-label={t.title}>{actions.map((action) => <button key={action.label} type="button" onClick={action.run}>
      <FloatingIcon name={action.icon} /><span>{action.label}</span><FloatingShortcutKeys keys={action.keys} />
    </button>)}</div>
  </div>;
}
