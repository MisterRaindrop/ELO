/*
 * 对话搜索, after Orca's agent session search in its right sidebar (https://github.com/stablyai/orca,
 * src/renderer/src/components/right-sidebar/ai-vault: the search field over the session list, the
 * agent and computer filters, each row's title, project, time and highlighted evidence, and the
 * computers that were not searched named with the reason). Here it is a page in the main area, as
 * 任务 is, since it searches every host rather than one workspace; a conversation opens beside the
 * list, read-only unless a Moshi session is already in it.
 * Copyright (c) 2026 Lovecast Inc. Licensed under the MIT License; see THIRD_PARTY_NOTICES.md.
 */
import { memo, useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import type { HostSnapshot, Language, SessionRecord, StartSessionInput, StartSessionResult } from "../../../shared/contracts";
import {
  sessionSearchChannels,
  type SessionSearchHit,
  type SessionSearchLocation,
  type SessionSearchResult,
  type SessionSearchSort,
  type SessionSearchSource,
} from "../../../shared/session-search";
import type { StructuredChatSummary } from "../../../shared/structured-chat";
import { ChatView, type ChatAppearance } from "../chat/ChatView";
import { AgentGlyph, SearchIcon } from "../shell/icons";
import { showToast } from "../Toasts";
import { SearchMatchContext } from "./SearchMatchContext";
import { SessionSearchTranscriptFeed } from "./session-search-feed";
import {
  chatForHit,
  hitKey,
  hostForSource,
  indexStatusText,
  mergeSearchResults,
  problemText,
  projectName,
  relativeTime,
  resumeCommand,
  sourceName,
} from "./session-search-model";
import "./session-search.css";

type Invoke = <T>(channel: string, payload?: unknown) => Promise<T>;
const bridgeInvoke: Invoke = (channel, payload) => window.moshi.invoke(channel, payload);
const userError = (error: unknown): string =>
  (error instanceof Error ? error.message : String(error)).replace(/^Error invoking remote method '[^']+': (?:Error: )?/u, "");
/** Typing settles before every computer is asked. */
const DEBOUNCE_MS = 280;
/** How often the page reads the computers' states (from Moshi, not the hosts) while one is indexing, and otherwise. */
const BUSY_POLL_MS = 3_000;
const IDLE_POLL_MS = 20_000;

type AgentFilter = "all" | "claude" | "codex";

const copy = {
  "zh-CN": {
    title: "对话搜索",
    search: "搜索对话",
    placeholder: "搜索 Claude Code 和 Codex 的对话：输入记得的词…",
    everywhere: "全部电脑",
    computer: "电脑",
    agent: "Agent",
    allAgents: "全部",
    sort: "排序",
    relevance: "相关度",
    newest: "最新",
    searching: "正在搜索…",
    found: (n: number) => `${n} 条`,
    catchingUp: "还在建立索引",
    limited: "结果较多，只显示前 50 条",
    notOn: (names: string) => `未开启：${names}`,
    manage: "在设置里管理",
    offTitle: "对话搜索还没有开启",
    offText: "开启后，ELO 会为这台 Mac 上 Claude Code 和 Codex 的对话建立一份可搜索的副本，放在 ELO 自己的数据目录里；你的对话本身不受影响。各台主机在设置里单独开启，索引留在各自的主机上。",
    enableHere: "在这台 Mac 上开启",
    enabling: "正在开启…",
    count: (n: number) => `${n} 个对话`,
    noMatch: "没有找到匹配的对话。",
    noneYet: "还没有可搜索的对话。",
    building: "索引正在建立，稍等片刻再搜一次。",
    untitled: "未命名对话",
    messages: (n: number) => `${n} 条消息`,
    you: "你",
    agentRole: "Agent",
    titleMatch: "标题匹配",
    pick: "选一个对话查看。",
    pickHint: "选择搜索结果可查看匹配的原句和前后两条消息。",
    locating: "正在查找运行中的会话…",
    continue: "在终端里继续",
    continuing: "正在打开终端…",
    noHost: "没法在终端里继续",
    noHostText: "这台 Mac 还没有作为主机添加：在「设置 › SSH 主机」里添加这台 Mac（127.0.0.1）后再试。",
    badId: "这段对话的标识无法用来继续。",
    notContinued: "终端已建好，但没能接着这段对话",
    runIt: (command: string) => `请在终端里运行：${command}`,
    failedContinue: "没能在终端里继续",
    sourcesFailed: "读不到搜索设置：",
    retry: "重试",
  },
  en: {
    title: "Session search",
    search: "Search sessions",
    placeholder: "Search Claude Code and Codex conversations: type what you remember…",
    everywhere: "All computers",
    computer: "Computer",
    agent: "Agent",
    allAgents: "All",
    sort: "Sort",
    relevance: "Relevance",
    newest: "Newest",
    searching: "Searching…",
    found: (n: number) => `${n}`,
    catchingUp: "still indexing",
    limited: "many matches, first 50 shown",
    notOn: (names: string) => `Off: ${names}`,
    manage: "Manage in Settings",
    offTitle: "Session search is off",
    offText: "Turned on, ELO keeps a searchable copy of this Mac's Claude Code and Codex conversations in its own data directory; your conversations are not affected. Each host is turned on in Settings, and its index stays on that host.",
    enableHere: "Turn on for this Mac",
    enabling: "Turning on…",
    count: (n: number) => `${n} sessions`,
    noMatch: "No matching sessions.",
    noneYet: "No searchable sessions yet.",
    building: "The index is being built; search again in a moment.",
    untitled: "Untitled session",
    messages: (n: number) => `${n} messages`,
    you: "You",
    agentRole: "Agent",
    titleMatch: "Title match",
    pick: "Choose a session to read it.",
    pickHint: "Select a result to see the exact match and its surrounding messages.",
    locating: "Looking for a session running it…",
    continue: "Continue in terminal",
    continuing: "Opening a terminal…",
    noHost: "Cannot continue in a terminal",
    noHostText: "This Mac is not added as a host yet: add it (127.0.0.1) in Settings › SSH hosts and try again.",
    badId: "This session's id cannot be used to continue it.",
    notContinued: "The terminal is ready, but the session was not continued in it",
    runIt: (command: string) => `Run this in the terminal: ${command}`,
    failedContinue: "Could not continue in a terminal",
    sourcesFailed: "Could not read the search settings: ",
    retry: "Retry",
  },
} as const;

export interface SessionSearchPageProps {
  language: Language;
  /** The page is in front; hidden, it keeps its query and results and reads nothing. */
  visible: boolean;
  sidebarToggle?: ReactNode;
  hosts: readonly HostSnapshot[];
  chats: readonly StructuredChatSummary[];
  localUser?: string;
  appearance?: ChatAppearance;
  /** Bumped to put the cursor in the search field again (⇧⌘F while the page is open). */
  focusRequest?: number;
  /** Query handed over by the command palette for this focus request. */
  requestedQuery?: string;
  /** The search calls; the window's bridge by default. */
  invoke?: Invoke;
  /** Starts a terminal session (the app's own call, so the new session shows at once). */
  onStartSession(input: StartSessionInput): Promise<StartSessionResult>;
  onOpenSession(session: SessionRecord): void;
  onOpenChat(chat: StructuredChatSummary): void;
  /** A terminal session 在终端里继续 started. */
  onContinued(session: SessionRecord): void;
  onOpenSettings(): void;
}

export function SessionSearchPage({
  language, visible, sidebarToggle, hosts, chats, localUser, appearance, focusRequest, requestedQuery, invoke = bridgeInvoke,
  onStartSession, onOpenSession, onOpenChat, onContinued, onOpenSettings,
}: SessionSearchPageProps): React.JSX.Element {
  const t = copy[language];
  const resultsListId = useId();
  const [sources, setSources] = useState<SessionSearchSource[]>();
  const [sourcesError, setSourcesError] = useState<string>();
  const [query, setQuery] = useState("");
  const [settled, setSettled] = useState("");
  const [scope, setScope] = useState("all");
  const [agent, setAgent] = useState<AgentFilter>("all");
  const [sort, setSort] = useState<SessionSearchSort>("relevance");
  const [store, setStore] = useState<{ id: number; query: string; results: Map<string, SessionSearchResult> }>({ id: 0, query: "", results: new Map() });
  const [active, setActive] = useState(0);
  const [pending, setPending] = useState<ReadonlySet<string>>(new Set());
  const [selected, setSelected] = useState<SessionSearchHit>();
  const [selection, setSelection] = useState({ id: 0, query: "", exact: false });
  const openTicket = useRef(0);
  const [showRecord, setShowRecord] = useState(false);
  const [located, setLocated] = useState<string>();
  const [locating, setLocating] = useState<string>();
  const [continuing, setContinuing] = useState(false);
  const [enabling, setEnabling] = useState(false);
  const [highlight, setHighlight] = useState(0);
  /** Bumped to ask again with the same query: an index that finished catching up, or changed. */
  const [renewal, setRenewal] = useState(0);
  const searchId = useRef(0);
  /** Per computer, its index as last seen by the polls (whether a pass runs, what is still due). */
  const observed = useRef(new Map<string, string>());
  /** Every read or change of the computers' list; an answer to an older one is not shown over a newer. */
  const sourcesRead = useRef(0);
  /** 在这台 Mac 上开启 is being saved: polls wait, so they do not answer over it with what was there before. */
  const changing = useRef(false);
  const field = useRef<HTMLInputElement>(null);
  const latest = useRef(hosts);
  latest.current = hosts;

  const loadSources = useCallback(async (): Promise<void> => {
    const read = ++sourcesRead.current;
    try {
      const next = await invoke<SessionSearchSource[]>(sessionSearchChannels.sources, {});
      if (read !== sourcesRead.current) return;
      setSources(next);
      setSourcesError(undefined);
    } catch (error) {
      if (read === sourcesRead.current) setSourcesError(userError(error));
    }
  }, [invoke]);
  const indexing = Boolean(sources?.some((source) => source.indexing));
  useEffect(() => {
    if (!visible) return;
    void loadSources();
    const timer = window.setInterval(() => { if (!changing.current) void loadSources(); }, indexing ? BUSY_POLL_MS : IDLE_POLL_MS);
    return () => window.clearInterval(timer);
  }, [visible, indexing, loadSources]);

  useEffect(() => {
    if (visible) {
      if (requestedQuery !== undefined) setQuery(requestedQuery);
      field.current?.focus({ preventScroll: true });
    }
  }, [visible, focusRequest, requestedQuery]);

  useEffect(() => {
    const timer = window.setTimeout(() => setSettled(query.trim()), query.trim() ? DEBOUNCE_MS : 0);
    return () => window.clearTimeout(timer);
  }, [query]);

  // The computers asked: every enabled one, or the one chosen. A computer that answers shows at
  // once; one that is slow or unreachable holds no other up.
  const order = useMemo(() => (sources ?? []).map((source) => source.key), [sources]);
  const sourcesByKey = useMemo(() => new Map(sources?.map((source) => [source.key, source])), [sources]);
  const targets = useMemo(() => (sources ?? []).filter((source) => source.enabled && (scope === "all" || source.key === scope)).map((source) => source.key).join("\n"), [scope, sources]);
  useEffect(() => {
    if (!visible || !sources) return;
    const id = ++searchId.current;
    const keys = targets ? targets.split("\n") : [];
    setPending(new Set(keys));
    setActive(id);
    setHighlight(0);
    if (!keys.length) setStore({ id, query: settled, results: new Map() });
    const done = (key: string, result: SessionSearchResult): void => {
      if (searchId.current !== id) return;
      setStore((current) => ({ id, query: settled, results: new Map(current.id === id ? current.results : []).set(key, result) }));
    };
    for (const key of keys) {
      invoke<SessionSearchResult>(sessionSearchChannels.query, { source: key, query: settled, ...(agent === "all" ? {} : { agents: [agent] }), sort })
        .then((result) => { if (result.outcome !== "superseded") done(key, result); })
        .catch((error: unknown) => done(key, { source: key, outcome: "failed", hits: [], problem: { code: "failed", detail: userError(error), at: Date.now() } }))
        .finally(() => {
          if (searchId.current !== id) return;
          setPending((current) => {
            const next = new Set(current);
            next.delete(key);
            return next;
          });
        });
    }
    // Not `sources` itself, which changes on every poll: only what is asked starts a new search.
  }, [visible, settled, targets, agent, sort, invoke, renewal, Boolean(sources)]);

  // A computer being searched whose index finished catching up, or that a background pass changed
  // (changedAt), is asked again: the list and its count are its index as it is now, not as it was
  // when the query was typed. Never while a pass still runs, so polls do not start searches; and not
  // for what this page's own searches change (their short pass sets no changedAt), so it settles.
  useEffect(() => {
    if (!sources) return;
    const asked = new Set(targets ? targets.split("\n") : []);
    let changed = false;
    for (const source of sources) {
      const now = `${source.enabled}|${source.indexing}|${source.status?.built ?? ""}|${source.status?.due ?? 0}|${source.changedAt ?? 0}`;
      const before = observed.current.get(source.key);
      observed.current.set(source.key, now);
      if (before !== undefined && before !== now && asked.has(source.key) && !source.indexing && visible) changed = true;
    }
    if (changed) setRenewal((value) => value + 1);
  }, [sources, targets, visible]);

  // Until the new search answers, the last results stay, dimmed.
  const fresh = store.id === active && store.query === query.trim();
  const hits = useMemo(() => mergeSearchResults(order, store.results, sort), [order, sort, store.results]);
  const hitCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const hit of hits) counts.set(hit.source, (counts.get(hit.source) ?? 0) + 1);
    return counts;
  }, [hits]);
  const truncated = useMemo(() => [...store.results.values()].some((result) => result.truncated), [store.results]);
  // The existing source polls also refresh relative-time labels while the page is open.
  const asOf = useMemo(() => Date.now(), [sources, store.results]);

  useEffect(() => {
    ++openTicket.current;
    setLocating(undefined);
  }, [visible, query]);

  const open = useCallback(async (hit: SessionSearchHit): Promise<void> => {
    if (!fresh) return;
    const ticket = ++openTicket.current;
    const exact = Boolean(hit.anchor || (hit.snippet?.length && store.query));
    const chat = chatForHit(hit, chats, hosts, localUser);
    setLocating(undefined);
    setLocated(undefined);
    setShowRecord(false);
    if (chat && !exact) {
      onOpenChat(chat);
      return;
    }
    const key = hitKey(hit);
    setSelected(hit);
    setSelection({ id: ticket, query: store.query, exact });
    if (chat) return;
    setLocating(key);
    try {
      const found = await invoke<SessionSearchLocation>(sessionSearchChannels.locate, {
        source: hit.source, agent: hit.agent, sessionId: hit.sessionId, ...(hit.cwd ? { cwd: hit.cwd } : {}),
      });
      const session = found.sessionId ? latest.current.flatMap((entry) => entry.sessions).find((candidate) => candidate.id === found.sessionId) : undefined;
      // Only if it is still the one chosen: another click since then wins.
      if (session && ticket === openTicket.current) {
        if (exact) setLocated(session.id);
        else onOpenSession(session);
      }
    } catch {
      // Not found is the same as not running: it stays here, read-only.
    } finally {
      if (ticket === openTicket.current) setLocating(undefined);
    }
  }, [fresh, store.query, chats, hosts, localUser, onOpenChat, invoke, onOpenSession]);

  const selectedKey = selected ? hitKey(selected) : undefined;
  const hasQuery = Boolean(settled);
  const activeDescendantId = fresh && hits[highlight] ? `${resultsListId}-row-${highlight}` : undefined;
  useEffect(() => {
    if (!activeDescendantId) return;
    document.getElementById(activeDescendantId)?.scrollIntoView?.({ block: "nearest" });
  }, [activeDescendantId]);
  const resultRows = useMemo(() => hits.map((hit, index) => {
    const key = hitKey(hit);
    return (
      <SearchResultRow key={key} rowId={`${resultsListId}-row-${index}`} hit={hit} index={index} language={language}
        source={sourcesByKey.get(hit.source)} selected={selectedKey === key}
        highlighted={highlight === index} fresh={fresh} hasQuery={hasQuery}
        asOf={asOf} onHighlight={setHighlight} onOpen={open} />
    );
  }), [hits, resultsListId, language, sourcesByKey, selectedKey, highlight, fresh, hasQuery, asOf, open]);
  const readingRecord = !selection.exact || showRecord;
  const liveChat = useMemo(() => selected && chatForHit(selected, chats, hosts, localUser), [selected, chats, hosts, localUser]);
  const liveSession = useMemo(() => located && hosts.flatMap((host) => host.sessions).find((session) => session.id === located), [located, hosts]);
  const feed = useMemo(() => selected && readingRecord ? new SessionSearchTranscriptFeed(selected, language, invoke) : undefined,
    // A feed per conversation (by its key, not the hit object): the same one chosen again keeps its feed.
    [selectedKey, readingRecord, language, invoke]);
  useEffect(() => () => feed?.dispose(), [feed]);

  const continueInTerminal = async (hit: SessionSearchHit): Promise<void> => {
    const command = resumeCommand(hit);
    if (!command) {
      showToast(t.failedContinue, t.badId);
      return;
    }
    const target = hostForSource(hit.source, hosts, localUser);
    if (!target) {
      showToast(t.noHost, t.noHostText);
      return;
    }
    setContinuing(true);
    try {
      const result = await onStartSession({ hostId: target.host.id, ...(hit.cwd ? { directory: hit.cwd } : {}), agent: "shell", prompt: command });
      const created = result.hosts.flatMap((entry) => entry.sessions).find((candidate) => candidate.id === result.startedSessionId);
      if (created) onContinued(created);
      if (result.launch !== "sent") showToast(t.notContinued, result.launchError ?? t.runIt(command));
    } catch (error) {
      showToast(t.failedContinue, userError(error));
    } finally {
      setContinuing(false);
    }
  };

  const enableHere = async (): Promise<void> => {
    setEnabling(true);
    changing.current = true;
    const read = ++sourcesRead.current;
    try {
      const next = await invoke<SessionSearchSource[]>(sessionSearchChannels.setEnabled, { source: "local", enabled: true });
      if (read === sourcesRead.current) setSources(next);
    } catch (error) {
      setSourcesError(userError(error));
    } finally {
      changing.current = false;
      setEnabling(false);
    }
  };

  const scoped = (sources ?? []).filter((source) => scope === "all" || source.key === scope);
  const asked = scoped.filter((source) => source.enabled);
  const off = scoped.filter((source) => !source.enabled);
  const nothingOn = Boolean(sources) && !(sources ?? []).some((source) => source.enabled);
  // Whether an index is still catching up comes from the polls, which follow the background passes,
  // not from the last query, which only knew how it was then.
  const catchingUp = (source: SessionSearchSource): boolean => source.indexing || (source.status?.due ?? 0) > 0;
  const building = asked.some(catchingUp);
  const selectedSource = selected ? sourcesByKey.get(selected.source) : undefined;

  return (
    <>
      <header className="workspace__titlebar">
        {sidebarToggle}
        <span className="page-title">{t.title}</span>
        {hits.length ? <span className="page-title__count">{t.count(hits.length)}</span> : null}
      </header>
      <div className="session-search">
        <div className="session-search__list-pane">
          <div className="session-search__controls">
            <label className="page-filter session-search__field">
              <SearchIcon size={15} />
              <input
                ref={field}
                type="search"
                value={query}
                aria-label={t.search}
                aria-controls={resultsListId}
                aria-activedescendant={activeDescendantId}
                placeholder={t.placeholder}
                onChange={(event) => setQuery(event.target.value)}
                onKeyDown={(event) => {
                  if (event.nativeEvent.isComposing) return;
                  if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                    event.preventDefault();
                    if (!fresh || !hits.length) return;
                    setHighlight((current) => (current + (event.key === "ArrowDown" ? 1 : -1) + hits.length) % hits.length);
                  } else if (event.key === "Home") {
                    if (!fresh || !hits.length) return;
                    event.preventDefault();
                    setHighlight(0);
                  } else if (event.key === "End") {
                    if (!fresh || !hits.length) return;
                    event.preventDefault();
                    setHighlight(hits.length - 1);
                  } else if (event.key === "Enter" && hits[highlight]) {
                    event.preventDefault();
                    void open(hits[highlight]!);
                  } else if (event.key === "Escape" && query) {
                    event.preventDefault();
                    setQuery("");
                  }
                }}
              />
            </label>
            <div className="session-search__filters">
              <select aria-label={t.computer} value={scope} onChange={(event) => setScope(event.target.value)}>
                <option value="all">{t.everywhere}</option>
                {(sources ?? []).map((source) => <option key={source.key} value={source.key}>{sourceName(source, language)}</option>)}
              </select>
              <div className="session-search__agents" role="radiogroup" aria-label={t.agent}>
                {(["all", "claude", "codex"] as const).map((value) => {
                  const label = value === "all" ? t.allAgents : value === "claude" ? "Claude Code" : "Codex";
                  return (
                    <button key={value} type="button" role="radio" aria-checked={agent === value} title={label}
                      className={agent === value ? "active" : ""} onClick={() => setAgent(value)}>
                      {label}
                    </button>
                  );
                })}
              </div>
              <select aria-label={t.sort} value={sort} onChange={(event) => setSort(event.target.value as SessionSearchSort)}>
                <option value="relevance">{t.relevance}</option>
                <option value="newest">{t.newest}</option>
              </select>
            </div>
            {asked.length ? (
              <ul className="session-search__computers" aria-label={t.computer}>
                {asked.map((source) => {
                  const result = fresh ? store.results.get(source.key) : undefined;
                  const waiting = pending.has(source.key);
                  const problem = result?.problem ?? (source.reachable ? undefined : source.problem);
                  const note = waiting ? t.searching
                    : problem ? problemText(problem, language)
                      : result?.outcome === "searched"
                        ? [t.found(hitCounts.get(source.key) ?? 0), catchingUp(source) ? t.catchingUp : "", result.truncated ? t.limited : ""].filter(Boolean).join(" · ")
                        : "";
                  return (
                    <li key={source.key} className={problem ? "session-search__computer--problem" : undefined} role="status">
                      <strong>{sourceName(source, language)}</strong>{note ? <span>{note}</span> : null}
                    </li>
                  );
                })}
              </ul>
            ) : null}
            {off.length && !nothingOn ? (
              <p className="session-search__off">
                {t.notOn(off.map((source) => sourceName(source, language)).join(language === "zh-CN" ? "、" : ", "))}
                <button type="button" className="session-search__link" onClick={onOpenSettings}>{t.manage}</button>
              </p>
            ) : null}
          </div>
          {sourcesError ? (
            <p className="session-search__notice" role="alert">
              {t.sourcesFailed}{sourcesError}
              <button type="button" className="session-search__link" onClick={() => void loadSources()}>{t.retry}</button>
            </p>
          ) : null}
          {nothingOn ? (
            <div className="session-search__offcard">
              <strong>{t.offTitle}</strong>
              <p>{t.offText}</p>
              <div>
                <button type="button" className="page-button session-search__primary" disabled={enabling} onClick={() => void enableHere()}>{enabling ? t.enabling : t.enableHere}</button>
                <button type="button" className="page-button" onClick={onOpenSettings}>{t.manage}</button>
              </div>
            </div>
          ) : (
            <ul id={resultsListId} className={`session-search__results${fresh ? "" : " session-search__results--stale"}`} aria-label={t.search} aria-busy={!fresh || pending.size > 0}>
              {resultRows}
              {fresh && !pending.size && !hits.length && asked.length ? (
                <li className="session-search__empty">{building ? t.building : settled ? t.noMatch : t.noneYet}</li>
              ) : null}
              {fresh && truncated && !pending.size ? <li className="session-search__empty">{t.limited}</li> : null}
            </ul>
          )}
        </div>
        <section className="session-search__preview" aria-label={selected?.title || t.pick}>
          {selected ? (
            <>
              <header className="session-search__preview-head">
                <AgentGlyph agent={selected.agent} size="md" />
                <div>
                  <strong>{selected.title || t.untitled}</strong>
                  <small>{[selectedSource ? sourceName(selectedSource, language) : "", selected.cwd ?? "", relativeTime(selected.updatedAt, language)].filter(Boolean).join(" · ")}</small>
                </div>
                {locating === selectedKey ? <span className="session-search__locating" role="status">{t.locating}</span> : null}
                {selection.exact ? <button type="button" className="page-button" onClick={() => setShowRecord(!showRecord)}>
                  {showRecord ? (language === "zh-CN" ? "返回匹配" : "Back to match") : (language === "zh-CN" ? "完整记录" : "Full record")}
                </button> : null}
                {selection.exact && liveChat ? <button type="button" className="page-button" onClick={() => onOpenChat(liveChat)}>{language === "zh-CN" ? "打开聊天" : "Open chat"}</button>
                  : selection.exact && liveSession ? <button type="button" className="page-button" onClick={() => onOpenSession(liveSession)}>{language === "zh-CN" ? "打开终端会话" : "Open terminal session"}</button>
                  : <button type="button" className="page-button" disabled={continuing || Boolean(locating)} onClick={() => void continueInTerminal(selected)}>
                  {continuing ? t.continuing : t.continue}
                </button>}
              </header>
              <div className="session-search__chat">
                {selection.exact ? <div className="session-search__anchor" hidden={showRecord}>
                  <SearchMatchContext key={selection.id} hit={selected} query={selection.query} language={language} visible={visible && !showRecord} invoke={invoke}
                    onSearchAgain={() => { ++openTicket.current; setSelected(undefined); setRenewal((value) => value + 1); field.current?.focus(); }} />
                </div> : null}
                {feed ? <ChatView key={selectedKey} feed={feed} language={language} visible={visible} appearance={appearance} /> : null}
              </div>
            </>
          ) : (
            <div className="session-search__pick">
              <strong>{t.pick}</strong>
              <p>{t.pickHint}</p>
            </div>
          )}
        </section>
      </div>
    </>
  );
}

