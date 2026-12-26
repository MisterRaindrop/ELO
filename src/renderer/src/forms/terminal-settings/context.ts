import { createContext } from "react";
import type { HostSnapshot } from "../../../../shared/contracts";
import type { TerminalSettingsSession } from "../../../../shared/settings/terminal-channels";

export interface TerminalSettingsContextValue {
  hosts: HostSnapshot[];
  skinName?: string;
  invoke: (channel: string, payload?: unknown) => Promise<unknown>;
  onOpen(session: TerminalSettingsSession): void | Promise<void>;
  onCloseView(session: TerminalSettingsSession): void | Promise<void>;
}
export const TerminalSettingsContext = createContext<TerminalSettingsContextValue | undefined>(undefined);
