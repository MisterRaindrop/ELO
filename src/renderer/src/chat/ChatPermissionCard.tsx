import { useState } from "react";
import type { ChatDecision, ChatPermissionInteraction } from "../../../shared/chat-interaction";
import { isImeComposing } from "../feel/feel-primitives";
import { ChevronIcon, FolderIcon, WarnIcon } from "../shell/icons";
import { risky } from "./chat-state-view";
import { ChatDiffView } from "./ChatDiffView";
import type { InteractionCardProps } from "./ChatInteractionDock";
import { Glyph } from "./ChatQuestionWizard";

const approves = (decision: ChatDecision) => decision.effect === "allow" || decision.effect === "continue";

/** Agents repeat the command, directory and reason in the detail. Drops the paragraphs already on the card. */
function unshown(detail: string | undefined, shown: ReadonlyArray<string | undefined>): string {
  let rest = `\n\n${detail ?? ""}\n\n`;
  for (const text of shown) if (text) rest = rest.replaceAll(`\n\n${text}\n\n`, "\n\n");
  return rest.trim();
}

/** The folder steps back so that the file name is what the eye lands on. */
function FilePath({ path }: { path: string }): React.JSX.Element {
  const name = path.split(/[\\/]/).pop() || path;
  return (
    <span>
      <small>{path.slice(0, path.length - name.length)}</small>
      {name}
    </span>
  );
}

