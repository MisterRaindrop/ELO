import { BrowserWindow, ipcMain } from "electron";
import {
  botChangedChannel,
  botChannels,
  isBrainProvider,
  type BotChangedEvent,
  type BotConversationRecord,
  type BotMessageRecord,
  type BotWorkspaceSnapshot,
  type BrainProvider,
  type LeadLevel,
  type QueuedBotMessage,
  type SendBotMessageInput,
} from "../../shared/bot-contracts";
import type { Language } from "../../shared/contracts";
import { isAgentBackendId } from "../../shared/execution-contracts";
import { parseAttachments, type BotRepository } from "./BotRepository";
import { resolveReplyTo } from "./bot-group-reply";

type Handler = (input: unknown) => unknown;

export interface BotIpcOptions {
  trustedSender?: (event: Electron.IpcMainInvokeEvent) => boolean;
  getLanguage?: () => Language;
  defaultBrainProvider?: () => Promise<BrainProvider | undefined> | BrainProvider | undefined;
  defaultApprovalLevel?: () => Promise<LeadLevel | undefined> | LeadLevel | undefined;
  /** Rejects a message before it is persisted (for example, secret native prompts must use their masked card). */
  validateUserMessage?(conversationId: string, replyToExecutionId: string | undefined, text: string): void;
  /** Called after a user message is stored for the first time. */
  onUserMessage?(message: BotMessageRecord, replyToExecutionId?: string): void;
  submitUserMessage?(input: SendBotMessageInput): Promise<BotMessageRecord | QueuedBotMessage> | BotMessageRecord | QueuedBotMessage;
  /** Extra handlers contributed by later Core services (executions, hooks). */
  extraHandlers?: Record<string, Handler>;
  /** Adds execution state to the workspace snapshot. */
  decorateSnapshot?(snapshot: BotWorkspaceSnapshot): BotWorkspaceSnapshot;
  /** Lets other Core services trigger a renderer refresh. */
  subscribeChanges?(emit: (conversationIds: string[]) => void): () => void;
  /** A conversation's options were saved; `workspaceChanged` when the request set its workspace. */
  afterConversationOptions?(conversationId: string, workspaceChanged: boolean, changes?: { workspaceChanged: boolean; permissionChanged: boolean }): void;
  /** A group's lead or lead permission level changed. */
  afterLeadChanged?(conversationId: string): void;
  /** A group was deleted; `removeWorkspace` when the user also asked to remove its temporary workspace. */
  afterConversationDeleted?(conversation: BotConversationRecord, removeWorkspace: boolean): void;
}

