import { memo, useCallback, type RefObject } from "react";
import type { StructuredChatSummary } from "../../../shared/structured-chat";
import { ChatView, type ChatViewProps } from "../chat/ChatView";
import { StructuredChatComposerControls } from "../chat/StructuredChatComposerControls";
import { searchStructuredChatFiles } from "../chat/structured-chat-feed";

import type { ChatActions } from "./use-chat-tabs";

type ChatTabProps = Pick<ChatViewProps, "feed" | "language" | "visible" | "takeFocus" | "appearance"
  | "accountQuota" | "revealPromptRequest" | "openShareRequest" | "hostName" | "isRemoteHost" | "onAttachBrowserContext"> & {
  chat: StructuredChatSummary;
  actions: RefObject<ChatActions>;
};

export const ChatTab = memo(function ChatTab({ chat, actions, hostName, isRemoteHost, onAttachBrowserContext, ...props }: ChatTabProps) {
  const { id, hostId } = chat;
  const onOpenFile = useCallback((path: string, line?: number) => actions.current.openFile(hostId, path, line), [actions, hostId]);
  const onSearchFiles = useCallback((query: string) => searchStructuredChatFiles(id, query), [id]);
  const onForkSideChat = useCallback<NonNullable<ChatViewProps["onForkSideChat"]>>(
    (options) => actions.current.fork(id, options), [actions, id],
  );
  const onSideAsk = useCallback<NonNullable<ChatViewProps["onSideAsk"]>>(
    (citation) => actions.current.sideAsk(citation), [actions],
  );
  const onPromptRevealed = useCallback((request: number) => actions.current.promptRevealed(request), [actions]);
  const onShareOpened = useCallback((request: number) => actions.current.shareOpened(request), [actions]);
  const onOpenQuota = useCallback(() => actions.current.openQuota(), [actions]);
  const onHandoff = useCallback((mode: "terminal" | "chat") => actions.current.handoff(chat, mode), [actions, chat]);
  const onContinue = useCallback(() => onHandoff("terminal"), [onHandoff]);
  return (
    <div className={`structured-chat-pane${props.visible ? "" : " structured-chat-pane--hidden"}`}
      hidden={!props.visible} aria-hidden={!props.visible || undefined}>
      <ChatView
        {...props}
        cwd={chat.cwd}
        hostId={hostId}
        hostName={hostName}
        isRemoteHost={isRemoteHost}
        onAttachBrowserContext={onAttachBrowserContext}
        showHeader={false}
        onOpenFile={onOpenFile}
        onSearchFiles={onSearchFiles}
        composerControls={props.visible && <StructuredChatComposerControls chat={chat} feed={props.feed} language={props.language}
          accountQuota={props.accountQuota} onOpenQuota={onOpenQuota} />}
        onPromptRevealed={onPromptRevealed}
        onShareOpened={onShareOpened}
        onOpenQuota={onOpenQuota}
        onForkSideChat={onForkSideChat}
        onSideAsk={onSideAsk}
        onHandoff={onHandoff}
        onContinueInTerminal={onContinue}
      />
    </div>
  );
});
