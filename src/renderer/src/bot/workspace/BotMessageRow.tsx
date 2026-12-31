import { memo, useEffect, useState } from "react";
import type { Language } from "../../../../shared/contracts";
import { botChannels, type BotMessageRecord, type BotModelSelectionTag } from "../../../../shared/bot-contracts";
import type { ApprovalRecord, ExecutionRecord } from "../../../../shared/execution-contracts";
import { ChatFileOpener } from "../../chat/chat-file-links";
import { activeLanguage } from "../../locale";
import type { BotClient } from "../bot-client";
import { MessageActions, RichText } from "../ExecutionViews";
import { GroupPeerAnswerLine } from "../group/GroupPeerAnswerLine";
import { MessageReplyQuote } from "../group/GroupReplyMark";
import { BotTurnCard } from "../transcript/BotTurnCard";
import { projectBotTurn } from "../transcript/bot-turn-projector";
import {
  NO_APPROVALS,
  NO_EXECUTIONS,
  attachmentLabelEn,
  attachmentLabelZh,
  foldedApproval,
  timeLabel,
  type BotContact,
} from "./workspace-helpers";
import { BotAvatar } from "./workspace-icons";

/** A pasted image in a message, read from Core when shown; a click opens it full size. */
export function MessageImage({ client, id, language, onOpen }: { client: BotClient; id: string; language?: Language; onOpen(src: string): void }): React.JSX.Element {
  const en = activeLanguage(language) === "en";
  const [src, setSrc] = useState<string | null>();
  useEffect(() => {
    let cancelled = false;
    void client.invoke<string | null>(botChannels.image, { id }).then((url) => { if (!cancelled) setSrc(typeof url === "string" ? url : null); }).catch(() => { if (!cancelled) setSrc(null); });
    return () => { cancelled = true; };
  }, [client, id]);
  if (src === null) return <span className="bot-message__image bot-message__image--gone">{en ? "Image is no longer on this Mac" : "图片已不在本机"}</span>;
  return (
    <button type="button" className="bot-message__image" aria-label={en ? "View full image" : "查看大图"} onClick={() => src && onOpen(src)}>
      {src ? <img src={src} alt={en ? "Pasted image" : "贴进来的图片"} /> : null}
    </button>
  );
}

export interface MessageRowActions {
  openFile(execution: ExecutionRecord | undefined, path: string, line?: number): void;
  retryHandoff(conversationId: string): void;
  answerWorkOffer(messageId: string, accept: boolean): void;
  answerWorktreeClaim(conversationId: string, messageId: string, accept: boolean): void;
  adoptConnectorCli(conversationId: string, messageId: string, offerId: string, hostTrusted: boolean): void;
  saveConnectorPat(conversationId: string, messageId: string, offerId: string, hostTrusted: boolean, token: string): void;
  dismissConnectorOffer(conversationId: string, messageId: string, offerId: string): void;
  retryConnectorOffer(conversationId: string, messageId: string, offerId: string): void;
  undoMemory(messageId: string): void;
  confirmPlan(executionId: string): void;
  cancel(executionId: string): void;
  decide(message: BotMessageRecord, approvalId: string, approve: boolean, always?: boolean): void;
  choose(executionId: string, choiceId: string, optionIds: string[]): void;
  /** Starts a reply to this execution's plan or question; `message` is the card it quotes. */
  reply(executionId: string, message?: BotMessageRecord): void;
  /** Group rooms: starts a reply quoting this message. */
  quote(message: BotMessageRecord): void;
  /** Scrolls to a message of the room and flashes it. */
  jump(messageId: string): void;
  confirmDone(message: BotMessageRecord, executionId: string): void;
  answerNative(executionId: string, answers: Record<string, string[]>): void;
  openImage(src: string): void;
}

export interface MessageRowProps {
  message: BotMessageRecord;
  sender?: BotContact;
  fallbackName?: string;
  latest: boolean;
  fresh: boolean;
  execution?: ExecutionRecord;
  approval?: ApprovalRecord;
  busy: boolean;
  client: BotClient;
  actions: MessageRowActions;
  /** A group room: Bots' messages offer 回复. */
  canQuote?: boolean;
  /** The Bots, for a row that names them (a reply's quote, a peer answer). */
  bots?: readonly BotContact[];
  language?: Language;
}

