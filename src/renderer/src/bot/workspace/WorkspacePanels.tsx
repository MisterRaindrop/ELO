import { useEffect, useMemo, useRef, useState } from "react";
import type { Language } from "../../../../shared/contracts";
import type { BotConversationRecord, ConversationWorkspace } from "../../../../shared/bot-contracts";
import { coreHostId, executionChannels, type ExecutionRecord } from "../../../../shared/execution-contracts";
import {
  BOT_ITEM_DEFAULT_STALE_DAYS,
  BOT_ITEM_GROUP_IDS,
  botItemChannels,
  filterBotItems,
  groupBotItems,
  type BotItem,
  type BotItemFilter,
  type BotItemShowRead,
} from "../../../../shared/bot-items";
import { activeLanguage } from "../../locale";
import { executionLocation } from "../ExecutionViews";
import { BoardCompletionPrompt } from "../items/BoardCompletionPrompt";
import { BotItemsList } from "../items/BotItemsList";
import type { BotItemsPanelProps } from "../items/BotItemsPanel";
import { BotItemView } from "../items/BotItemView";
import { copyFor } from "../items/item-copy";
import { useBotItemsList, useNow } from "../items/use-bot-items";
import { useBotItemActions } from "../items/use-item-actions";
import { shortPath } from "./workspace-helpers";
import {
  BranchIcon,
  CheckIcon,
  FolderIcon,
  PlusIcon,
  RevealIcon,
  ServerIcon,
  SparkFolderIcon,
} from "./workspace-icons";

export interface WorkspacePickerProps {
  conversation: BotConversationRecord;
  recent: ReadonlyArray<{ hostId: string; path: string }>;
  hosts: ReadonlyArray<{ id: string; name: string }>;
  language?: Language;
  onSelect(workspace: ConversationWorkspace | null): void;
  onToggleIsolate(isolate: boolean): void;
  onPickFolder(): void;
  onReveal(): void;
}

/**
 * Where the chat's Agents work, picked like a project in the Codex or Claude desktop apps: the
 * current one checked, recent projects in one click, a folder, or a path on a remote host.
 */
