import { ipcMain, type BrowserWindow, type IpcMainInvokeEvent } from "electron";
import {
  agentCliUpdateChannels,
  agentCliUpdateEventChannels,
  isAgentCliUpdateAgent,
} from "../../shared/agent-cli-update";
import type { AgentCliUpdateService } from "./AgentCliUpdateService";

export interface AgentCliUpdateIpcOptions {
  service: Pick<AgentCliUpdateService, "getState" | "check" | "runUpdate" | "runAll" | "onChange">;
  trustedMainWindowSender: (event: IpcMainInvokeEvent) => boolean;
  getMainWindow: () => BrowserWindow | null;
}

function invalidRequest(): never {
  throw new Error("Invalid Agent CLI update request");
}

function fields(value: unknown, allowed: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return invalidRequest();
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return invalidRequest();
  if (Object.keys(value).some((key) => !allowed.includes(key))) return invalidRequest();
  return value as Record<string, unknown>;
}

function hostId(value: unknown): string {
  if (typeof value !== "string" || !value.trim() || value.length > 200 || value.includes("\0")) return invalidRequest();
  return value;
}

function optionalBoolean(value: unknown): boolean | undefined {
  if (value !== undefined && typeof value !== "boolean") return invalidRequest();
  return value;
}

export function registerAgentCliUpdateIpc({
  service, trustedMainWindowSender, getMainWindow,
}: AgentCliUpdateIpcOptions): () => void {
  const handlers = {
    [agentCliUpdateChannels.getState]: (input: unknown) => {
      if (input !== undefined) return invalidRequest();
      return service.getState();
    },
    [agentCliUpdateChannels.check]: (value: unknown) => {
      const input = fields(value, ["hostId", "force", "shortCooldown"]);
      return service.check({
        hostId: hostId(input.hostId),
        force: optionalBoolean(input.force),
        shortCooldown: optionalBoolean(input.shortCooldown),
      });
    },
    [agentCliUpdateChannels.run]: (value: unknown) => {
      const input = fields(value, ["hostId", "agentId", "expectedInstallId"]);
      if (!isAgentCliUpdateAgent(input.agentId)) return invalidRequest();
      const expected = input.expectedInstallId;
      if (expected !== undefined && typeof expected !== "string") return invalidRequest();
      return service.runUpdate({ hostId: hostId(input.hostId), agentId: input.agentId, expectedInstallId: expected });
    },
    [agentCliUpdateChannels.runAll]: (value: unknown) => {
      const input = value === undefined ? {} : fields(value, ["hostId"]);
      return service.runAll(input.hostId === undefined ? {} : { hostId: hostId(input.hostId) });
    },
  };
  for (const [channel, handler] of Object.entries(handlers)) {
    ipcMain.handle(channel, (event, input, ...extra: unknown[]) => {
      const mainWindow = getMainWindow();
      if (!mainWindow || mainWindow.isDestroyed() || mainWindow.webContents !== event.sender ||
          !event.senderFrame || event.senderFrame !== event.sender.mainFrame || !trustedMainWindowSender(event)) {
        throw new Error("Untrusted Agent CLI update request");
      }
      if (extra.length) return invalidRequest();
      return handler(input);
    });
  }
  const unsubscribe = service.onChange((snapshot) => {
    const mainWindow = getMainWindow();
    if (!mainWindow || mainWindow.isDestroyed() || mainWindow.webContents.isDestroyed()) return;
    mainWindow.webContents.send(agentCliUpdateEventChannels.changed, snapshot);
  });
  return () => {
    unsubscribe();
    for (const channel of Object.keys(handlers)) ipcMain.removeHandler(channel);
  };
}
