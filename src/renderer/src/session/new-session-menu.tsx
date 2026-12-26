import type { ReactNode } from "react";
import { AgentGlyph } from "../shell/icons";
import type { NewSessionAgent, NewSessionPermission } from "../../../shared/contracts";
import type { DailyChatPermission } from "../../../shared/daily-chat";

const permissionPaths = {
  default: "M12 3 4.5 6v5c0 4.7 3.1 8 7.5 10 4.4-2 7.5-5.3 7.5-10V6z M9 12l2 2 4-4",
  "read-only": "M6 10h12a1 1 0 0 1 1 1v9H5v-9a1 1 0 0 1 1-1Z M8 10V7a4 4 0 0 1 8 0v3 M12 14v2",
  "approve-each": "M4 4h16v13H9l-5 4Z M8.5 10l2.5 2.5 4.5-5",
  auto: "M13 2 4 14h7l-1 8 10-12h-8Z",
  full: "M12 3 4.5 6v5c0 4.7 3.1 8 7.5 10 4.4-2 7.5-5.3 7.5-10V6z M12 8v5 M12 16h.01",
};

export function PermissionIcon({ value }: { value: NewSessionPermission | DailyChatPermission }): React.JSX.Element {
  return (
    <svg className="new-session__permission-icon" data-permission={value} width="14" height="14" viewBox="0 0 24 24"
      fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={permissionPaths[value]} />
    </svg>
  );
}

/** One row of the new-session page's menus: a radio when `checked` is given, else a plain item. */
export function MenuItem({ checked, disabled, icon, sub, trailing, onSelect, children }: {
  checked?: boolean;
  disabled?: boolean;
  icon?: ReactNode;
  sub?: string;
  trailing?: ReactNode;
  onSelect?(): void;
  children: ReactNode;
}): React.JSX.Element {
  return (
    <button
      type="button"
      role={checked === undefined ? "menuitem" : "menuitemradio"}
      aria-checked={checked === undefined ? undefined : checked}
      aria-disabled={disabled || undefined}
      className={`new-session__item${disabled ? " is-disabled" : ""}`}
      onClick={() => {
        if (!disabled) onSelect?.();
      }}
    >
      <span className="new-session__check" aria-hidden="true">{checked ? "✓" : ""}</span>
      {icon}
      <span className="new-session__item-text">
        <span className="new-session__item-label">{children}</span>
        {sub ? <small>{sub}</small> : null}
      </span>
      {trailing}
    </button>
  );
}

/** Use the same native brand marks as Agent Launch settings. */
export function AgentMark({ agent }: { agent: NewSessionAgent }): React.JSX.Element {
  return <span className="new-session__mark" aria-hidden="true"><AgentGlyph agent={agent === "shell" ? "terminal" : agent} size="sm" showTitle={false} /></span>;
}