export function WorkspacePicker({
  conversation,
  recent,
  hosts,
  language,
  onSelect,
  onToggleIsolate,
  onPickFolder,
  onReveal,
}: WorkspacePickerProps): React.JSX.Element {
  const en = activeLanguage(language) === "en";
  const current = conversation.workspace;
  const [remote, setRemote] = useState<{ hostId: string; path: string }>();
  const hostName = (hostId: string): string | undefined => hostId === coreHostId ? undefined : hosts.find((host) => host.id === hostId)?.name ?? hostId;
  const isCurrent = (hostId: string, path: string): boolean => current?.kind === "project" && current.hostId === hostId && current.path === path;
  const projects = [
    ...(current?.kind === "project" && current.path ? [{ hostId: current.hostId, path: current.path }] : []),
    ...recent.filter((entry) => !isCurrent(entry.hostId, entry.path)),
  ].slice(0, 6);
  const local = (current?.hostId ?? coreHostId) === coreHostId;
  return (
    <div className="bot-popover bot-composer__menu bot-workspace-picker" role="menu" aria-label={en ? "Workspace" : "工作区"}>
      <div className="bot-workspace-picker__title">{en ? "Workspace" : "工作区"}<small>{en ? "Where the Bot starts Agents when no session is linked" : "没有关联会话时，Bot 在这里启动 Agent 干活"}</small></div>
      <button type="button" role="menuitemradio" aria-checked={!current || current.kind === "temp"} title={current?.kind === "temp" ? current.path : undefined}
        onClick={() => onSelect(null)}>
        <span aria-hidden="true"><SparkFolderIcon /></span>
        <span><strong>{en ? "Temporary workspace" : "临时工作区"}</strong><small>{current?.kind === "temp" && current.path ? shortPath(current.path) : (en ? "Created automatically in Home/ELO/Workspaces" : "在“个人文件夹/ELO/工作区”里自动创建")}</small></span>
        {!current || current.kind === "temp" ? <span className="bot-menu-check" aria-hidden="true"><CheckIcon /></span> : <span />}
      </button>
      {projects.length ? <div className="bot-workspace-picker__section">{en ? "Projects" : "项目"}</div> : null}
      {projects.map((entry) => (
        <button type="button" role="menuitemradio" key={`${entry.hostId}/${entry.path}`} aria-checked={isCurrent(entry.hostId, entry.path)} title={entry.path}
          onClick={() => onSelect({ kind: "project", hostId: entry.hostId, path: entry.path })}>
          <span aria-hidden="true">{entry.hostId === coreHostId ? <FolderIcon /> : <ServerIcon />}</span>
          <span><strong>{entry.path.split("/").filter(Boolean).at(-1) ?? entry.path}</strong><small>{hostName(entry.hostId) ? `${hostName(entry.hostId)} · ` : ""}{shortPath(entry.path)}</small></span>
          {isCurrent(entry.hostId, entry.path) ? <span className="bot-menu-check" aria-hidden="true"><CheckIcon /></span> : <span />}
        </button>
      ))}
      <div className="bot-menu-separator" role="separator" />
      <button type="button" role="menuitem" onClick={onPickFolder}>
        <span aria-hidden="true"><PlusIcon /></span><span><strong>{en ? "Choose folder…" : "选择文件夹…"}</strong></span><span />
      </button>
      {hosts.length ? (
        <button type="button" role="menuitem" aria-expanded={Boolean(remote)} onClick={() => setRemote((value) => value ? undefined : { hostId: hosts[0].id, path: "" })}>
          <span aria-hidden="true"><ServerIcon /></span><span><strong>{en ? "Project on remote host…" : "远程主机上的项目…"}</strong></span><span />
        </button>
      ) : null}
      {remote ? (
        <form className="bot-workspace-picker__remote" onSubmit={(event) => {
          event.preventDefault();
          if (remote.path.trim().startsWith("/")) onSelect({ kind: "project", hostId: remote.hostId, path: remote.path.trim() });
        }}>
          <select aria-label={en ? "Remote host" : "远程主机"} value={remote.hostId} onChange={(event) => setRemote({ ...remote, hostId: event.target.value })}>
            {hosts.map((host) => <option key={host.id} value={host.id}>{host.name}</option>)}
          </select>
          <input autoFocus type="text" aria-label={en ? "Remote project path" : "远程项目路径"} placeholder="/home/me/repo" value={remote.path} onChange={(event) => setRemote({ ...remote, path: event.target.value })} />
          <button type="submit" className="primary" disabled={!remote.path.trim().startsWith("/")}>{en ? "Use" : "使用"}</button>
        </form>
      ) : null}
      {local ? (
        <button type="button" role="menuitem" onClick={onReveal}>
          <span aria-hidden="true"><RevealIcon /></span><span><strong>{en ? "Open in Finder" : "在 Finder 中打开"}</strong></span><span />
        </button>
      ) : null}
      {current?.kind === "project" && current.hostId === coreHostId ? (
        <>
          <div className="bot-menu-separator" role="separator" />
          <button type="button" role="menuitemcheckbox" aria-checked={current.isolate !== false} onClick={() => onToggleIsolate(current.isolate === false)}>
            <span aria-hidden="true"><BranchIcon /></span>
            <span><strong>{en ? "Isolated worktree" : "独立 worktree"}</strong><small>{current.worktree ? (en ? `Changes on branch ${current.worktree.branch}` : `改动在分支 ${current.worktree.branch}`) : (en ? "Writes without touching the original folder" : "写入时不动原目录")}</small></span>
            <span className={`bot-switch${current.isolate !== false ? " bot-switch--on" : ""}`} aria-hidden="true" />
          </button>
        </>
      ) : null}
    </div>
  );
}

export interface WorkspaceItemsPanelProps extends BotItemsPanelProps {
  conversations: readonly BotConversationRecord[];
  executions: readonly ExecutionRecord[];
  onOpenExecution?(id: string): void;
  onOpenDiff?(target: { cwd?: string; filePath?: string; hostId?: string; branch?: string }): void;
  onOpenFile?(target: { filePath: string; cwd?: string; hostId?: string }): void;
}

