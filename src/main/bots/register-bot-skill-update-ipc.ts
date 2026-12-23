import { ipcMain, type BrowserWindow, type IpcMainInvokeEvent } from "electron";
import { botSkillUpdateChannels, botSkillUpdateEventChannels } from "../../shared/bot-skill-updates";
import type { BotSkillUpdater } from "./bot-skill-updater";
import { isSkillName } from "./bot-skills";

export function registerBotSkillUpdateIpc(options: {
  updater: Pick<BotSkillUpdater, "getState" | "scan" | "backupAndUpdate" | "ignoreConflict" | "onChange">;
  mainWindow: () => BrowserWindow | null | undefined;
  trustedMainWindowSender: (event: IpcMainInvokeEvent) => boolean;
}): () => void {
  const { updater } = options;
  const handlers = {
    [botSkillUpdateChannels.getState]: () => updater.getState(),
    [botSkillUpdateChannels.scan]: () => updater.scan(),
    [botSkillUpdateChannels.backupAndUpdate]: (input: unknown) => {
      const { botId, skillName, hash } = updateInput(input, "expectedCurrentSha256");
      return updater.backupAndUpdate({ botId, skillName, expectedCurrentSha256: hash });
    },
    [botSkillUpdateChannels.ignoreConflict]: (input: unknown) => {
      const { botId, skillName, hash } = updateInput(input, "bundledSha256");
      return updater.ignoreConflict({ botId, skillName, bundledSha256: hash });
    },
  };
  for (const [channel, handler] of Object.entries(handlers)) {
    ipcMain.handle(channel, (event, input: unknown) => {
      const window = options.mainWindow();
      if (!window || window.isDestroyed() || event.sender !== window.webContents ||
          !event.senderFrame || event.senderFrame !== event.sender.mainFrame || !options.trustedMainWindowSender(event)) {
        throw new Error("Untrusted IPC request");
      }
      return handler(input);
    });
  }
  const off = updater.onChange((snapshot) => {
    const window = options.mainWindow();
    if (!window || window.isDestroyed() || window.webContents.isDestroyed()) return;
    window.webContents.send(botSkillUpdateEventChannels.changed, snapshot);
  });
  return () => {
    off();
    for (const channel of Object.keys(handlers)) ipcMain.removeHandler(channel);
  };
}

function updateInput(input: unknown, hashField: "expectedCurrentSha256" | "bundledSha256"): {
  botId: string; skillName: string; hash: string;
} {
  if (typeof input !== "object" || input === null || Array.isArray(input)) throw new Error("无效的技能更新请求");
  const { botId, skillName, [hashField]: hash } = input as Record<string, unknown>;
  if (typeof botId !== "string" || !botId || !isSkillName(skillName) || typeof hash !== "string" || !/^[a-f0-9]{64}$/u.test(hash)) {
    throw new Error("无效的技能更新请求");
  }
  return { botId, skillName, hash };
}
