// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
//
// An item's links as chips under its title (Orca's BotItemLinkChips): a pull request with its live
// state read through the host's gh (open, draft, merged or closed; checks; review), a merge request
// with its live state read through the GitLab host's saved token, a board task, an Agent execution
// with its state, a URL or a file.
import type { BotItemLinkView } from "../../../../shared/bot-items";
import { ipcChannels, type Language } from "../../../../shared/contracts";
import { copyFor } from "./item-copy";
import { useLivePullRequest, type ItemsClient } from "./use-bot-items";

/** Opens a link in the system browser, as the terminal opens its links. */
export function openExternal(client: ItemsClient, url: string): void {
  void client.invoke(ipcChannels.externalOpen, { url }).catch(() => undefined);
}

function PullRequestChip({ client, link, language }: { client: ItemsClient; link: Extract<BotItemLinkView, { kind: "pr" | "mr" }>; language?: Language }): React.JSX.Element {
  const t = copyFor(language);
  const live = useLivePullRequest(client, link.url);
  const pr = live?.ok ? live.pr : undefined;
  const state = pr?.state;
  const facts = pr ? [t.prState[pr.state], t.prChecks[pr.checks], pr.review ? t.prReview[pr.review] : null].filter(Boolean).join(" · ") : live ? t.prUnread : t.prReading;
  const title = [pr?.title || link.ref, facts, live && !live.ok ? live.message : null].filter(Boolean).join("\n");
  return (
    <button type="button" className={`bot-item-chip bot-item-chip--${link.kind}${state ? ` bot-item-chip--${state}` : ""}${pr ? ` bot-item-chip--checks-${pr.checks}` : ""}`} title={title} aria-label={`${link.ref} · ${facts}`} onClick={() => openExternal(client, link.url)}>
      <span className="bot-item-chip__glyph" aria-hidden="true">⑂</span>
      <span className="bot-item-chip__label">{link.ref}</span>
      {pr ? <span className="bot-item-chip__state">{t.prState[pr.state]}</span> : null}
      {pr && pr.checks !== "none" ? <span className={`bot-item-chip__checks bot-item-chip__checks--${pr.checks}`} role="img" aria-label={t.prChecks[pr.checks]} /> : null}
    </button>
  );
}

export interface BotItemLinkChipsProps {
  client: ItemsClient;
  links: readonly BotItemLinkView[];
  language?: Language;
  onOpenTask?(taskId: string): void;
  onOpenExecution?(executionId: string): void;
  /** File chips prefer opening the file; Diff is the fallback when only that action is available. */
  onOpenFile?(filePath: string): void;
  onOpenDiff?(filePath: string): void;
}

export function BotItemLinkChips({ client, links, language, onOpenTask, onOpenExecution, onOpenFile, onOpenDiff }: BotItemLinkChipsProps): React.JSX.Element | null {
  const t = copyFor(language);
  if (links.length === 0) return null;
  return (
    <div className="bot-item-chips" aria-label={t.links}>
      {links.map((link) => {
        switch (link.kind) {
          case "pr": return <PullRequestChip key={`pr:${link.ref}`} client={client} link={link} language={language} />;
          case "mr": return <PullRequestChip key={`mr:${link.ref}`} client={client} link={link} language={language} />;
          case "url": return (
            <button key={`url:${link.ref}`} type="button" className="bot-item-chip" title={link.ref} onClick={() => openExternal(client, link.ref)}>
              <span className="bot-item-chip__glyph" aria-hidden="true">↗</span><span className="bot-item-chip__label">{link.ref.replace(/^https?:\/\//u, "")}</span>
            </button>
          );
          case "file": {
            const open = onOpenFile ?? onOpenDiff;
            const Chip = open ? "button" : "span";
            const action = onOpenFile ? (language === "en" ? "Open file" : "打开文件") : (language === "en" ? "View Diff" : "查看 Diff");
            return (
              <Chip key={`file:${link.ref}`} className="bot-item-chip" title={link.ref}
                {...(open ? { type: "button" as const, "aria-label": `${action} ${link.ref}`, onClick: () => open(link.ref) } : {})}>
                <span className="bot-item-chip__glyph" aria-hidden="true">▤</span><span className="bot-item-chip__label">{link.ref.split("/").at(-1) || link.ref}</span>
              </Chip>
            );
          }
          case "task": return (
            <button key={`task:${link.ref}`} type="button" className={`bot-item-chip bot-item-chip--task${link.completed ? " is-done" : ""}`} title={`${t.task}：${link.title ?? link.ref}`} disabled={!onOpenTask} onClick={() => onOpenTask?.(link.ref)}>
              <span className="bot-item-chip__glyph" aria-hidden="true">☐</span><span className="bot-item-chip__label">{link.title ?? link.ref}</span>
              {link.completed ? <span className="bot-item-chip__state">{t.taskDone}</span> : null}
            </button>
          );
          case "execution": {
            const Chip = onOpenExecution ? "button" : "span";
            return (
              <Chip key={`execution:${link.ref}`} className={`bot-item-chip bot-item-chip--worker bot-item-chip--worker-${link.state}`} title={`${t.execution}：${link.title ?? link.ref}`}
                {...(onOpenExecution ? { type: "button" as const, "aria-label": `${language === "en" ? "Open execution" : "打开执行记录"} ${link.title ?? link.ref}`, onClick: () => onOpenExecution(link.ref) } : {})}>
                <span className="bot-item-chip__glyph" aria-hidden="true">▸</span><span className="bot-item-chip__label">{link.title ?? link.ref}</span>
                <span className="bot-item-chip__state">{t.worker[link.state]}</span>
              </Chip>
            );
          }
        }
      })}
    </div>
  );
}