// The modular panel does not forward step-in callbacks yet. Keep this composition here while
// preserving its filters, seen marks, navigation and board prompts under renderer file ownership.
export function WorkspaceItemsPanel({
  client, language, bots, group = false, conversationIds, tasks, focus, onClose, onOpenConversation, onOpenTask, onError,
  onOpenExecution, onOpenFile, onOpenDiff, conversations, executions,
}: WorkspaceItemsPanelProps): React.JSX.Element {
  const t = copyFor(language);
  const botIds = useMemo(() => bots.map((bot) => bot.id), [bots]);
  const list = useBotItemsList(client, botIds);
  const now = useNow();
  const [openUid, setOpenUid] = useState<string>();
  const fileRequest = useRef(0);
  useEffect(() => () => { fileRequest.current += 1; }, [client, openUid]);
  const [backTo, setBackTo] = useState<string>();
  const [error, setError] = useState("");
  const [filter, setFilter] = useState<BotItemFilter>({ conversationIds: null, botIds: null, needsYou: false });
  const report = (message: string): void => {
    setError(message);
    onError?.(message);
  };
  const actions = useBotItemActions(client, language, report);
  // The seen marks as the panel opened: rows changed since then stay marked while it is open.
  const [seen, setSeen] = useState<{ key: string; marks: Record<string, string> }>();
  const key = botIds.join("\n");
  const marks = seen?.key === key ? seen.marks : undefined;
  useEffect(() => {
    if (list.read && !marks) {
      setSeen({ key, marks: list.read.seen });
      for (const botId of botIds) void client.invoke(botItemChannels.seen, { botId }).catch(() => undefined);
    }
  }, [list.read, marks, key, botIds, client]);
  // Closing marks what was seen while open: an explicit action, never an effect's cleanup (StrictMode
  // runs that once on mount, which would clear the marks before the list shows them).
  const close = (): void => {
    for (const botId of botIds) void client.invoke(botItemChannels.seen, { botId }).catch(() => undefined);
    onClose();
  };
  // An item asked for from elsewhere (the bell, a notification) opens here.
  useEffect(() => {
    if (focus) setOpenUid(focus.uid);
  }, [focus]);

  const items = list.read?.items ?? [];
  const shownItems = filterBotItems(items, filter);
  const groups = groupBotItems(shownItems, BOT_ITEM_DEFAULT_STALE_DAYS, now, "e0");
  const ordered = BOT_ITEM_GROUP_IDS.flatMap((id) => groups[id]);
  const filtered = filter.needsYou || filter.conversationIds !== null || filter.botIds !== null;
  const allClear = items.length > 0 && !filtered && groups.needs_you.length === 0 && groups.working.length === 0;
  const owner = bots.length === 1 ? bots[0] : undefined;
  const title = group ? t.groupItems : owner ? t.itemsOf(owner.name) : t.items;
  const opened = openUid ? items.find((item) => item.uid === openUid) : undefined;
  const index = opened ? ordered.findIndex((item) => item.uid === opened.uid) : -1;
  const open = (item: BotItem): void => {
    setBackTo(item.uid);
    setOpenUid(item.uid);
  };
  const openItemFile = async (filePath: string, openTarget: NonNullable<WorkspaceItemsPanelProps["onOpenFile"]>): Promise<void> => {
    const request = ++fileRequest.current;
    setError("");
    let location: ReturnType<typeof executionLocation> | undefined;
    try {
      const item = opened ?? (await client.invoke<BotItemShowRead>(botItemChannels.show, { uid: openUid })).item;
      const usable = ({ hostId, cwd }: ReturnType<typeof executionLocation>): boolean => Boolean(hostId && (filePath.startsWith("/") || cwd));
      const chatLocation = (records: readonly ExecutionRecord[]) => records
        .filter((entry) => entry.conversationId === item.chat.id).map(executionLocation).find(usable);
      const linked = item.links.flatMap((link) => link.kind === "execution" ? executions.filter((entry) => entry.id === link.ref) : []);
      const workspace = conversations.find((entry) => entry.id === item.chat.id)?.workspace;
      location = [
        ...linked.map(executionLocation),
        ...(workspace ? [{ hostId: workspace.hostId, cwd: workspace.worktree?.cwd || workspace.worktree?.path || workspace.path }] : []),
      ].find(usable) ?? chatLocation(executions);
      if (!location) {
        // The workspace snapshot includes only recent executions and may omit the thread itself.
        const history = await client.invoke<ExecutionRecord[]>(executionChannels.list, { conversationId: item.chat.id });
        if (Array.isArray(history)) location = chatLocation(history);
      }
    } catch {
      // Core may no longer have this item or its execution history.
    }
    if (request !== fileRequest.current) return;
    if (location) openTarget({ ...location, filePath });
    else report(language === "en" ? `The item's workspace is unavailable. Could not open ${filePath}.` : `找不到此事项所在任务的工作区，无法打开 ${filePath}。`);
  };

  return (
    <aside className="bot-items-panel" aria-label={title}>
      <header className="bot-items-panel__header">
        <strong>{title}</strong>
        <button type="button" className="bot-toolbar-button" aria-label={t.close} title={t.close} onClick={close}>×</button>
      </header>
      {list.read?.boardCompletions?.length ? <div className="bot-items-panel__board-completions">
        {list.read.boardCompletions.map((prompt) => (
          <BoardCompletionPrompt key={`${prompt.eventId}:${prompt.taskId}`} prompt={prompt} client={client} language={language} />
        ))}
      </div> : null}
      {error ? <p className="bot-items-note bot-items-note--error" role="alert">{error} <button type="button" title={t.close} aria-label={t.close} onClick={() => setError("")}>×</button></p> : null}
      {openUid ? (
        <BotItemView
          key={openUid}
          client={client}
          uid={openUid}
          {...(opened ? { listed: opened } : {})}
          language={language}
          now={now}
          {...(tasks ? { tasks } : {})}
          onBack={() => setOpenUid(undefined)}
          onOpenExecution={onOpenExecution}
          onOpenFile={onOpenFile ? (filePath) => void openItemFile(filePath, onOpenFile) : undefined}
          onOpenDiff={onOpenDiff ? (filePath) => void openItemFile(filePath, onOpenDiff) : undefined}
          {...(onOpenConversation ? { onOpenConversation } : {})}
          {...(onOpenTask ? { onOpenTask } : {})}
          {...(index >= 0 ? { nav: {
            index,
            total: ordered.length,
            ...(index > 0 ? { previous: () => open(ordered[index - 1]!) } : {}),
            ...(index < ordered.length - 1 ? { next: () => open(ordered[index + 1]!) } : {}),
          } } : {})}
          onError={report}
        />
      ) : (
        <div className="bot-items-panel__list" data-back-to={backTo}>
          <div className="bot-items-filter" role="group" aria-label={language === "en" ? "Filter" : "筛选"}>
            <button type="button" aria-pressed={filter.needsYou} onClick={() => setFilter({ ...filter, needsYou: !filter.needsYou })}>{t.filterNeedsYou}</button>
            {group ? (
              <>
                <button type="button" aria-pressed={filter.conversationIds !== null} onClick={() => setFilter({ ...filter, conversationIds: filter.conversationIds ? null : conversationIds })}>{t.filterThisChat}</button>
                <select aria-label={t.filterMember} value={filter.botIds?.[0] ?? ""} onChange={(event) => setFilter({ ...filter, botIds: event.target.value ? [event.target.value] : null })}>
                  <option value="">{t.filterAllMembers}</option>
                  {bots.map((bot) => <option key={bot.id} value={bot.id}>{bot.name}</option>)}
                </select>
              </>
            ) : null}
          </div>
          {!list.read ? (
            list.error ? <p className="bot-items-note" role="alert">{t.readFailed}{activeLanguage(language) === "en" ? ": " : "："}{list.error} <button type="button" onClick={list.retry}>{t.retry}</button></p> : <p className="bot-items-note">{t.loading}</p>
          ) : items.length === 0 ? (
            <div className="bot-items-empty">
              <strong>{t.emptyTitle}</strong>
              <span>{t.emptyBody(owner?.name ?? "Bot")}</span>
            </div>
          ) : (
            <>
              {allClear ? <p className="bot-items-all-clear" role="status">{t.allClear}</p> : null}
              <BotItemsList
                groups={groups}
                seen={marks ?? list.read.seen}
                now={now}
                language={language}
                actions={actions}
                showOwner={group}
                placeOf={group ? (item) => item.chat.title : undefined}
                staleDays={BOT_ITEM_DEFAULT_STALE_DAYS}
                onOpen={open}
              />
              {filtered && shownItems.length === 0 ? (
                <div className="bot-items-empty">
                  <span>{t.filteredEmpty}</span>
                  <button type="button" onClick={() => setFilter({ conversationIds: null, botIds: null, needsYou: false })}>{t.clearFilters}</button>
                </div>
              ) : null}
            </>
          )}
        </div>
      )}
      {actions.dialog}
    </aside>
  );
}
