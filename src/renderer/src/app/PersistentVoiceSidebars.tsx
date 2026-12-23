import { lazy, Suspense, useEffect, useState } from "react";
import type { Language } from "../../../shared/contracts";
import type { VoiceOpenDocument, VoiceSource } from "../../../shared/voice";
import { voiceSourceKey } from "./workspace-helpers";

const LazyVoiceSidebar = lazy(() =>
  import("../voice/VoiceSidebar").then((mod) => ({ default: mod.VoiceSidebar })),
);

/** Cap warm hidden voice discussions so LiveKit / Mermaid / audio buffers don't grow unboundedly across sessions. */
const MAX_RETAINED_VOICE_SIDEBARS = 3;

export interface PersistentVoiceSidebarsProps {
  visible: boolean;
  language: Language;
  source?: VoiceSource;
  sessionKeys: Set<string>;
  openDocuments: VoiceOpenDocument[];
  readTerminalContext(source: { hostId: string; sessionId: string }): Pick<VoiceSource, "terminalSnapshot" | "sessionRuntimeState">;
  onClose(): void;
  onSendBack(sessionId: string, text: string): Promise<void>;
  onOpenVoiceSettings(): void;
}

/**
 * Keep recently opened voice discussions mounted while the user visits another
 * Session (up to a bounded LRU cap), while lazy-loading VoiceSidebar so LiveKit
 * and Mermaid chunks are never parsed until Voice is actually opened.
 */
export function PersistentVoiceSidebars({
  visible,
  language,
  source,
  sessionKeys,
  openDocuments,
  readTerminalContext,
  onClose,
  onSendBack,
  onOpenVoiceSettings,
}: PersistentVoiceSidebarsProps): React.JSX.Element | null {
  const [openedSources, setOpenedSources] = useState<Array<[string, VoiceSource]>>([]);
  const [openedUnlinked, setOpenedUnlinked] = useState(false);
  const currentKey = source ? voiceSourceKey(source) : undefined;

  useEffect(() => {
    if (!visible) return;
    if (!source || !currentKey) {
      setOpenedUnlinked(true);
      return;
    }
    setOpenedSources((current) => {
      const idx = current.findIndex(([k]) => k === currentKey);
      if (idx === current.length - 1 && current[idx]?.[1].projectPath === source.projectPath) {
        return current;
      }
      const next = current.filter(([k]) => k !== currentKey);
      next.push([currentKey, source]);
      return next.length > MAX_RETAINED_VOICE_SIDEBARS
        ? next.slice(next.length - MAX_RETAINED_VOICE_SIDEBARS)
        : next;
    });
  }, [visible, currentKey, source?.hostId, source?.sessionId, source?.projectPath]);

  useEffect(() => {
    setOpenedSources((current) => {
      const retained = current.filter(([key]) => sessionKeys.has(key));
      return retained.length === current.length ? current : retained;
    });
  }, [sessionKeys]);

  const renderedEntries = [...openedSources];
  if (visible && source && currentKey && !renderedEntries.some(([k]) => k === currentKey)) {
    renderedEntries.push([currentKey, source]);
  }
  const showUnlinked = openedUnlinked || (visible && !source);
  if (renderedEntries.length === 0 && !showUnlinked) return null;

  return (
    <Suspense fallback={null}>
      {renderedEntries.map(([key, openedSource]) => (
        <LazyVoiceSidebar
          key={key}
          visible={visible && key === currentKey}
          language={language}
          source={openedSource}
          openDocuments={openDocuments}
          readTerminalContext={readTerminalContext}
          onClose={onClose}
          onSendBack={onSendBack}
          onOpenVoiceSettings={onOpenVoiceSettings}
        />
      ))}
      {/* A discussion without a linked Session. */}
      {showUnlinked ? (
        <LazyVoiceSidebar
          key="chat"
          visible={visible && !source}
          language={language}
          openDocuments={openDocuments}
          readTerminalContext={readTerminalContext}
          onClose={onClose}
          onSendBack={onSendBack}
          onOpenVoiceSettings={onOpenVoiceSettings}
        />
      ) : null}
    </Suspense>
  );
}
