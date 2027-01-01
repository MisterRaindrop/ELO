import { createContext, type RefObject } from "react";

export type ComposerMenu = "context" | "model" | "effort";
export interface ComposerMenuHandle {
  open(menu: ComposerMenu): void;
}

/** Scoped to one composer so a command never opens a picker in another pane. */
export const ComposerMenus = createContext<{
  controls: RefObject<ComposerMenuHandle | null>;
  permission: RefObject<HTMLButtonElement | null>;
  autocomplete: boolean;
} | null>(null);
