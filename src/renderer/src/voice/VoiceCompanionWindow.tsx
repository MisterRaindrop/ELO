import { useCallback, useEffect, useRef, useState } from "react";
import type { ActionProposal } from "../../../main/voice/action-broker";
import { ipcChannels, type AppSnapshot, type Language } from "../../../shared/contracts";
import {
  VOICE_COMPANION_DEFAULT_SHORTCUT,
  voiceCompanionChannels,
  type VoiceCompanionState,
} from "../../../shared/voice-companion";
import {
  voiceActionChannels,
  type VoiceActionApprovalMode,
} from "../../../shared/voice-settings";
import { activeLanguage } from "../locale";
import { DISPLAY_SETTINGS_STORAGE_KEY, loadDisplaySettings, resolveColorScheme } from "../display-settings";
import { VoiceSidebar } from "./VoiceSidebar";
import { updateVoiceFeatureSettings, useVoiceFeatureSettings } from "./voice-plugin";
import "./VoiceCompanionWindow.css";

const defaultCompanionState: VoiceCompanionState = {
  open: true,
  mode: "expanded",
  alwaysOnTop: true,
  pendingApprovalCount: 0,
  callActive: false,
  shortcut: VOICE_COMPANION_DEFAULT_SHORTCUT,
};

const approvalModes: readonly {
  value: VoiceActionApprovalMode;
  short: Record<Language, string>;
}[] = [
  { value: "approve-each", short: { "zh-CN": "默认", en: "Default" } },
  { value: "read-only", short: { "zh-CN": "只读", en: "Read-only" } },
  { value: "auto-low-risk", short: { "zh-CN": "自动", en: "Auto" } },
  { value: "full-auto", short: { "zh-CN": "完全访问", en: "Full access" } },
];

const actionTitles: Record<ActionProposal["action"], Record<Language, string>> = {
  create_task: { "zh-CN": "新建任务", en: "Create task" },
  update_task_stage: { "zh-CN": "移动任务阶段", en: "Move task stage" },
  send_to_session: { "zh-CN": "推送指令到终端", en: "Send to terminal" },
  send_to_bot: { "zh-CN": "推送消息到 Bot", en: "Send to Bot" },
  reply_bot_question: { "zh-CN": "回复 Bot 提问", en: "Reply to Bot" },
};

function proposalPreview(proposal: ActionProposal): string {
  const params = proposal.params as Record<string, unknown>;
  if (typeof params.text === "string" && params.text.trim()) return params.text.trim();
  if (typeof params.title === "string" && params.title.trim()) return params.title.trim();
  if (typeof params.stage === "string" && params.stage.trim()) return `→ ${params.stage.trim()}`;
  return proposal.targetDisplayName || proposal.target.id;
}