/** Records come back as new objects on every refresh; a row only cares whether they read the same. */
function sameRecord(a: object | undefined, b: object | undefined): boolean {
  return a === b || (a !== undefined && b !== undefined && JSON.stringify(a) === JSON.stringify(b));
}

function sameRow(before: MessageRowProps, after: MessageRowProps): boolean {
  return before.latest === after.latest && before.fresh === after.fresh && before.busy === after.busy
    && before.fallbackName === after.fallbackName && before.client === after.client && before.actions === after.actions
    && before.canQuote === after.canQuote && before.bots === after.bots && before.language === after.language
    && sameRecord(before.message, after.message) && sameRecord(before.sender, after.sender)
    && sameRecord(before.execution, after.execution) && sameRecord(before.approval, after.approval);
}

function formatModelTag(tag: BotModelSelectionTag): string {
  return [tag.provider, tag.model, tag.effort && tag.effort !== "auto" ? tag.effort : undefined].filter(Boolean).join(" · ");
}

type ConnectorOfferMeta = Extract<NonNullable<BotMessageRecord["meta"]>, { kind: "connector_offer" }>;

function ConnectorOfferCard({
  message,
  offer,
  busy,
  en,
  actions,
}: {
  message: BotMessageRecord;
  offer: ConnectorOfferMeta;
  busy: boolean;
  en: boolean;
  actions: MessageRowActions;
}): React.JSX.Element {
  const [hostTrusted, setHostTrusted] = useState(!offer.firstTimeHost);
  const [token, setToken] = useState("");
  const providerLabel = offer.provider === "github" ? "GitHub" : "GitLab";
  const refLabel = `${offer.repositoryPath}${offer.provider === "github" ? "#" : "!"}${offer.number}`;
  const canProceed = !offer.firstTimeHost || hostTrusted;
  return (
    <section
      className={`bot-worktree-claim bot-connector-offer bot-connector-offer--${offer.state}`}
      data-connector-offer-state={offer.state}
      data-message-id={message.id}
      aria-label={en ? `Connect ${providerLabel}` : `接入 ${providerLabel}`}
    >
      <header className="bot-worktree-claim__header">
        <span className="bot-worktree-claim__title">
          {en ? `Connect ${providerLabel} (${offer.hostDisplay})` : `一键接入 ${providerLabel}（${offer.hostDisplay}）`}
        </span>
        {offer.state !== "open" ? (
          <span className="bot-worktree-claim__badge">
            {offer.state === "connected"
              ? (en ? (offer.connectedUsername ? `Connected (${offer.connectedUsername})` : "Connected") : (offer.connectedUsername ? `已接入（${offer.connectedUsername}）` : "已接入"))
              : offer.state === "consumed"
                ? (en ? "Retried" : "已重试")
                : (en ? "Dismissed" : "已忽略")}
          </span>
        ) : null}
      </header>
      <p className="bot-worktree-claim__text">{message.text}</p>
      {offer.lookalikeWarning ? (
        <p className="bot-connector-offer__warn" role="alert">{offer.lookalikeWarning}</p>
      ) : null}
      <dl className="bot-worktree-claim__details">
        <div>
          <dt>{en ? "Instance" : "实例地址"}</dt>
          <dd title={offer.webBaseUrl}><code>{offer.webBaseUrl}</code></dd>
        </div>
        <div>
          <dt>{en ? "Target" : "目标"}</dt>
          <dd title={offer.subjectUrl}><code>{refLabel}</code></dd>
        </div>
        <div>
          <dt>{en ? "Scopes" : "申请权限"}</dt>
          <dd><code>{offer.scopes.join(", ")}</code></dd>
        </div>
      </dl>
      {offer.state === "open" ? (
        <>
          {offer.firstTimeHost ? (
            <label className="bot-connector-offer__trust">
              <input
                type="checkbox"
                checked={hostTrusted}
                onChange={(event) => setHostTrusted(event.target.checked)}
              />
              <span>
                {en
                  ? `I trust this self-hosted host (${offer.webBaseUrl})`
                  : `我确认信任该自托管主机（${offer.webBaseUrl}）`}
              </span>
            </label>
          ) : null}
          {offer.detectedCliAccount ? (
            <div className="bot-message__actions bot-worktree-claim__actions">
              <button
                type="button"
                className="primary"
                disabled={busy || !canProceed}
                onClick={() => actions.adoptConnectorCli(message.conversationId, message.id, offer.offerId, hostTrusted)}
              >
                {en
                  ? `Connect ${offer.detectedCliAccount.user}@${offer.detectedCliAccount.host}`
                  : `一键接入 ${offer.detectedCliAccount.user}@${offer.detectedCliAccount.host}`}
              </button>
            </div>
          ) : null}
          {offer.provider === "gitlab" ? (
            <div className="bot-connector-offer__pat">
              {offer.patDeepLink ? (
                <a href={offer.patDeepLink} target="_blank" rel="noreferrer">
                  {en ? "Open GitLab to create PAT" : "打开 GitLab 创建访问令牌（已预填最小权限）"}
                </a>
              ) : null}
              <div className="bot-connector-offer__pat-row">
                <input
                  type="password"
                  autoComplete="off"
                  value={token}
                  aria-label={en ? "GitLab personal access token" : "GitLab 访问令牌"}
                  placeholder={en ? "Paste GitLab PAT (saved directly to Keychain)" : "粘贴 GitLab PAT（直写系统钥匙串，不经 Agent）"}
                  onChange={(event) => setToken(event.target.value)}
                />
                <button
                  type="button"
                  className="primary"
                  disabled={busy || !canProceed || !token.trim()}
                  onClick={() => {
                    const value = token.trim();
                    if (!value) return;
                    setToken("");
                    actions.saveConnectorPat(message.conversationId, message.id, offer.offerId, hostTrusted, value);
                  }}
                >
                  {en ? "Save & verify" : "保存并验证"}
                </button>
              </div>
            </div>
          ) : null}
          <div className="bot-message__actions bot-worktree-claim__actions">
            <button
              type="button"
              disabled={busy}
              onClick={() => actions.dismissConnectorOffer(message.conversationId, message.id, offer.offerId)}
            >
              {en ? "Dismiss" : "暂不接入"}
            </button>
          </div>
        </>
      ) : offer.state === "connected" ? (
        <div className="bot-message__actions bot-worktree-claim__actions">
          <button
            type="button"
            className="primary"
            disabled={busy}
            onClick={() => actions.retryConnectorOffer(message.conversationId, message.id, offer.offerId)}
          >
            {en ? "Retry original message" : "重试原消息"}
          </button>
        </div>
      ) : null}
    </section>
  );
}

