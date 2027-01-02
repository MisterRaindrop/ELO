import { useCallback, useId, useMemo, useRef, useState } from "react";
import { UkMenu, useUkMenuTrigger, type UkMenuItem, type UkMenuOpenMethod, type UkMenuSection } from "../menu/UkMenu";
import { SettingsIcon, type SettingsIconName } from "./settings-icons";

export interface SettingsMenuItem {
  text: string;
  icon?: SettingsIconName;
  danger?: boolean;
  /** Draws a separator above the item. */
  separated?: boolean;
  onSelect(): void;
}

/**
 * A row's ⋯ menu, backed by UkMenu (M6/M7 danger-last separator, M14 mousedown/keyboard instant open,
 * M15 keyboard navigation + typeahead, M17 computeMenuPosition 4px gap & flip, M18 outside-click swallow).
 * Portals to `.settings-screen` so `.settings-box` (`overflow: hidden`) never clips it.
 */
export function SettingsMenu({ label, items }: { label: string; items: readonly SettingsMenuItem[] }): React.JSX.Element {
  const [open, setOpen] = useState(false);
  const [openedBy, setOpenedBy] = useState<UkMenuOpenMethod>("pointer");
  const menuId = useId();
  const root = useRef<HTMLSpanElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);

  const handleOpen = useCallback((method: UkMenuOpenMethod) => {
    setOpenedBy(method);
    setOpen(true);
  }, []);
  const handleClose = useCallback(() => setOpen(false), []);

  const triggerProps = useUkMenuTrigger({
    open,
    onOpen: handleOpen,
    onClose: handleClose,
  });

  // M6/M7: separate danger items at the bottom with a single divider when non-danger items exist.
  const sections = useMemo<UkMenuSection[]>(() => {
    const groups: UkMenuItem[][] = [];
    let current: UkMenuItem[] = [];
    let seenNonDanger = false;
    let startedDangerGroup = false;
    for (const item of items) {
      const startNew =
        (item.separated && current.length > 0) ||
        (item.danger && seenNonDanger && !startedDangerGroup && current.length > 0);
      if (startNew) {
        groups.push(current);
        current = [];
      }
      if (item.danger) startedDangerGroup = true;
      else seenNonDanger = true;
      current.push({
        id: item.text,
        label: item.text,
        icon: item.icon ? <SettingsIcon name={item.icon} /> : undefined,
        danger: item.danger,
        onSelect: item.onSelect,
      });
    }
    if (current.length > 0) groups.push(current);
    return groups.map((group, index) => ({ id: String(index), items: group }));
  }, [items]);

  const portalHost = open ? (root.current?.closest(".settings-screen") ?? document.body) : null;

  return (
    <span className="settings-menu-anchor" ref={root} onClick={(event) => event.stopPropagation()}>
      <button
        ref={buttonRef}
        type="button"
        className={`settings-icon-button${open ? " active" : ""}`}
        aria-label={label}
        aria-controls={open ? menuId : undefined}
        {...triggerProps}
      >
        <SettingsIcon name="more" />
      </button>
      <UkMenu
        id={menuId}
        open={open}
        label={label}
        className="settings-menu settings-menu--portal"
        anchor={buttonRef}
        align="end"
        openedBy={openedBy}
        returnFocus={buttonRef}
        ignoreOutsideRefs={[root]}
        portalContainer={portalHost}
        closeOnScroll
        sections={sections}
        onClose={handleClose}
      />
    </span>
  );
}
