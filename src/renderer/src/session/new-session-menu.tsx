import type { ReactNode } from "react";
import { AgentGlyph } from "../shell/icons";
import type { NewSessionAgent } from "../../../shared/contracts";

/** One row of the new-session page's menus: a radio when `checked` is given, else a plain item. */
export function MenuItem({ checked, disabled, sub, trailing, onSelect, children }: {
  checked?: boolean;
  disabled?: boolean;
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
