import { useLayoutEffect, useMemo, useRef, type RefObject } from "react";
import type { StructuredChatSummary } from "../../../shared/structured-chat";
import type { ChatViewProps } from "../chat/ChatView";

// Tab order, persisted drafts and the MRU of mounted views have different lifetimes.
const WARM_LIMIT = 3;
export function useMountedChats(tabs: readonly string[], front?: string): readonly string[] {
  const committed = useRef<readonly string[]>([]);
  const mounted = useMemo(() => {
    const warm = committed.current.filter((id) => id !== front && tabs.includes(id)).slice(0, WARM_LIMIT);
    return front ? [front, ...warm] : warm;
  }, [front, tabs]);
  useLayoutEffect(() => { committed.current = mounted; }, [mounted]);
  return mounted;
}

export interface ChatActions {
  openFile(hostId: string, path: string, line?: number): void;
  fork(id: string, options: Parameters<NonNullable<ChatViewProps["onForkSideChat"]>>[0]): Promise<void>;
  sideAsk: NonNullable<ChatViewProps["onSideAsk"]>;
  handoff(chat: StructuredChatSummary, mode: "terminal" | "chat"): Promise<void>;
  promptRevealed(request: number): void;
  shareOpened(request: number): void;
  openQuota(): void;
}

export function useChatActions(actions: ChatActions): RefObject<ChatActions> {
  const latest = useRef(actions);
  useLayoutEffect(() => { latest.current = actions; });
  return latest;
}