/** What an undo of the notebook did; it leaves alone entries the user changed since. */
function memoryUndoNote(changes: number, kept: number, en: boolean): string {
  if (!kept) return en ? "Undone" : "已撤销";
  if (kept >= changes) return en
    ? (changes > 1 ? "Not undone: you edited these memories afterwards" : "Not undone: you edited this memory afterwards")
    : (changes > 1 ? "没有撤销：这些记忆你之后改过" : "没有撤销：这条记忆你之后改过");
  return en ? `Undone; ${kept} ${kept === 1 ? "entry" : "entries"} you edited afterwards kept` : `已撤销，你之后改过的 ${kept} 条没有动`;
}

export const MessageRow = memo(function MessageRow({ message, sender, fallbackName, latest, fresh, execution, approval, busy, client, actions, canQuote, bots, language }: MessageRowProps): React.JSX.Element {
  const lang = activeLanguage(language);
  const en = lang === "en";
  const attachmentLabel = en ? attachmentLabelEn : attachmentLabelZh;
  if (message.meta?.kind === "peer_answer") {
    return <div data-message-id={message.id}><GroupPeerAnswerLine message={message} bots={bots ?? []} language={lang} onJump={actions.jump} /></div>;
  }
  if (message.meta?.kind === "connector_offer") {
    return <ConnectorOfferCard message={message} offer={message.meta} busy={busy} en={en} actions={actions} />;
  }
  if (message.sender === "system") {
    if (message.meta?.kind === "turn_receipt" && execution) {
      const turn = projectBotTurn({
        execution: execution.state === "running" ? { ...execution, state: "done" } : execution,
        botName: sender?.name ?? fallbackName,
        language: lang,
      });
      const actionCount = turn.completedCount || turn.tools.length;
      const statusText = actionCount > 0
        ? (en
          ? `${message.text} · ${actionCount} ${actionCount === 1 ? "action" : "actions"}${turn.approvalCount ? ` · ${turn.approvalCount} ${turn.approvalCount === 1 ? "approval" : "approvals"}` : ""}`
          : `${message.text} · ${actionCount} 项操作${turn.approvalCount ? ` · ${turn.approvalCount} 次批准` : ""}`)
        : message.text;
      return (
        <div data-message-id={message.id}>
          <BotTurnCard
            turn={{ ...turn, statusText }}
            avatar={<BotAvatar bot={sender} size="small" fallback="bot" />}
            defaultCollapsed
            language={lang}
          />
        </div>
      );
    }
    if (message.meta?.kind === "worktree_claim") {
      const claim = message.meta;
      return (
        <section
          className={`bot-worktree-claim bot-worktree-claim--${claim.state}`}
          data-worktree-claim-state={claim.state}
          data-message-id={message.id}
          aria-label={en ? "Confirm worktree ownership" : "确认认领工作区"}
        >
          <header className="bot-worktree-claim__header">
            <span className="bot-worktree-claim__title">
              {en ? "Confirm worktree ownership" : "确认认领此对话的工作区"}
            </span>
            {claim.state !== "open" ? (
              <span className="bot-worktree-claim__badge">
                {claim.state === "claimed"
                  ? (en ? "Claimed" : "已认领")
                  : (en ? "Dismissed" : "已忽略")}
              </span>
            ) : null}
          </header>
          <p className="bot-worktree-claim__text">{message.text}</p>
          <dl className="bot-worktree-claim__details">
            <div>
              <dt>{en ? "Directory" : "目录"}</dt>
              <dd title={claim.path}><code>{claim.path}</code></dd>
            </div>
            <div>
              <dt>{en ? "Current branch" : "当前分支"}</dt>
              <dd><code>{claim.branch}</code></dd>
            </div>
            <div>
              <dt>{en ? "Original branch" : "原分支"}</dt>
              <dd><code>{claim.expectedBranch}</code></dd>
            </div>
          </dl>
          {claim.state === "open" ? (
            <div className="bot-message__actions bot-worktree-claim__actions">
              <button
                type="button"
                className="primary"
                disabled={busy}
                onClick={() => actions.answerWorktreeClaim(message.conversationId, message.id, true)}
              >
                {en ? "Claim worktree" : "认领此工作区"}
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={() => actions.answerWorktreeClaim(message.conversationId, message.id, false)}
              >
                {en ? "Dismiss" : "暂不认领"}
              </button>
            </div>
          ) : null}
        </section>
      );
    }
    const handoff = message.meta?.kind === "handoff" ? message.meta.state : undefined;
    const held = message.meta?.kind === "handoff" && message.meta.held && latest;
    const memory = message.meta?.kind === "memory" ? message.meta : undefined;
    return (
      <div className={`bot-system-message${handoff ? ` bot-system-message--handoff bot-system-message--handoff-${handoff}` : ""}${memory?.undone ? " bot-system-message--undone" : ""}`} data-handoff-state={handoff} data-message-id={message.id}>
        {message.text}
        {held ? <button type="button" className="bot-system-message__action" onClick={() => actions.retryHandoff(message.conversationId)}>{en ? "Continue delegating" : "继续派活"}</button> : null}
        {memory ? (memory.undone
          ? <span className="bot-system-message__note">{memoryUndoNote(memory.changes.length, memory.kept ?? 0, en)}</span>
          : <button type="button" className="bot-system-message__action" onClick={() => actions.undoMemory(message.id)}>{en ? "Undo" : "撤销"}</button>) : null}
      </div>
    );
  }
  const modelSwitch = message.modelSwitch;
  const approvalClosed = message.meta?.kind === "approval" && (Boolean(message.meta.decision) || !approval || Boolean(approval.decision));
  const article = (
    // A Bot's reply reads like a document, without a bubble; a folded approval keeps its chip.
    <article className={`bot-message bot-message--${message.sender}${message.sender === "bot" && !approvalClosed ? " bot-message--doc" : ""}${fresh ? " bot-message--fresh" : ""}`} data-message-id={message.id}>
      {message.sender === "bot" ? <BotAvatar bot={sender} size="small" fallback="bot" /> : null}
      <div>
        {message.sender === "bot" ? (
          <small className="bot-message__sender">
            {sender?.name ?? fallbackName}
            {canQuote ? <button type="button" className="bot-message__quote-action" aria-label={en ? `Reply to ${sender?.name ?? "this message"}` : `回复 ${sender?.name ?? "这条消息"}`} title={en ? "Reply to this message" : "回复这条"} onClick={() => actions.quote(message)}>{en ? "Reply" : "回复"}</button> : null}
          </small>
        ) : null}
        {message.replyTo ? <MessageReplyQuote replyTo={message.replyTo} bots={bots ?? []} language={lang} onJump={actions.jump} /> : null}
        {approvalClosed
          ? <div className="bot-message__bubble bot-message__bubble--folded" title={message.text}>{foldedApproval(message.text, en)}</div>
          // What the user typed shows as typed; only the Bots' replies are Markdown.
          : <div className="bot-message__bubble">{message.sender === "me" ? message.text : (
              <ChatFileOpener.Provider value={(path, line) => actions.openFile(execution, path, line)}>
                <RichText text={message.text} />
              </ChatFileOpener.Provider>
            )}</div>}
        {message.meta?.kind === "attachments" ? (
          <>
            {message.meta.items.some((item) => item.kind === "image") ? (
              <div className="bot-message__images">
                {message.meta.items.filter((item) => item.kind === "image").map((item) => <MessageImage key={item.id} client={client} id={item.id} language={lang} onOpen={actions.openImage} />)}
              </div>
            ) : null}
            {message.meta.items.some((item) => item.kind !== "image") ? (
              <div className="bot-message__attachments">
                {message.meta.items.filter((item) => item.kind !== "image").map((item) => <span key={`${item.kind}/${item.id}`}>{attachmentLabel[item.kind]} · {item.label}</span>)}
              </div>
            ) : null}
          </>
        ) : null}
        {message.meta?.kind === "work_offer" ? (
          message.meta.state === "open" ? (
            <div className="bot-message__actions">
              <button type="button" className="primary" onClick={() => actions.answerWorkOffer(message.id, true)}>{en ? "Start" : "开始"}</button>
              <button type="button" onClick={() => actions.answerWorkOffer(message.id, false)}>{en ? "Skip" : "不用"}</button>
            </div>
          ) : <small className="bot-message__offer-state">{message.meta.state === "started" ? (en ? "Started" : "已开始") : (en ? "Not started" : "没有开始")}</small>
        ) : null}
        <MessageActions
          message={message}
          latest={latest}
          executions={execution ? [execution] : NO_EXECUTIONS}
          approvals={approval ? [approval] : NO_APPROVALS}
          busy={busy}
          language={lang}
          onConfirmPlan={actions.confirmPlan}
          onCancel={actions.cancel}
          onDecide={(approvalId, approve, always) => actions.decide(message, approvalId, approve, always)}
          onChoose={actions.choose}
          onReply={(executionId) => actions.reply(executionId, message)}
          onConfirmDone={(executionId) => actions.confirmDone(message, executionId)}
          onAnswerNative={actions.answerNative}
        />
        <time>{timeLabel(message.createdAt, lang)}</time>
      </div>
    </article>
  );
  if (!modelSwitch) return article;
  const fromLabel = formatModelTag(modelSwitch.from);
  const toLabel = formatModelTag(modelSwitch.to);
  return (
    <>
      <div
        className="bot-model-switch-divider"
        role="separator"
        aria-label={en ? `Switched to ${toLabel}` : `切换至 ${toLabel}`}
        title={en ? `${fromLabel} -> ${toLabel}` : `${fromLabel} → ${toLabel}`}
      >
        <span>{en ? `Switched to ${toLabel}` : `切换至 ${toLabel}`}</span>
      </div>
      {article}
    </>
  );
}, sameRow);