const SearchResultRow = memo(function SearchResultRow({
  rowId, hit, index, language, source, selected, highlighted, fresh, hasQuery, asOf, onHighlight, onOpen,
}: {
  rowId: string;
  hit: SessionSearchHit;
  index: number;
  language: Language;
  source?: SessionSearchSource;
  selected: boolean;
  highlighted: boolean;
  fresh: boolean;
  hasQuery: boolean;
  asOf: number;
  onHighlight(index: number): void;
  onOpen(hit: SessionSearchHit): void;
}): React.JSX.Element {
  const t = copy[language];
  const meta = [source ? sourceName(source, language) : "", projectName(hit.cwd), relativeTime(hit.updatedAt, language, asOf), hit.messageCount ? t.messages(hit.messageCount) : ""].filter(Boolean);
  return (
    <li className="session-search__result">
      <button
        id={rowId}
        type="button"
        className={`session-search-row${selected ? " session-search-row--selected" : ""}${highlighted ? " session-search-row--highlight" : ""}`}
        disabled={!fresh}
        aria-current={selected ? "true" : undefined}
        title={hit.cwd}
        onMouseEnter={() => onHighlight(index)}
        onClick={() => void onOpen(hit)}
      >
        <AgentGlyph agent={hit.agent} />
        <span className="session-search-row__body">
          <span className="session-search-row__title">{hit.title || t.untitled}</span>
          <span className="session-search-row__meta">{meta.join(" · ")}</span>
          {hit.snippet ? (
            <span className="session-search-row__snippet">
              <b>{hit.role === "user" ? t.you : t.agentRole}：</b>
              {hit.snippet.map((part, at) => part.mark ? <mark key={at}>{part.text}</mark> : <span key={at}>{part.text}</span>)}
            </span>
          ) : hasQuery ? <span className="session-search-row__snippet">{t.titleMatch}</span> : null}
        </span>
      </button>
    </li>
  );
});
