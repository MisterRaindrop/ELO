import { ipcMain, type IpcMainInvokeEvent } from "electron";
import { z } from "zod";
import { isTerminalAgentId } from "../../shared/agent-catalog";
import { customAgentChannels, type CustomAgentDto } from "../../shared/custom-agents";
import type { CustomAgentRegistry } from "./CustomAgentRegistry";

const agentId = z.string().regex(/^[a-z0-9][a-z0-9-]{1,47}$/u).refine((id) => !isTerminalAgentId(id));
const removeRequest = z.union([agentId, z.strictObject({ id: agentId }).transform(({ id }) => id)]);

export function registerCustomAgentsIpc(
  registry: Pick<CustomAgentRegistry, "list" | "upsert" | "remove">,
  trustedSender: (event: IpcMainInvokeEvent) => boolean,
): () => void {
  const handlers: Record<string, (value: unknown) => Promise<CustomAgentDto[]>> = {
    [customAgentChannels.list]: (input) => {
      if (input !== undefined) throw new Error("Invalid custom agent list request");
      return registry.list();
    },
    [customAgentChannels.upsert]: async (input) => {
      // The registry validates the entire definition against the persisted schema before writing.
      await registry.upsert(input);
      return registry.list();
    },
    [customAgentChannels.remove]: async (input) => {
      const parsed = removeRequest.safeParse(input);
      if (!parsed.success) throw new Error("Invalid custom agent ID");
      await registry.remove(parsed.data);
      return registry.list();
    },
  };
  for (const [channel, handler] of Object.entries(handlers)) {
    ipcMain.handle(channel, (event, input: unknown, ...extra: unknown[]) => {
      if (!event.senderFrame || event.senderFrame !== event.sender.mainFrame || !trustedSender(event)) {
        throw new Error("Untrusted custom agent request");
      }
      if (extra.length) throw new Error("Invalid custom agent request");
      return handler(input);
    });
  }
  return () => Object.keys(handlers).forEach((channel) => ipcMain.removeHandler(channel));
}
