import type { Terminal } from "@xterm/xterm";

export type TerminalHoveredLink =
  | { kind: "url"; url: string; copyText?: string; open?: () => void }
  | { kind: "file"; displayText: string; copyText?: string; open: () => void };

export interface TerminalLinkInteraction {
  hover(target?: TerminalHoveredLink): void;
  leave(): void;
  reset?(): void;
  canActivate(event: MouseEvent): boolean;
  readonly hoveredLink?: TerminalHoveredLink;
}

/** Shared by file, detected HTTP and OSC 8 links, including mouse-tracking TUIs. */
export class TerminalLinkGesture implements TerminalLinkInteraction {
  hovered = false;
  hoveredLink: TerminalHoveredLink | undefined = undefined;
  private origin?: { x: number; y: number };
  private dragged = false;

  hover(target?: TerminalHoveredLink): void {
    this.hovered = true;
    this.hoveredLink = target;
  }
  leave(): void {
    this.hovered = false;
    this.hoveredLink = undefined;
  }
  reset(): void {
    this.hovered = false;
    this.hoveredLink = undefined;
    this.origin = undefined;
    this.dragged = false;
  }
  begin(event: MouseEvent): void {
    this.origin = { x: event.clientX, y: event.clientY };
    this.dragged = false;
  }
  move(event: MouseEvent): void {
    if (this.origin && Math.hypot(event.clientX - this.origin.x, event.clientY - this.origin.y) >= 4) this.dragged = true;
  }
  end(event: MouseEvent): void {
    this.move(event);
    this.origin = undefined;
  }
  canActivate(event: MouseEvent): boolean {
    this.move(event);
    return event.button === 0 && !event.altKey && !event.ctrlKey && !this.dragged;
  }
}

export function canActivateTerminalLink(event: MouseEvent, terminal: Terminal, interaction?: TerminalLinkInteraction): boolean {
  return event.button === 0 && !event.altKey && !event.ctrlKey && (interaction ? interaction.canActivate(event) : !terminal.hasSelection?.());
}