export function VoiceCompanionWindow(): React.JSX.Element {
  const [language, setLanguage] = useState<Language>(() => activeLanguage());
  const [state, setState] = useState<VoiceCompanionState>(defaultCompanionState);
  const [proposals, setProposals] = useState<ActionProposal[]>([]);
  const [decidingId, setDecidingId] = useState<string>();
  const [decisionError, setDecisionError] = useState("");
  const [draggingOrb, setDraggingOrb] = useState(false);
  const [skin, setSkin] = useState<{ id: string; style: React.CSSProperties }>();
  const orbDragRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    sentX: number;
    sentY: number;
    dragged: boolean;
  } | null>(null);
  const suppressOrbClickRef = useRef(false);
  const featureSettings = useVoiceFeatureSettings();
  const lang = activeLanguage(language);
  const t = (zh: string, en: string): string => (lang === "en" ? en : zh);

  const effectiveApprovalMode: VoiceActionApprovalMode = !featureSettings.writeActionsEnabled
    ? "read-only"
    : featureSettings.actionApprovalMode;

  useEffect(() => {
    const media = window.matchMedia?.("(prefers-color-scheme: dark)");
    const channel = window.BroadcastChannel ? new BroadcastChannel("elo.voice-companion.appearance") : undefined;
    const applyTheme = (theme: "light" | "dark"): void => {
      document.documentElement.dataset.theme = theme;
      document.documentElement.style.colorScheme = theme;
    };
    const sync = (): void => {
      applyTheme(resolveColorScheme(loadDisplaySettings().appearance, media?.matches ?? true));
      channel?.postMessage("sync");
    };
    const storage = (event: StorageEvent): void => {
      if (event.key === null || event.key === DISPLAY_SETTINGS_STORAGE_KEY) sync();
    };
    if (channel) channel.onmessage = ({ data }) => {
      if (data?.theme !== "light" && data?.theme !== "dark") return;
      applyTheme(data.theme);
      const style = Object.fromEntries(Object.entries(data.palette ?? {})
        .filter(([key, value]) => key.startsWith("--skin-") && typeof value === "string"));
      setSkin(data.skin ? { id: data.skin, style } : undefined);
    };
    sync();
    media?.addEventListener?.("change", sync);
    window.addEventListener("storage", storage);
    window.addEventListener("focus", sync);
    document.addEventListener("visibilitychange", sync);
    return () => {
      media?.removeEventListener?.("change", sync);
      window.removeEventListener("storage", storage);
      window.removeEventListener("focus", sync);
      document.removeEventListener("visibilitychange", sync);
      channel?.close();
    };
  }, [state.open]);

  useEffect(() => {
    document.documentElement.classList.add("voice-companion-document");
    document.body.classList.add("voice-companion-body");
    return () => {
      document.documentElement.classList.remove("voice-companion-document");
      document.body.classList.remove("voice-companion-body");
    };
  }, []);

  useEffect(() => {
    let active = true;
    const bridge = window.moshi;
    if (!bridge?.invoke) return;

    void bridge.invoke<AppSnapshot>(ipcChannels.snapshotGet)
      .then((snapshot) => {
        if (active && (snapshot?.language === "zh-CN" || snapshot?.language === "en")) {
          setLanguage(snapshot.language);
        }
      })
      .catch(() => undefined);

    void bridge.invoke<VoiceCompanionState>(voiceCompanionChannels.getState)
      .then((next) => { if (active && next) setState(next); })
      .catch(() => undefined);

    void bridge.invoke<ActionProposal[]>(voiceActionChannels.listProposals)
      .then((items) => { if (active && Array.isArray(items)) setProposals(items); })
      .catch(() => undefined);

    const offState = bridge.onVoiceCompanionChanged?.((next) => {
      if (active && next) setState(next);
    });
    const offActions = bridge.onVoiceActionChanged?.((items) => {
      if (active && Array.isArray(items)) setProposals(items as ActionProposal[]);
    });
    const offSnapshot = bridge.onSnapshotChanged?.((raw) => {
      const snap = raw as Partial<AppSnapshot> | undefined;
      if (active && (snap?.language === "zh-CN" || snap?.language === "en")) {
        setLanguage(snap.language);
      }
    });
    return () => {
      active = false;
      offState?.();
      offActions?.();
      offSnapshot?.();
    };
  }, []);

  const setApprovalMode = useCallback((mode: VoiceActionApprovalMode): void => {
    void updateVoiceFeatureSettings({
      actionApprovalMode: mode,
      writeActionsEnabled: mode !== "read-only",
      crossSessionReadEnabled: true,
    }).catch(() => undefined);
  }, []);

  const decideProposal = useCallback(async (proposal: ActionProposal, allow: boolean): Promise<void> => {
    setDecidingId(proposal.id);
    setDecisionError("");
    try {
      await window.moshi.invoke(allow ? voiceActionChannels.approve : voiceActionChannels.decline, {
        proposalId: proposal.id,
        paramsHash: proposal.paramsHash,
      });
    } catch (error) {
      setDecisionError(error instanceof Error ? error.message : t("操作失败，请重试。", "Action failed. Try again."));
    } finally {
      setDecidingId(undefined);
    }
  }, [lang]);

  const handleCallActiveChange = useCallback((active: boolean): void => {
    void window.moshi.invoke(voiceCompanionChannels.setCallActive, { active }).catch(() => undefined);
  }, []);

  const handleSetMode = useCallback((mode: "orb" | "expanded"): void => {
    void window.moshi.invoke<VoiceCompanionState>(voiceCompanionChannels.setMode, { mode })
      .then((next) => { if (next) setState(next); })
      .catch(() => undefined);
  }, []);

  const handleTogglePin = useCallback((): void => {
    void window.moshi.invoke<VoiceCompanionState>(voiceCompanionChannels.setAlwaysOnTop, { alwaysOnTop: !state.alwaysOnTop })
      .then((next) => { if (next) setState(next); })
      .catch(() => undefined);
  }, [state.alwaysOnTop]);

  const handleClose = useCallback((): void => {
    void window.moshi.invoke(voiceCompanionChannels.close).catch(() => undefined);
  }, []);

  const handleOpenSettings = useCallback((): void => {
    void window.moshi.invoke(voiceCompanionChannels.openSettings).catch(() => undefined);
  }, []);

  const sendBack = useCallback(async (sessionId: string, text: string): Promise<void> => {
    await window.moshi.invoke(ipcChannels.agentPaste, { sessionId, text });
  }, []);

  const handleOrbPointerDown = useCallback((event: React.PointerEvent<HTMLElement>): void => {
    if (event.button !== 0) return;
    suppressOrbClickRef.current = false;
    orbDragRef.current = {
      pointerId: event.pointerId,
      startX: event.screenX,
      startY: event.screenY,
      sentX: 0,
      sentY: 0,
      dragged: false,
    };
    event.currentTarget.setPointerCapture?.(event.pointerId);
  }, []);

  const handleOrbPointerMove = useCallback((event: React.PointerEvent<HTMLElement>): void => {
    const drag = orbDragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    const totalX = event.screenX - drag.startX;
    const totalY = event.screenY - drag.startY;
    if (!drag.dragged && Math.hypot(totalX, totalY) < 4) return;
    if (!drag.dragged) {
      drag.dragged = true;
      setDraggingOrb(true);
    }
    const targetX = Math.round(totalX);
    const targetY = Math.round(totalY);
    const dx = targetX - drag.sentX;
    const dy = targetY - drag.sentY;
    if (dx !== 0 || dy !== 0) {
      drag.sentX = targetX;
      drag.sentY = targetY;
      window.moshi?.send?.(voiceCompanionChannels.moveBy, { dx, dy });
    }
  }, []);

  const finishOrbPointerDrag = useCallback((event: React.PointerEvent<HTMLElement>): void => {
    const drag = orbDragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    orbDragRef.current = null;
    if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    if (drag.dragged) {
      // Recheck the final native bounds, even if the last move had no delta.
      window.moshi?.send?.(voiceCompanionChannels.moveBy, { dx: 0, dy: 0 });
      suppressOrbClickRef.current = true;
      setDraggingOrb(false);
    }
  }, []);

  const handleOrbClick = useCallback((): void => {
    if (suppressOrbClickRef.current) {
      suppressOrbClickRef.current = false;
      return;
    }
    handleSetMode("expanded");
  }, [handleSetMode]);

  const pendingProposal = proposals[0];
  const isOrb = state.mode === "orb";

  return (
    <div className={`voice-companion voice-companion--${state.mode}${state.callActive ? " is-live" : ""}`} data-skin={skin?.id} style={skin?.style}>
      {/* Keep VoiceSidebar mounted across orb <-> expanded transitions so active calls stay uninterrupted. */}
      <div className="voice-companion__panel" hidden={isOrb}>
        <header className="voice-companion__titlebar">
          <div className="voice-companion__brand">
            <span className={`voice-companion__dot${state.callActive ? " is-live" : ""}`} aria-hidden="true" />
            <span className="voice-companion__title">{t("ELO 语音助手", "ELO Companion")}</span>
            {proposals.length > 0 ? (
              <span className="voice-companion__badge" title={t("待确认动作", "Pending approvals")}>
                {proposals.length}
              </span>
            ) : null}
          </div>
          <div className="voice-companion__controls">
            <button
              type="button"
              className={`voice-companion__icon-btn${state.alwaysOnTop ? " is-active" : ""}`}
              aria-label={state.alwaysOnTop ? t("取消置顶悬浮", "Unpin floating window") : t("置顶悬浮", "Keep floating on top")}
              aria-pressed={state.alwaysOnTop}
              title={state.alwaysOnTop ? t("已置顶悬浮（切出 ELO 仍可见）", "Pinned on top across apps") : t("开启置顶悬浮", "Pin on top across apps")}
              onClick={handleTogglePin}
            >
              <PinGlyph />
            </button>
            <button
              type="button"
              className="voice-companion__icon-btn"
              aria-label={t("最小化为悬浮图标", "Minimize to floating orb")}
              title={t("收起为悬浮图标（保持通话与审批提醒）", "Collapse to floating orb")}
              onClick={() => handleSetMode("orb")}
            >
              <OrbGlyph />
            </button>
            <button
              type="button"
              className="voice-companion__icon-btn"
              aria-label={t("隐藏悬浮窗", "Hide companion")}
              title={t("隐藏悬浮窗", "Hide companion")}
              onClick={handleClose}
            >
              <CloseGlyph />
            </button>
          </div>
        </header>
        <div className="voice-companion__body">
          <VoiceSidebar
            visible={!isOrb}
            companion
            approvalControl={{ mode: effectiveApprovalMode, onChange: setApprovalMode }}
            companionFocus={state.focus}
            language={lang}
            onClose={handleClose}
            onSendBack={sendBack}
            onOpenVoiceSettings={handleOpenSettings}
            onCallActiveChange={handleCallActiveChange}
          />
        </div>
      </div>

      {isOrb ? (
        <div className="voice-companion__orb-shell">
          {pendingProposal ? (
            <section className="voice-companion__approval-popover" role="dialog" aria-label={t("待确认跨会话动作", "Pending cross-session action")}>
              <header className="voice-companion__approval-header">
                <div className="voice-companion__approval-title">
                  <span className="voice-companion__approval-level" data-level={pendingProposal.level}>{pendingProposal.level}</span>
                  <strong>{actionTitles[pendingProposal.action][lang]}</strong>
                  {proposals.length > 1 ? <span className="voice-companion__approval-count">1/{proposals.length}</span> : null}
                </div>
                <button
                  type="button"
                  className="voice-companion__icon-btn"
                  aria-label={t("展开聊天窗口", "Expand companion")}
                  title={t("展开完整聊天框", "Expand full companion")}
                  onClick={() => handleSetMode("expanded")}
                >
                  <ExpandGlyph />
                </button>
              </header>
              <div className="voice-companion__approval-target">
                <span>{t("目标：", "Target: ")}</span>
                <strong>{pendingProposal.targetDisplayName || pendingProposal.target.id}</strong>
              </div>
              <p className="voice-companion__approval-preview" title={proposalPreview(pendingProposal)}>
                {proposalPreview(pendingProposal)}
              </p>
              {decisionError ? <p className="voice-companion__approval-error" role="alert">{decisionError}</p> : null}
              <footer className="voice-companion__approval-footer">
                <select
                  className="voice-companion__permission-select"
                  data-mode={effectiveApprovalMode}
                  aria-label={t("调整权限模式", "Change permission mode")}
                  value={effectiveApprovalMode}
                  onChange={(event) => setApprovalMode(event.target.value as VoiceActionApprovalMode)}
                >
                  {approvalModes.map((item) => (
                    <option key={item.value} value={item.value}>{item.short[lang]}</option>
                  ))}
                </select>
                <div className="voice-companion__approval-actions">
                  <button
                    type="button"
                    className="voice-companion__btn"
                    disabled={decidingId === pendingProposal.id}
                    onClick={() => void decideProposal(pendingProposal, false)}
                  >
                    {t("拒绝", "Reject")}
                  </button>
                  <button
                    type="button"
                    className="voice-companion__btn voice-companion__btn--primary"
                    disabled={decidingId === pendingProposal.id}
                    onClick={() => void decideProposal(pendingProposal, true)}
                  >
                    {decidingId === pendingProposal.id ? t("执行中…", "Running…") : t("确定执行", "Confirm")}
                  </button>
                </div>
              </footer>
            </section>
          ) : state.callActive ? (
            <div className="voice-companion__pill">
              <span
                className="voice-companion__pill-drag"
                data-dragging={draggingOrb ? "true" : undefined}
                onPointerDown={handleOrbPointerDown}
                onPointerMove={handleOrbPointerMove}
                onPointerUp={finishOrbPointerDrag}
                onPointerCancel={finishOrbPointerDrag}
                onLostPointerCapture={finishOrbPointerDrag}
              >
                <span className="voice-companion__wave" aria-hidden="true"><i /><i /><i /><i /></span>
                <span>{t("语音通话中", "Live voice")}</span>
              </span>
              <button
                type="button"
                className="voice-companion__pill-expand"
                aria-label={t("展开语音聊天", "Expand voice companion")}
                onClick={() => handleSetMode("expanded")}
              >
                {t("展开", "Open")}
              </button>
            </div>
          ) : (
            <div className="voice-companion__orb-frame" title={t("拖动移动位置 · 点击展开 ELO 语音助手", "Drag to move · Click to expand ELO Companion")}>
              <button
                type="button"
                className="voice-companion__orb"
                data-dragging={draggingOrb ? "true" : undefined}
                aria-label={t("展开 ELO 语音助手", "Expand ELO Companion")}
                onPointerDown={handleOrbPointerDown}
                onPointerMove={handleOrbPointerMove}
                onPointerUp={finishOrbPointerDrag}
                onPointerCancel={finishOrbPointerDrag}
                onLostPointerCapture={finishOrbPointerDrag}
                onClick={handleOrbClick}
              >
                <WaveformGlyph />
              </button>
            </div>
          )}
        </div>
      ) : null}
    </div>
  );
}

function WaveformGlyph(): React.JSX.Element {
  return (
    <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" aria-hidden="true">
      <path d="M5 10v4M9 7v10M13 4.5v15M17 7.5v9M20.5 10.5v3" />
    </svg>
  );
}

function PinGlyph(): React.JSX.Element {
  return (
    <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M12 17v5M8 4h8l-1 5 3 3v2H6v-2l3-3-1-5Z" />
    </svg>
  );
}

function OrbGlyph(): React.JSX.Element {
  return (
    <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="12" cy="12" r="7" />
      <circle cx="12" cy="12" r="2.5" fill="currentColor" stroke="none" />
    </svg>
  );
}

function ExpandGlyph(): React.JSX.Element {
  return (
    <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M14 4h6v6M10 20H4v-6M20 4l-7 7M4 20l7-7" />
    </svg>
  );
}

function CloseGlyph(): React.JSX.Element {
  return (
    <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" aria-hidden="true">
      <path d="M6 6l12 12M18 6 6 18" />
    </svg>
  );
}