export function ChatPermissionCard({
  interaction,
  head,
  zh,
  busy,
  error,
  submit,
}: InteractionCardProps<ChatPermissionInteraction>): React.JSX.Element {
  const [feedback, setFeedback] = useState("");
  const [pendingId, setPendingId] = useState<string | null>(null);
  const activePendingId = busy ? pendingId : null;
  const { command, diffs, decisions, permissionsSummary, mcpServer, mcpTool, detail, title } = interaction;
  const scope = zh
    ? { once: "仅此次", session: "本次会话", persistent: "持久规则" }
    : { once: "Once", session: "This session", persistent: "Persistent rule" };
  const labelAlreadyShowsScope = (label: string, s: NonNullable<ChatDecision["scope"]>): boolean => {
    const lower = label.toLowerCase();
    if (s === "once") return /一次|仅此|\bonce\b/u.test(lower);
    if (s === "session") return /会话|\bsession\b/u.test(lower);
    return /始终|永久|持久|\balways\b|\bpersist/u.test(lower);
  };
  const truncated = zh
    ? "内容已截断，请核对完整请求后再审批。"
    : "Content truncated. Check the full request before approving.";
  const placeholder = zh ? "拒绝或修改说明" : "Reason for rejection or changes";
  const group = (name: string) =>
    (zh && ({ read: "读取", write: "写入", network: "网络", url: "网址" } as Record<string, string>)[name]) || name;
  const facts = [
    ...(mcpServer || mcpTool ? [{ name: "MCP", values: [[mcpServer, mcpTool].filter(Boolean).join(" / ")] }] : []),
    ...(permissionsSummary ?? []).map(({ scope: name, entries }) => ({ name: group(name), values: entries })),
  ];
  const paths = (diffs ?? []).flatMap((diff) => (diff.newPath ? [diff.path, diff.newPath] : [diff.path]));
  const cwdLines = command?.cwd
    ? [`目录：${command.cwd}`, `目录: ${command.cwd}`, `Directory: ${command.cwd}`, `Directory:${command.cwd}`]
    : [];
  const more = unshown(detail, [
    title,
    command?.display,
    command?.reason,
    ...cwdLines,
    ...(command?.extraPermissions ?? []),
    paths.join("\n"),
    ...paths,
  ]);

  // A10: Suppress any "Always allow" / persistent approval option when the command matches destructive patterns.
  const riskyTarget =
    [command?.display, mcpTool].filter(Boolean).join(" ") || [detail, title].filter(Boolean).join("\n");
  const isRiskyCommand = risky(riskyTarget);
  const isAlwaysAllowDecision = (d: ChatDecision): boolean =>
    approves(d) && (d.scope === "persistent" || /始终允许|永久允许|always\s*allow/iu.test(d.label));
  const visibleDecisions = isRiskyCommand ? decisions.filter((d) => !isAlwaysAllowDecision(d)) : decisions;

  // One button leads, at the far end: the Agent's own default, else the narrowest approval.
  const hasDefault = visibleDecisions.some((d) => d.defaultFocus);
  const lead =
    visibleDecisions.find((d) => d.defaultFocus) ??
    visibleDecisions.find((d) => approves(d) && d.scope === "once") ??
    visibleDecisions.find((d) => approves(d) && d.scope !== "persistent");
  const rank = (d: ChatDecision) =>
    d === lead
      ? 5
      : d.effect === "cancel"
        ? 0
        : !approves(d)
          ? 1
          : d.scope === "persistent"
            ? 2
            : d.scope === "session"
              ? 3
              : 4;
  const ordered = [...visibleDecisions].sort((a, b) => rank(a) - rank(b));

  function decide(decision: ChatDecision) {
    const comment = decision.comment === "none" || !feedback.trim() ? undefined : feedback;
    setPendingId(decision.id);
    submit([decision.id], comment, { kind: "permission", decisionId: decision.id, comment });
  }

  return (
    <div className="ci-card">
      {head(<strong>{title}</strong>)}
      <div className="ci-body">
        {command && (
          <div className="ci-console">
            <pre className="ci-command" dir="ltr">
              {command.display}
            </pre>
            {command.cwd && (
              <div className="ci-cwd">
                <FolderIcon size={14} />
                <small>{zh ? "工作目录" : "Working directory"}</small>
                <code>{command.cwd}</code>
              </div>
            )}
          </div>
        )}
        {command?.reason && <p className="ci-detail">{command.reason}</p>}
        {(command?.networkHost || !!command?.extraPermissions?.length) && (
          <div className="ci-chips">
            {command.networkHost && (
              <span className="ci-warning">
                <Glyph name="globe" size={14} />
                {zh ? "网络" : "Network"} · {command.networkHost}
              </span>
            )}
            {command.extraPermissions?.map((value) => (
              <span className="ci-warning" key={value}>
                <Glyph name="shield" size={14} />
                {zh ? "额外权限" : "Extra permission"} · {value}
              </span>
            ))}
          </div>
        )}
        {facts.length > 0 && (
          <dl className="ci-facts">
            {facts.map(({ name, values }) => (
              <div key={name}>
                <dt>{name}</dt>
                {values.map((value) => (
                  <dd key={value}>
                    <code>{value}</code>
                  </dd>
                ))}
              </div>
            ))}
          </dl>
        )}
        {more &&
          (command || diffs?.length ? <p className="ci-detail">{more}</p> : <pre className="ci-console">{more}</pre>)}
        {diffs?.map((diff, index) => (
          <details className="ci-fold" key={`${index} ${diff.path}`} open={index === 0}>
            <summary>
              <ChevronIcon size={14} />
              <FilePath path={diff.path} />
              {diff.newPath && (
                <>
                  →<FilePath path={diff.newPath} />
                </>
              )}
            </summary>
            <ChatDiffView diff={{ ...diff, patch: diff.unifiedDiff }} />
            {!diff.unifiedDiff && diff.oldText === undefined && diff.newText === undefined && (
              <p className="ci-detail">{zh ? "未提供差异内容" : "No diff provided"}</p>
            )}
            {diff.truncated && (
              <div className="ci-caution">
                <WarnIcon size={16} />
                {truncated}
              </div>
            )}
          </details>
        ))}
      </div>
      {interaction.truncated && (
        <div className="ci-caution" role="alert">
          <WarnIcon size={16} />
          {truncated}
        </div>
      )}
      {error && (
        <div className="ci-alert" role="alert">
          <WarnIcon size={16} />
          {error}
        </div>
      )}
      <div className="ci-foot">
        {visibleDecisions.some((d) => d.comment !== "none") && (
          <textarea
            className="ci-note"
            rows={1}
            aria-label={placeholder}
            placeholder={placeholder}
            disabled={busy}
            value={feedback}
            onChange={(e) => setFeedback(e.target.value)}
          />
        )}
        <div className="ci-actions">
          {ordered.map((d) => {
            const guard =
              approves(d) &&
              (hasDefault || d.requiresConfirmation || !interaction.allowApproveShortcut || d.scope === "persistent");
            const scoped =
              d.scope && !(d.scope === "once" && !approves(d)) && !labelAlreadyShowsScope(d.label, d.scope);
            const isPending = activePendingId === d.id;
            const isDimmed = Boolean(activePendingId && !isPending);
            return (
              <button
                type="button"
                key={d.id}
                title={d.description}
                data-default-focus={d.defaultFocus || undefined}
                data-noted={(d.comment !== "none" && !!feedback.trim()) || undefined}
                data-pending={isPending || undefined}
                data-dimmed={isDimmed || undefined}
                aria-busy={isPending || undefined}
                className={d === lead && !hasDefault ? "ci-primary" : undefined}
                style={isPending ? { opacity: 1 } : isDimmed ? { opacity: 0.35 } : undefined}
                disabled={busy || (d.comment === "required" && !feedback.trim())}
                onKeyDown={(event) => {
                  if (event.key === "Enter" && (guard || isImeComposing(event) || event.repeat)) event.preventDefault();
                }}
                onClick={() => decide(d)}
              >
                {isPending && (
                  <svg
                    className="ci-pending-spinner"
                    aria-hidden="true"
                    width="12"
                    height="12"
                    viewBox="0 0 16 16"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                    strokeLinecap="round"
                  >
                    <circle cx="8" cy="8" r="5.5" opacity="0.28" />
                    <path d="M13.5 8a5.5 5.5 0 0 0-5.5-5.5" />
                  </svg>
                )}
                {d.label}
                {scoped && (
                  <>
                    {" "}
                    <small>{scope[d.scope!]}</small>
                  </>
                )}
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );
}
