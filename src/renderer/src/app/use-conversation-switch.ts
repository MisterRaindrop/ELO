import { useLayoutEffect, useRef, useState } from "react";
import { ipcChannels, type AppSnapshot, type Language, type SessionRecord, type StartSessionResult } from "../../../shared/contracts";
import { handoffChannels, type HandoffInput, type HandoffResponse, type HandoffSource } from "../../../shared/handoff";
import type { StructuredChatSummary } from "../../../shared/structured-chat";
import { supportsNativeTerminalResume } from "../../../shared/structured-chat-capabilities";
import { terminalResumeCommand } from "../chat/structured-chats";
import { showToast } from "../Toasts";

interface SwitchOptions {
  language: Language;
  invoke<T>(channel: string, payload?: unknown): Promise<T>;
  addChat(chat: StructuredChatSummary): void;
  openChat(
    chat: StructuredChatSummary,
    select: boolean,
    source: HandoffSource,
    outcome: { hadSendError: boolean; transcriptAvailable: boolean; deliveryPending?: boolean },
  ): void | Promise<void>;
  showTerminal(
    session: SessionRecord,
    select: boolean,
    sourceChatId: string,
    hadLaunchError: boolean,
  ): void | Promise<void>;
  /** Optional extra context (e.g. queued follow-ups) to carry into a chat -> terminal handoff. */
  extraInstructionForChat?(chatId: string): string | undefined | Promise<string | undefined>;
  /** A late result must not take focus back from a newer navigation or pane toggle. */
  viewKey?: string;
}

type ChatOptions = Pick<HandoffInput, "targetAgentType" | "model" | "effort" | "permission">;

export function useConversationSwitch({
  language, invoke, addChat, openChat, showTerminal, extraInstructionForChat, viewKey,
}: SwitchOptions) {
  const zh = language === "zh-CN";
  // Even leaving and returning to the same pane supersedes the pending selection.
  const viewGeneration = useRef(0);
  useLayoutEffect(() => { viewGeneration.current += 1; }, [viewKey]);
  // All entry points for one source share this lock until retirement settles, including
  // events before React renders and a composer unmount/remount.
  const pending = useRef(new Set<string>());
  const [busy, setBusy] = useState<ReadonlySet<string>>(new Set());
  const run = async (source: HandoffSource, start: (canSelect: () => boolean) => Promise<void>): Promise<void> => {
    const key = `${source.kind}:${source.id}`;
    if (pending.current.has(key)) return;
    pending.current.add(key);
    setBusy(new Set(pending.current));
    const origin = viewGeneration.current;
    try {
      await start(() => viewGeneration.current === origin);
    } catch (error) {
      showToast(
        zh ? "没能继续对话" : "Could not continue the conversation",
        error instanceof Error ? error.message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/u, "") : String(error),
      );
    } finally {
      pending.current.delete(key);
      setBusy(new Set(pending.current));
    }
  };

  const handoffToChat = (source: HandoffSource, options?: ChatOptions): Promise<void> =>
    run(source, async (canSelect) => {
      const result = await invoke<HandoffResponse>(handoffChannels.handoff, { source, targetMode: "chat", ...options });
      if (!result.chat) throw new Error(zh ? "找不到新建的聊天" : "Created chat not found");
      addChat(result.chat);
      const hadSendError = Boolean(result.sendError);
      const transcriptAvailable = result.transcriptAvailable !== false;
      const deliveryPending = Boolean(result.deliveryPending);
      await openChat(result.chat, canSelect(), source, {
        hadSendError,
        transcriptAvailable,
        ...(deliveryPending ? { deliveryPending: true } : {}),
      });
      if (result.sendError) {
        showToast(zh ? "交接聊天已建好，但上下文没能发出" : "Handoff chat created, but context could not be sent", result.sendError);
      } else if (!transcriptAvailable && source.kind === "terminal") {
        showToast(
          zh ? "已新建聊天（原终端已保留）" : "Opened new chat (original terminal kept)",
          zh ? "未能读取原终端会话记录，原终端未被关闭。" : "Could not read terminal transcript; the original terminal was kept running.",
        );
      }
    });

  const continueOrHandoffChatInTerminal = (chat: StructuredChatSummary): Promise<void> => {
    const source = { kind: "chat", id: chat.id } as const;
    return run(source, async (canSelect) => {
      // A native conversation may have acquired or cleared its id since the sidebar rendered.
      const latest = supportsNativeTerminalResume(chat.agent)
        ? (await invoke<StructuredChatSummary[]>(ipcChannels.structuredChatList)).find((candidate) => candidate.id === chat.id)
        : chat;
      if (!latest) throw new Error(zh ? "找不到原聊天" : "Source chat not found");
      const command = terminalResumeCommand(latest);
      let created: SessionRecord | undefined;
      let launchError: string | undefined;
      if (command) {
        // Fork a copy so the two agents never write the same conversation.
        const result = await invoke<StartSessionResult>(ipcChannels.sessionStart, {
          hostId: latest.hostId,
          directory: latest.cwd,
          agent: "shell",
          prompt: command,
          continueChatId: latest.id,
          ...(latest.permission ? { permission: latest.permission } : {}),
        });
        created = result.hosts.find((entry) => entry.host.id === latest.hostId)?.sessions.find((session) => session.id === result.startedSessionId);
        launchError = result.launchError ?? (result.launch !== "sent"
          ? (zh ? `请在终端里运行：${command}` : `Run this in the terminal: ${command}`) : undefined);
      } else {
        const queued = extraInstructionForChat?.(chat.id);
        const extraInstruction = queued instanceof Promise ? await queued : queued;
        const result = await invoke<HandoffResponse>(handoffChannels.handoff, {
          source,
          targetMode: "terminal",
          ...(extraInstruction ? { extraInstruction } : {}),
        });
        launchError = result.launchError;
        created = result.session;
        if (!created && result.sessionId) {
          const snapshot = await invoke<AppSnapshot>(ipcChannels.snapshotGet);
          created = snapshot.hosts.find((entry) => entry.host.id === latest.hostId)?.sessions.find((session) => session.id === result.sessionId);
        }
      }
      if (!created) throw new Error(launchError || (zh ? "找不到新建的终端" : "Created terminal not found"));
      await showTerminal(created, canSelect(), chat.id, Boolean(launchError));
      if (launchError) {
        showToast(zh ? "终端已建好，但没能接着这段对话" : "Terminal created, but the conversation could not be continued", launchError);
      }
    });
  };

  return { busy, handoffToChat, continueOrHandoffChatInTerminal };
}
