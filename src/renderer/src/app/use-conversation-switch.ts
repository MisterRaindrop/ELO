import { useCallback, useLayoutEffect, useRef, useState } from "react";
import {
  ipcChannels,
  type AppSnapshot,
  type Language,
  type SessionRecord,
  type StartSessionResult,
} from "../../../shared/contracts";
import { handoffChannels, type HandoffInput, type HandoffResponse, type HandoffSource } from "../../../shared/handoff";
import type { StructuredChatSummary } from "../../../shared/structured-chat";
import { supportsNativeTerminalResume } from "../../../shared/structured-chat-capabilities";
import { terminalResumeCommand } from "../chat/structured-chats";
import { showToast } from "../Toasts";

interface SwitchOptions {
  language: Language;
  invoke<T>(channel: string, payload?: unknown): Promise<T>;
  /** Resolve cold page imports alongside IPC before retiring the source. */
  prepareChat?(): Promise<void>;
  prepareTerminal?(): Promise<void>;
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

// A failed import cannot cancel a launch that already reached the main process.
// Hold the source lock until that request settles to prevent a duplicate launch.
async function withDestination<T>(launch: Promise<T>, prepare?: () => Promise<void>): Promise<T> {
  if (!prepare) return launch;
  const [result, page] = await Promise.allSettled([launch, prepare()]);
  if (result.status === "rejected") throw result.reason;
  if (page.status === "rejected") throw page.reason;
  return result.value;
}

export function useConversationSwitch(options: SwitchOptions) {
  const { viewKey, language } = options;
  const zh = language === "zh-CN";
  // Keep the source mounted. Use the latest committed actions when the destination is ready.
  const actions = useRef(options);
  const mounted = useRef(false);
  useLayoutEffect(() => {
    actions.current = options;
  });
  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  // Even leaving and returning to the same pane supersedes the pending selection.
  const viewGeneration = useRef(0);
  useLayoutEffect(() => {
    viewGeneration.current += 1;
  }, [viewKey]);
  // All entry points for one source share this lock until retirement settles, including
  // events before React renders and a composer unmount/remount.
  const pending = useRef(new Set<string>());
  const [busy, setBusy] = useState<ReadonlySet<string>>(new Set());
  const run = useCallback(
    async (source: HandoffSource, start: (canSelect: () => boolean) => Promise<void>): Promise<void> => {
      const key = `${source.kind}:${source.id}`;
      if (!mounted.current || pending.current.has(key)) return;
      pending.current.add(key);
      setBusy(new Set(pending.current));
      const origin = viewGeneration.current;
      try {
        await start(() => viewGeneration.current === origin);
      } catch (error) {
        if (!mounted.current) return;
        showToast(
          zh ? "没能继续对话" : "Could not continue the conversation",
          error instanceof Error
            ? error.message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/u, "")
            : String(error),
          { tone: "error" },
        );
      } finally {
        pending.current.delete(key);
        if (mounted.current) setBusy(new Set(pending.current));
      }
    },
    [zh],
  );

  const handoffToChat = useCallback(
    (source: HandoffSource, options?: ChatOptions): Promise<void> =>
      run(source, async (canSelect) => {
        const { invoke, prepareChat } = actions.current;
        const result = await withDestination(
          invoke<HandoffResponse>(handoffChannels.handoff, { source, targetMode: "chat", ...options }),
          prepareChat,
        );
        if (!mounted.current) return;
        if (!result.chat) throw new Error(zh ? "找不到新建的聊天" : "Created chat not found");
        actions.current.addChat(result.chat);
        const hadSendError = Boolean(result.sendError);
        const transcriptAvailable = result.transcriptAvailable !== false;
        const deliveryPending = Boolean(result.deliveryPending);
        await actions.current.openChat(result.chat, canSelect(), source, {
          hadSendError,
          transcriptAvailable,
          ...(deliveryPending ? { deliveryPending: true } : {}),
        });
        if (!mounted.current) return;
        if (result.sendError) {
          showToast(
            zh ? "交接聊天已建好，但上下文没能发出" : "Handoff chat created, but context could not be sent",
            result.sendError,
            { tone: "error" },
          );
        } else if (!transcriptAvailable && source.kind === "terminal") {
          showToast(
            zh ? "已新建聊天（原终端已保留）" : "Opened new chat (original terminal kept)",
            zh
              ? "未能读取原终端会话记录，原终端未被关闭。"
              : "Could not read terminal transcript; the original terminal was kept running.",
            { tone: "error" },
          );
        }
      }),
    [run, zh],
  );

  const continueOrHandoffChatInTerminal = useCallback(
    (chat: StructuredChatSummary): Promise<void> => {
      const source = { kind: "chat", id: chat.id } as const;
      return run(source, async (canSelect) => {
        const { invoke, prepareTerminal } = actions.current;
        // A native conversation may have acquired or cleared its id since the sidebar rendered.
        const latest = supportsNativeTerminalResume(chat.agent)
          ? (await invoke<StructuredChatSummary[]>(ipcChannels.structuredChatList)).find(
              (candidate) => candidate.id === chat.id,
            )
          : chat;
        if (!mounted.current) return;
        if (!latest) throw new Error(zh ? "找不到原聊天" : "Source chat not found");
        const command = terminalResumeCommand(latest);
        let created: SessionRecord | undefined;
        let launchError: string | undefined;
        if (command) {
          // Fork a copy so the two agents never write the same conversation.
          const result = await withDestination(
            invoke<StartSessionResult>(ipcChannels.sessionStart, {
              hostId: latest.hostId,
              directory: latest.cwd,
              agent: "shell",
              prompt: command,
              continueChatId: latest.id,
              ...(latest.permission ? { permission: latest.permission } : {}),
            }),
            prepareTerminal,
          );
          created = result.hosts
            .find((entry) => entry.host.id === latest.hostId)
            ?.sessions.find((session) => session.id === result.startedSessionId);
          launchError =
            result.launchError ??
            (result.launch !== "sent"
              ? zh
                ? `请在终端里运行：${command}`
                : `Run this in the terminal: ${command}`
              : undefined);
        } else {
          const queued = actions.current.extraInstructionForChat?.(chat.id);
          const extraInstruction = queued instanceof Promise ? await queued : queued;
          if (!mounted.current) return;
          const result = await withDestination(
            invoke<HandoffResponse>(handoffChannels.handoff, {
              source,
              targetMode: "terminal",
              ...(extraInstruction ? { extraInstruction } : {}),
            }),
            prepareTerminal,
          );
          launchError = result.launchError;
          created = result.session;
          if (!mounted.current) return;
          if (!created && result.sessionId) {
            const snapshot = await invoke<AppSnapshot>(ipcChannels.snapshotGet);
            created = snapshot.hosts
              .find((entry) => entry.host.id === latest.hostId)
              ?.sessions.find((session) => session.id === result.sessionId);
          }
        }
        if (!mounted.current) return;
        if (!created) throw new Error(launchError || (zh ? "找不到新建的终端" : "Created terminal not found"));
        await actions.current.showTerminal(created, canSelect(), chat.id, Boolean(launchError));
        if (mounted.current && launchError) {
          showToast(
            zh ? "终端已建好，但没能接着这段对话" : "Terminal created, but the conversation could not be continued",
            launchError,
            { tone: "error" },
          );
        }
      });
    },
    [run, zh],
  );

  return { busy, handoffToChat, continueOrHandoffChatInTerminal };
}
