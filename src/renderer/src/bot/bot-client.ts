import {
  botChannels,
  type BotChangedEvent,
  type BotConversationRecord,
  type BotDraftInput,
  type BotMessageRecord,
  type BotRecord,
  type BotWorkspaceSnapshot,
  type LeadLevel,
  type MessagePageInput,
  type QueuedBotMessage,
  type SendBotMessageInput,
} from "../../../shared/bot-contracts";

/** Renderer-side view of Moshi Core's Bot service. The UI never owns Bot data. */
export interface BotClient {
  /** Only the desktop IPC client shares the window's model catalog. */
  readonly catalogBridge?: Window["moshi"];
  snapshot(): Promise<BotWorkspaceSnapshot>;
  messages(input: MessagePageInput): Promise<BotMessageRecord[]>;
  createBot(draft: BotDraftInput): Promise<{ bot: BotRecord; conversation: BotConversationRecord }>;
  updateBot(id: string, draft: BotDraftInput): Promise<BotRecord>;
  deleteBot(id: string): Promise<void>;
  openDirect(botId: string): Promise<BotConversationRecord>;
  createGroup(name: string, memberIds: string[]): Promise<BotConversationRecord>;
  renameConversation(id: string, name: string): Promise<BotConversationRecord>;
  /** `removeWorkspace`: also move the chat's temporary workspace to the Trash. */
  deleteConversation(id: string, removeWorkspace?: boolean): Promise<void>;
  setLead(id: string, leadBotId: string | undefined, leadLevel: LeadLevel): Promise<BotConversationRecord>;
  sendMessage(input: SendBotMessageInput): Promise<BotMessageRecord | QueuedBotMessage>;
  addSystemNote(input: SendBotMessageInput): Promise<BotMessageRecord>;
  importLegacy(legacy: unknown): Promise<boolean>;
  invoke<T>(channel: string, payload?: unknown): Promise<T>;
  onChanged(listener: (event: BotChangedEvent) => void): () => void;
}

const legacyImports = new WeakMap<object, Promise<boolean>>();

/**
 * Hands the pre-Core workspace to Core. The app does this at startup and the Bot workspace again
 * when it opens: one request per window serves both. A failure may be retried.
 */
export function importLegacyBotWorkspace(): Promise<boolean> {
  const bridge = window.moshi;
  let pending = legacyImports.get(bridge);
  if (!pending) {
    pending = bridge.invoke<boolean>(botChannels.importLegacy, readLegacyBotWorkspace()).catch((error: unknown) => {
      legacyImports.delete(bridge);
      throw error;
    });
    legacyImports.set(bridge, pending);
  }
  return pending;
}

export function ipcBotClient(): BotClient {
  const invoke = <T>(channel: string, payload?: unknown): Promise<T> => window.moshi.invoke<T>(channel, payload);
  return {
    catalogBridge: window.moshi,
    snapshot: () => invoke(botChannels.snapshot),
    messages: (input) => invoke(botChannels.messages, input),
    createBot: (draft) => invoke(botChannels.createBot, draft),
    updateBot: (id, draft) => invoke(botChannels.updateBot, { id, draft }),
    deleteBot: (id) => invoke(botChannels.deleteBot, id),
    openDirect: (botId) => invoke(botChannels.openDirect, botId),
    createGroup: (name, memberIds) => invoke(botChannels.createGroup, { name, memberIds }),
    renameConversation: (id, name) => invoke(botChannels.renameConversation, { id, name }),
    deleteConversation: (id, removeWorkspace) => invoke(botChannels.deleteConversation, removeWorkspace ? { id, removeWorkspace } : id),
    setLead: (id, leadBotId, leadLevel) => invoke(botChannels.setLead, { id, leadBotId, leadLevel }),
    sendMessage: (input) => invoke(botChannels.sendMessage, input),
    addSystemNote: (input) => invoke(botChannels.addSystemNote, input),
    importLegacy: () => importLegacyBotWorkspace(),
    invoke,
    // Optional so a window without Bot Core (or a test double) still renders the sidebar.
    onChanged: (listener) => window.moshi.onBotChanged?.(listener) ?? (() => undefined),
  };
}

export const LEGACY_BOT_STORAGE_KEY = "moshi-hub.bot-workspace.v1";

/** Reads the pre-Core workspace so Core can import it once. The stored copy is kept as a backup. */
export function readLegacyBotWorkspace(): unknown {
  try {
    const getItem = window.localStorage?.getItem;
    if (typeof getItem !== "function") return null;
    const stored = getItem.call(window.localStorage, LEGACY_BOT_STORAGE_KEY);
    return stored ? JSON.parse(stored) as unknown : null;
  } catch {
    return null;
  }
}

export function newClientMessageId(): string {
  return `client-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}