export function registerBotIpc(repository: BotRepository, options: BotIpcOptions = {}): () => void {
  const handlers: Record<string, Handler> = {
    [botChannels.snapshot]: () => options.decorateSnapshot?.(repository.snapshot()) ?? repository.snapshot(),
    [botChannels.messages]: (input) => {
      const value = record(input);
      return repository.messages(id(value.conversationId), {
        beforeId: value.beforeId === undefined ? undefined : id(value.beforeId),
        limit: typeof value.limit === "number" ? value.limit : undefined,
      });
    },
    [botChannels.createBot]: (input) => {
      const finish = (resolvedProvider: BrainProvider | undefined, resolvedApproval: LeadLevel | undefined) => {
        const defaultBrainProvider = isBrainProvider(resolvedProvider) ? resolvedProvider : undefined;
        return repository.createBot(input as never, undefined, {
          language: options.getLanguage?.(),
          ...(defaultBrainProvider ? { defaultBrainProvider } : {}),
          ...(resolvedApproval ? { defaultApprovalLevel: resolvedApproval } : {}),
        });
      };
      const resolvedProvider = options.defaultBrainProvider?.();
      const resolvedApproval = options.defaultApprovalLevel?.();
      const isPromise = (value: unknown): value is PromiseLike<unknown> => Boolean(value && typeof (value as PromiseLike<unknown>).then === "function");
      if (isPromise(resolvedProvider) || isPromise(resolvedApproval)) {
        return Promise.all([resolvedProvider, resolvedApproval]).then(([provider, approval]) =>
          finish(provider as BrainProvider | undefined, approval as LeadLevel | undefined),
        );
      }
      return finish(resolvedProvider as BrainProvider | undefined, resolvedApproval as LeadLevel | undefined);
    },
    [botChannels.updateBot]: (input) => {
      const value = record(input);
      return repository.updateBot(id(value.id), value.draft as never);
    },
    [botChannels.deleteBot]: (input) => repository.deleteBot(id(input)),
    [botChannels.openDirect]: (input) => repository.openDirect(id(input)),
    [botChannels.createGroup]: (input) => {
      const value = record(input);
      return repository.createGroup({ name: value.name, memberIds: value.memberIds });
    },
    [botChannels.renameConversation]: (input) => {
      const value = record(input);
      return repository.renameConversation(id(value.id), value.name);
    },
    [botChannels.deleteConversation]: (input) => {
      // A plain id, or `{ id, removeWorkspace }`.
      const value = typeof input === "string" ? { id: input } : record(input);
      const conversation = repository.getConversation(id(value.id));
      repository.deleteConversation(id(value.id));
      if (conversation) options.afterConversationDeleted?.(conversation, value.removeWorkspace === true);
    },
    [botChannels.setLead]: (input) => {
      const value = record(input);
      const saved = repository.setLead(id(value.id), value.leadBotId, value.leadLevel);
      options.afterLeadChanged?.(saved.id);
      return saved;
    },
    [botChannels.sendMessage]: (input) => {
      const value = record(input);
      const attachments = parseAttachments(value.attachments);
      const conversationId = id(value.conversationId);
      const replyTo = value.replyToExecutionId === undefined ? undefined : id(value.replyToExecutionId);
      const messageText = text(value.text);
      const deliveryMode = value.deliveryMode;
      if (deliveryMode !== undefined && deliveryMode !== "auto" && deliveryMode !== "queue" && deliveryMode !== "steer" && deliveryMode !== "parallel") throw new Error("无效的消息投递模式");
      const targetAgentId = value.targetAgentId;
      if (targetAgentId !== undefined && !isAgentBackendId(targetAgentId)) throw new Error("无效的 Agent");
      options.validateUserMessage?.(conversationId, replyTo, messageText);
      if (options.submitUserMessage) return options.submitUserMessage({
        conversationId, clientMessageId: id(value.clientMessageId), text: messageText,
        ...(replyTo !== undefined ? { replyToExecutionId: replyTo } : {}),
        ...(value.replyToMessageId !== undefined ? { replyToMessageId: id(value.replyToMessageId) } : {}),
        ...(attachments.length ? { attachments } : {}), ...(deliveryMode !== undefined ? { deliveryMode } : {}),
        ...(isAgentBackendId(targetAgentId) ? { targetAgentId } : {}),
      });
      // A reply to one message keeps a quote of it; replying to a member addresses that member.
      const quoted = value.replyToMessageId === undefined ? undefined
        : resolveReplyTo(repository, conversationId, id(value.replyToMessageId), options.getLanguage?.());
      const result = repository.appendMessage({
        conversationId,
        clientMessageId: id(value.clientMessageId),
        sender: "me",
        text: messageText,
        ...(attachments.length ? { meta: { kind: "attachments", items: attachments } } : {}),
        ...(quoted ? { replyTo: quoted } : {}),
      });
      if (result.created) options.onUserMessage?.(result.message, replyTo);
      return result.message;
    },
    [botChannels.addSystemNote]: (input) => {
      const value = record(input);
      return repository.appendMessage({
        conversationId: id(value.conversationId),
        clientMessageId: id(value.clientMessageId),
        sender: "system",
        text: text(value.text),
      }).message;
    },
    [botChannels.importLegacy]: (input) => repository.initialize(input, options.getLanguage?.()),
    [botChannels.setConversationOptions]: (input) => {
      const value = record(input);
      const saved = repository.setConversationOptions(id(value.id), {
        reasoningEffort: value.reasoningEffort,
        approvalLevel: value.approvalLevel,
        brainProvider: value.brainProvider,
        brainModel: value.brainModel,
        linkedTargets: value.linkedTargets,
        workspace: value.workspace,
      });
      const workspaceChanged = value.workspace !== undefined;
      const permissionChanged = value.approvalLevel !== undefined;
      options.afterConversationOptions?.(saved.id, workspaceChanged, { workspaceChanged, permissionChanged });
      return saved;
    },
    ...options.extraHandlers,
  };

  for (const [channel, handler] of Object.entries(handlers)) {
    ipcMain.handle(channel, (event, input) => {
      if (event.senderFrame !== event.sender.mainFrame || (options.trustedSender && !options.trustedSender(event))) throw new Error("Untrusted Bot request");
      return handler(input);
    });
  }
  const broadcast = (conversationIds: string[]): void => {
    const payload: BotChangedEvent = { conversationIds };
    if (conversationIds.length) {
      payload.botIds = [...new Set(conversationIds.flatMap((id) => repository.botIdsForConversation(id)))];
    }
    for (const window of BrowserWindow.getAllWindows()) {
      if (!window.isDestroyed()) window.webContents.send(botChangedChannel, payload);
    }
  };
  const unsubscribe = repository.onChange(broadcast);
  const unsubscribeExtra = options.subscribeChanges?.(broadcast);
  return () => {
    unsubscribe();
    unsubscribeExtra?.();
    Object.keys(handlers).forEach((channel) => ipcMain.removeHandler(channel));
  };
}

function record(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("无效的请求");
  return value as Record<string, unknown>;
}

function id(value: unknown): string {
  if (typeof value !== "string" || !value || value.length > 200) throw new Error("无效的 ID");
  return value;
}

function text(value: unknown): string {
  if (typeof value !== "string") throw new Error("无效的消息");
  return value;
}
