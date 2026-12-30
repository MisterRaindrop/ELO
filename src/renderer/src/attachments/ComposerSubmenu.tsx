import { useEffect, useLayoutEffect, useRef, type ReactNode } from "react";

export interface ComposerSubmenuProps {
  label: string;
  children: ReactNode;
  className?: string;
  onClose?: () => void;
}

/**
 * Reusable flyout submenu panel extracted from NewSessionPage's EnvSubmenu.
 * Automatically flips left when the right edge overflows, degrades to an indented inline
 * block when neither side fits, and closes on Escape.
 */
export function ComposerSubmenu({
  label,
  children,
  className,
  onClose,
}: ComposerSubmenuProps): React.JSX.Element {
  const ref = useRef<HTMLDivElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== "Escape" || !onCloseRef.current) return;
      const submenu = ref.current;
      if (!submenu) return;
      const active = document.activeElement;
      if (active && (submenu.contains(active) || submenu.parentElement?.contains(active))) {
        event.preventDefault();
        event.stopPropagation();
        onCloseRef.current();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, []);

  useLayoutEffect(() => {
    const submenu = ref.current;
    const row = submenu?.parentElement;
    const popover = row?.closest<HTMLElement>(
      ".fast-composer-popover--env, .fast-composer-popover--context, .composer-popover--flyout-host, .chat-control-menu",
    );
    const stage = popover?.closest<HTMLElement>(".fast-composer, .chat-view") ?? document.documentElement;
    if (!submenu || !row || !popover) return;

    let width = 0;
    const position = (): void => {
      if (submenu.classList.contains("env-menu__submenu")) width = submenu.offsetWidth || width;
      const bounds = stage.getBoundingClientRect();
      const rect = row.getBoundingClientRect();
      const right = Math.min(bounds.right || window.innerWidth, window.innerWidth);
      const leftBound = Math.max(0, bounds.left);
      const flip = rect.right + 6 + width > right;
      const inline = flip && rect.left - 6 - width < leftBound;

      submenu.classList.toggle("env-menu__submenu", !inline);
      submenu.classList.toggle("composer-submenu", !inline);
      submenu.classList.toggle("env-menu__submenu--left", flip && !inline);
      submenu.classList.toggle("composer-submenu--left", flip && !inline);
      submenu.classList.toggle("env-menu__submenu-inline", inline);
      submenu.classList.toggle("composer-submenu--inline", inline);
      popover.style.overflowY = inline ? "auto" : "";

      const bottom = Math.min(bounds.bottom || window.innerHeight, window.innerHeight);
      const topBound = Math.max(0, bounds.top);
      const top = Math.max(topBound, Math.min(rect.top - 6, bottom - submenu.offsetHeight - 6));
      submenu.style.top = inline ? "" : `${top - rect.top}px`;
    };

    position();
    const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(position);
    observer?.observe(stage);
    observer?.observe(submenu);
    stage.addEventListener("scroll", position);
    window.addEventListener("resize", position);
    return () => {
      observer?.disconnect();
      stage.removeEventListener("scroll", position);
      window.removeEventListener("resize", position);
      popover.style.overflowY = "";
    };
  }, []);

  const classes = ["env-menu__submenu", "composer-submenu", className].filter(Boolean).join(" ");
  return (
    <div ref={ref} className={classes} role="menu" aria-label={label}>
      {children}
    </div>
  );
}
