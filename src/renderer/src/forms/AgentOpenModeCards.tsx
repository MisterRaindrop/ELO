// 智能体打开方式 (How agents open): Orca-style visual radio cards choosing whether new Agent
// sessions open in the rich Chat UI or in the Terminal CLI by default.
import type { Language } from "../../../shared/contracts";
import { setGlobalChatSurface, useChatSettings } from "../chat/chat-settings";
import { ChevronIcon } from "../shell/icons";
import { showToast } from "../Toasts";

export interface AgentOpenModeCardsProps {
  language: Language;
  onFocusList?(): void;
}

const copy = {
  "zh-CN": {
    title: "智能体打开方式",
    subtitle: "新建智能体时的默认打开方式，不影响已打开的会话。",
    chatTitle: "聊天",
    chatDesc: "富文本消息、可视化内容和图片。",
    terminalTitle: "终端",
    terminalDesc: "每个智能体自己的 CLI。",
    nowChat: "新建智能体将默认以聊天打开",
    nowTerminal: "新建智能体将默认以终端打开",
    choosePerAgent: "按智能体选择",
  },
  en: {
    title: "How agents open",
    subtitle: "Default way new agents open; already-open sessions stay as they are.",
    chatTitle: "Chat",
    chatDesc: "Rich text messages, visual content and images.",
    terminalTitle: "Terminal",
    terminalDesc: "Each agent's own CLI.",
    nowChat: "New agents now open as chats",
    nowTerminal: "New agents now open in the terminal",
    choosePerAgent: "Choose per agent",
  },
} as const;

function ChatMiniPreview(): React.JSX.Element {
  return (
    <div className="agent-open-mode__preview agent-open-mode__preview--chat" aria-hidden="true">
      <div className="agent-open-mode__preview-tabs">
        <span className="agent-open-mode__preview-tab agent-open-mode__preview-tab--active">Claude</span>
        <span className="agent-open-mode__preview-tab">Codex</span>
        <span className="agent-open-mode__preview-dots">
          <i />
          <i />
        </span>
      </div>
      <div className="agent-open-mode__preview-body">
        <div className="agent-open-mode__chat-user">
          <span>Refactor auth middleware</span>
        </div>
        <div className="agent-open-mode__chat-tool">
          <i />
          <span>Read src/auth/session.ts</span>
        </div>
        <div className="agent-open-mode__chat-diagram">
          <span className="agent-open-mode__diagram-node">Req</span>
          <span className="agent-open-mode__diagram-arrow">→</span>
          <span className="agent-open-mode__diagram-node agent-open-mode__diagram-node--accent">Verify</span>
          <span className="agent-open-mode__diagram-arrow">→</span>
          <span className="agent-open-mode__diagram-node">Next</span>
        </div>
        <div className="agent-open-mode__chat-lines">
          <span style={{ width: "86%" }} />
          <span style={{ width: "62%" }} />
        </div>
      </div>
      <div className="agent-open-mode__chat-composer">
        <span>Ask follow-up…</span>
        <i />
      </div>
    </div>
  );
}

function TerminalMiniPreview(): React.JSX.Element {
  return (
    <div className="agent-open-mode__preview agent-open-mode__preview--terminal" aria-hidden="true">
      <div className="agent-open-mode__preview-tabs">
        <span className="agent-open-mode__preview-tab agent-open-mode__preview-tab--active">zsh · claude</span>
        <span className="agent-open-mode__preview-tab">zsh</span>
        <span className="agent-open-mode__preview-dots">
          <i />
          <i />
        </span>
      </div>
      <div className="agent-open-mode__preview-body agent-open-mode__terminal-body">
        <div className="agent-open-mode__term-line">
          <span className="agent-open-mode__term-prompt">$</span>
          <span>claude --model sonnet</span>
        </div>
        <div className="agent-open-mode__term-line agent-open-mode__term-line--accent">
          <span>╭─ Claude Code</span>
        </div>
        <div className="agent-open-mode__term-line agent-open-mode__term-line--muted">
          <span>│ Read(src/auth/session.ts)</span>
        </div>
        <div className="agent-open-mode__term-line agent-open-mode__term-line--muted">
          <span>│ ✓ 3 files updated</span>
        </div>
        <div className="agent-open-mode__term-line">
          <span className="agent-open-mode__term-prompt">&gt;</span>
          <span className="agent-open-mode__term-cursor" />
        </div>
      </div>
    </div>
  );
}

export function AgentOpenModeCards({ language, onFocusList }: AgentOpenModeCardsProps): React.JSX.Element {
  const t = copy[language];
  const settings = useChatSettings();
  const mode: "chat" | "terminal" = settings.enabled ? "chat" : "terminal";

  const selectGlobal = (surface: "chat" | "cli"): void => {
    setGlobalChatSurface(surface);
    showToast(surface === "chat" ? t.nowChat : t.nowTerminal);
  };

  return (
    <section className="agent-open-mode" aria-label={t.title}>
      <div className="agent-launch-settings__section-head">
        <div>
          <h3 className="agent-launch-settings__section-title">{t.title}</h3>
          <p className="settings-hint">{t.subtitle}</p>
        </div>
      </div>

      <div className="settings-box agent-open-mode__card">
        <div className="agent-open-mode__grid" role="radiogroup" aria-label={t.title}>
          <button
            type="button"
            role="radio"
            aria-checked={mode === "chat"}
            className={`agent-open-mode__option${mode === "chat" ? " active" : ""}`}
            onClick={() => selectGlobal("chat")}
          >
            <ChatMiniPreview />
            <div className="agent-open-mode__meta">
              <i className="agent-open-mode__radio" aria-hidden="true" />
              <span>
                <strong>{t.chatTitle}</strong>
                <small>{t.chatDesc}</small>
              </span>
            </div>
          </button>

          <button
            type="button"
            role="radio"
            aria-checked={mode === "terminal"}
            className={`agent-open-mode__option${mode === "terminal" ? " active" : ""}`}
            onClick={() => selectGlobal("cli")}
          >
            <TerminalMiniPreview />
            <div className="agent-open-mode__meta">
              <i className="agent-open-mode__radio" aria-hidden="true" />
              <span>
                <strong>{t.terminalTitle}</strong>
                <small>{t.terminalDesc}</small>
              </span>
            </div>
          </button>
        </div>

        {onFocusList ? (
          <div className="agent-open-mode__footer">
            <button type="button" className="agent-open-mode__choose" onClick={onFocusList}>
              <span>{t.choosePerAgent}</span>
              <ChevronIcon size={13} />
            </button>
          </div>
        ) : null}
      </div>
    </section>
  );
}
