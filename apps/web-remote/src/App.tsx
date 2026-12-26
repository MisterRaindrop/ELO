import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  EloApiError,
  EloRemoteClient,
  clearSavedSession,
  extractGuestTokenFromPathname,
  extractPairQueryParam,
  loadSavedSession,
  loadSavedTheme,
  saveSession,
  saveTheme,
  stripPairQueryParams,
} from "./api";
import { ApprovalsView } from "./components/ApprovalsView";
import { CheckpointReviewDrawer } from "./components/CheckpointReviewDrawer";
import { ConnectScreen } from "./components/ConnectScreen";
import { GuestThreadView } from "./components/GuestThreadView";
import {
  InboxIcon,
  LogOutIcon,
  MoonIcon,
  RefreshIcon,
  SettingsIcon,
  ShieldCheckIcon,
  SunIcon,
  TerminalIcon,
} from "./components/Icons";
import { InboxView } from "./components/InboxView";
import { SecretRequestModal } from "./components/SecretRequestModal";
import { SessionsView } from "./components/SessionsView";
import { SettingsView } from "./components/SettingsView";
import type {
  ApprovalRequest,
  HostRecord,
  InboxActionInput,
  InboxItem,
  NavTab,
  RepositoryOverview,
  SavedSession,
  SecretRequestItem,
  ServerInfo,
  SessionRecord,
  StreamState,
  ThemeMode,
  UsageResponse,
} from "./types";

const NAV_ITEMS: Array<{ id: NavTab; label: string }> = [
  { id: "inbox", label: "Inbox" },
  { id: "sessions", label: "Sessions" },
  { id: "approvals", label: "Approvals" },
  { id: "settings", label: "Settings" },
];

const Domain = {
  Inbox: 1, Approvals: 2, Secrets: 4, Sessions: 8,
  Hosts: 16, Worktrees: 32, Usage: 64, Info: 128,
} as const;
const urgent = Domain.Approvals | Domain.Secrets;
const primary = Domain.Inbox | Domain.Sessions | urgent;
const approvalChanges = Domain.Approvals | Domain.Inbox | Domain.Sessions;
const sessionDetails = Domain.Hosts | Domain.Worktrees | Domain.Usage;

function visibleDomains(tab: NavTab) {
  if (tab === "sessions") return primary | sessionDetails;
  if (tab === "settings") return primary | Domain.Info;
  return primary;
}

function changedDomains(type: string, visible: number) {
  switch (type) {
    case "hello":
    case "ping": return 0;
    case "daily-chat": return Domain.Inbox;
    case "bot": return Domain.Inbox | urgent;
    case "inbox": return Domain.Inbox;
    case "approvals": return approvalChanges;
    case "secret-requests": return Domain.Secrets;
    case "sessions": return Domain.Sessions;
    case "hosts": return Domain.Hosts;
    case "usage": return Domain.Usage;
    case "worktrees": return Domain.Worktrees;
    // Older servers only send a generic workspace invalidation.
    default: return visible;
  }
}

function getDefaultOrigin(): string {
  if (typeof window !== "undefined" && /^https?:/.test(window.location.origin)) {
    return window.location.origin;
  }
  return "http://127.0.0.1:7420";
}

export function App() {
  const guestToken =
    typeof window !== "undefined" ? extractGuestTokenFromPathname(window.location.pathname) : null;
  if (guestToken) {
    return <GuestThreadView token={guestToken} />;
  }
  return <RemoteOwnerApp />;
}

function RemoteOwnerApp() {
  const initialQuery = useMemo(
    () => (typeof window !== "undefined" ? extractPairQueryParam(window.location.search) : null),
    [],
  );

  const [theme, setTheme] = useState<ThemeMode>(() => loadSavedTheme());
  const [savedSession, setSavedSession] = useState<SavedSession | null>(() => loadSavedSession());
  const [activeSession, setActiveSession] = useState<SavedSession | null>(() =>
    initialQuery ? null : loadSavedSession(),
  );
  const [authNotice, setAuthNotice] = useState<string | null>(null);
  const [activeTab, setActiveTab] = useState<NavTab>("inbox");
  const [streamState, setStreamState] = useState<StreamState>("offline");
  const [syncing, setSyncing] = useState(false);
  const [toast, setToast] = useState<string | null>(null);

  // Domain state
  const [serverInfo, setServerInfo] = useState<ServerInfo | null>(null);
  const [hosts, setHosts] = useState<HostRecord[]>([]);
  const [sessions, setSessions] = useState<SessionRecord[]>([]);
  const [worktrees, setWorktrees] = useState<RepositoryOverview[]>([]);
  const [usage, setUsage] = useState<UsageResponse | null>(null);
  const [inboxItems, setInboxItems] = useState<InboxItem[]>([]);
  const [inboxBadge, setInboxBadge] = useState(0);
  const [approvals, setApprovals] = useState<ApprovalRequest[]>([]);
  const [secretRequests, setSecretRequests] = useState<SecretRequestItem[]>([]);

  // UI interaction state
  const [inboxBusyKey, setInboxBusyKey] = useState<string | null>(null);
  const [resolvingApprovalId, setResolvingApprovalId] = useState<string | null>(null);
  const [selectedSessionId, setSelectedSessionId] = useState<string | null>(null);
  const [checkpointsOpen, setCheckpointsOpen] = useState(false);

  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    if (initialQuery) {
      stripPairQueryParams();
    }
  }, [initialQuery]);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    saveTheme(theme);
    const meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
    if (meta) {
      meta.content = theme === "dark" ? "#0e1015" : "#f3f5f8";
    }
  }, [theme]);

  const notify = useCallback((message: string) => {
    setToast(message);
    if (toastTimerRef.current !== null) {
      clearTimeout(toastTimerRef.current);
    }
    toastTimerRef.current = setTimeout(() => setToast(null), 3200);
  }, []);

  useEffect(() => {
    return () => {
      if (toastTimerRef.current !== null) {
        clearTimeout(toastTimerRef.current);
      }
    };
  }, []);

  const client = useMemo(
    () => (activeSession ? new EloRemoteClient(activeSession.serverUrl, activeSession.token) : null),
    [activeSession],
  );

  const handleUnauthorized = useCallback(() => {
    clearSavedSession();
    setSavedSession(null);
    setActiveSession(null);
    setStreamState("offline");
    setSecretRequests([]);
    setApprovals([]);
    setAuthNotice("Device authorization expired or was revoked. Pair again to continue.");
  }, []);

  const refresh = useRef<((mask: number, invalidate?: number) => void) | null>(null);
  const visible = useRef(primary);
  const syncAll = useCallback(() => refresh.current?.(visible.current), []);

  useEffect(() => {
    if (!client) return;
    const lifetime = new AbortController();
    const { signal } = lifetime;
    let running = 0;
    let pendingEvents = 0;
    let reconnecting = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const unauthorized = () => {
      if (signal.aborted) return;
      lifetime.abort();
      handleUnauthorized();
    };

    // Each domain has one in-flight read and at most one queued refresh.
    // A mutation only invalidates reads of the affected domains.
    function loader<T>(
      domain: number,
      get: (signal: AbortSignal) => Promise<{ result: T }>,
      apply: (value: T) => void,
    ) {
      let revision = 0;
      let dirty = false;
      async function load() {
        const started = revision;
        const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(15_000)]);
        try {
          const { result } = await get(requestSignal);
          if (!requestSignal.aborted && started === revision && result != null) apply(result);
        } catch (err) {
          if (err instanceof EloApiError && err.status === 401) unauthorized();
        } finally {
          running &= ~domain;
          if (!signal.aborted) {
            if (dirty) schedule(domain, 0);
            if (!running) setSyncing(false);
          }
        }
      }
      function schedule(mask: number, invalidate: number) {
        if (invalidate & domain) revision++;
        if (!(mask & domain)) return;
        dirty = false;
        if (!(visible.current & domain)) return;
        if (running & domain) {
          dirty = true;
          return;
        }
        if (!running) setSyncing(true);
        running |= domain;
        void load();
      }
      return schedule;
    }
    const loaders = [
      loader(Domain.Inbox, (s) => client.getInbox(s), (inbox) => {
        setInboxItems(inbox.items ?? []);
        setInboxBadge(inbox.badgeCount ?? 0);
      }),
      loader(Domain.Approvals, (s) => client.getApprovals(s), setApprovals),
      loader(Domain.Secrets, (s) => client.getSecretRequests(s), setSecretRequests),
      loader(Domain.Sessions, (s) => client.getSessions(s), setSessions),
      loader(Domain.Hosts, (s) => client.getHosts(s), setHosts),
      loader(Domain.Worktrees, (s) => client.getWorktrees({}, s), setWorktrees),
      loader(Domain.Usage, (s) => client.getUsage({}, s), setUsage),
      loader(Domain.Info, (s) => client.getServerInfo(s), setServerInfo),
    ];
    const request = (mask: number, invalidate = 0) => {
      if (signal.aborted) return;
      for (const schedule of loaders) schedule(mask, invalidate);
    };
    refresh.current = request;
    request(primary);
    const unsubscribe = client.subscribeEvents({
      onStateChange: (state) => {
        if (signal.aborted) return;
        setStreamState(state);
        if (state === "reconnecting") reconnecting = true;
        if (state === "live" && reconnecting) {
          reconnecting = false;
          request(visible.current);
        }
      },
      onUnauthorized: unauthorized,
      onEvent: (event) => {
        if (signal.aborted) return;
        pendingEvents |= changedDomains(event.type, visible.current) & visible.current;
        if (!pendingEvents || timer !== undefined) return;
        timer = setTimeout(() => {
          timer = undefined;
          request(pendingEvents);
          pendingEvents = 0;
        }, 200);
      },
    });

    // Legacy event streams have no dedicated urgent-queue notifications.
    const poll = () => {
      if (!document.hidden) request(urgent & ~running);
    };
    const urgentTimer = setInterval(poll, 4000);
    document.addEventListener("visibilitychange", poll);
    return () => {
      refresh.current = null;
      lifetime.abort();
      unsubscribe();
      clearInterval(urgentTimer);
      document.removeEventListener("visibilitychange", poll);
      clearTimeout(timer);
      setServerInfo(null);
      setHosts([]);
      setSessions([]);
      setWorktrees([]);
      setUsage(null);
      setInboxItems([]);
      setInboxBadge(0);
      setSecretRequests([]);
      setApprovals([]);
      setInboxBusyKey(null);
      setResolvingApprovalId(null);
      setSelectedSessionId(null);
      setCheckpointsOpen(false);
    };
  }, [client, handleUnauthorized]);

  useEffect(() => {
    visible.current = visibleDomains(activeTab);
    refresh.current?.(visible.current & ~primary);
  }, [activeTab, client]);

  const handlePaired = useCallback(
    (session: SavedSession) => {
      saveSession(session);
      setSavedSession(session);
      setActiveSession(session);
      setAuthNotice(null);
      setActiveTab("inbox");
      notify(`Paired with ${session.serverUrl}`);
    },
    [notify],
  );

  const handleQuickReconnect = useCallback(
    (session: SavedSession) => {
      setActiveSession(session);
      setAuthNotice(null);
      notify("Reconnecting saved session…");
    },
    [notify],
  );

  const handleDisconnect = useCallback(() => {
    setActiveSession(null);
    setStreamState("offline");
    setSecretRequests([]);
  }, []);

  const handleForgetDevice = useCallback(() => {
    clearSavedSession();
    setSavedSession(null);
    setActiveSession(null);
    setServerInfo(null);
    setHosts([]);
    setSessions([]);
    setWorktrees([]);
    setUsage(null);
    setInboxItems([]);
    setInboxBadge(0);
    setApprovals([]);
    setSecretRequests([]);
    setStreamState("offline");
    setAuthNotice(null);
  }, []);

  const handleInboxAction = useCallback(
    async (input: InboxActionInput) => {
      if (!client) return;
      const current = refresh.current;
      const key = input.threadKey ?? input.action;
      setInboxBusyKey(key);
      try {
        const res = await client.inboxAction(input);
        if (current !== refresh.current) return;
        current?.(0, Domain.Inbox);
        if (res.result) {
          setInboxItems(res.result.items ?? []);
          setInboxBadge(res.result.badgeCount ?? 0);
        }
      } catch (err) {
        if (current !== refresh.current) return;
        if (err instanceof EloApiError && err.status === 401) {
          handleUnauthorized();
          return;
        }
        notify(err instanceof Error ? err.message : "Inbox action failed");
      } finally {
        if (current === refresh.current) setInboxBusyKey(null);
      }
    },
    [client, handleUnauthorized, notify],
  );

  const handleResolveApproval = useCallback(
    async (id: string, allowed: boolean) => {
      if (!client) return;
      const current = refresh.current;
      setResolvingApprovalId(id);
      try {
        await client.resolveApproval(id, allowed);
        if (current !== refresh.current) return;
        setApprovals((prev) => prev.filter((item) => item.id !== id));
        notify(allowed ? "Approval granted" : "Approval denied");
        current?.(approvalChanges, approvalChanges);
      } catch (err) {
        if (current !== refresh.current) return;
        if (err instanceof EloApiError && err.status === 401) {
          handleUnauthorized();
          return;
        }
        notify(err instanceof Error ? err.message : "Failed to resolve approval");
      } finally {
        if (current === refresh.current) setResolvingApprovalId(null);
      }
    },
    [client, handleUnauthorized, notify],
  );

  const handleSubmitSecret = useCallback(
    async (id: string, value: string) => {
      if (!client) return;
      const current = refresh.current;
      await client.submitSecret(id, value);
      if (current !== refresh.current) return;
      current?.(0, Domain.Secrets);
      setSecretRequests((prev) => prev.filter((req) => req.id !== id));
      notify("Secret delivered securely to ephemeral broker");
    },
    [client, notify],
  );

  const handleDeclineSecret = useCallback(
    async (id: string, reason?: string) => {
      if (!client) return;
      const current = refresh.current;
      await client.cancelSecret(id, reason);
      if (current !== refresh.current) return;
      current?.(0, Domain.Secrets);
      setSecretRequests((prev) => prev.filter((req) => req.id !== id));
      notify("Secret request declined");
    },
    [client, notify],
  );

  const handleOpenSession = useCallback((sessionId: string) => {
    setSelectedSessionId(sessionId);
    setActiveTab("sessions");
  }, []);

  const toggleTheme = useCallback(() => {
    setTheme((prev) => (prev === "dark" ? "light" : "dark"));
  }, []);

  if (!activeSession || !client) {
    return (
      <ConnectScreen
        initialServerUrl={initialQuery?.server ?? savedSession?.serverUrl ?? getDefaultOrigin()}
        initialPairingCode={initialQuery?.code ?? ""}
        savedSession={savedSession}
        authNotice={authNotice}
        onPaired={handlePaired}
        onQuickReconnect={handleQuickReconnect}
        onForgetSavedSession={handleForgetDevice}
      />
    );
  }

  const renderNavIcon = (id: NavTab) => {
    switch (id) {
      case "inbox":
        return <InboxIcon size={18} />;
      case "sessions":
        return <TerminalIcon size={18} />;
      case "approvals":
        return <ShieldCheckIcon size={18} />;
      case "settings":
        return <SettingsIcon size={18} />;
    }
  };

  const renderNavBadge = (id: NavTab) => {
    if (id === "inbox" && inboxBadge > 0) {
      return <span className="nav-badge">{inboxBadge}</span>;
    }
    if (id === "approvals" && approvals.length > 0) {
      return <span className="nav-badge urgent">{approvals.length}</span>;
    }
    if (id === "sessions" && sessions.length > 0) {
      return <span className="segmented-count">{sessions.length}</span>;
    }
    return null;
  };

  const tabTitle = NAV_ITEMS.find((item) => item.id === activeTab)?.label ?? "ELO Remote";

  return (
    <div className="app-shell">
      <aside className="sidebar-rail" aria-label="Primary navigation">
        <div>
          <div className="sidebar-brand">
            <span className="brand-mark">ELO</span>
            <div className="sidebar-brand-text">
              <span className="sidebar-brand-name">ELO Remote</span>
              <span className="sidebar-brand-sub" title={activeSession.serverUrl}>
                {activeSession.serverUrl.replace(/^https?:\/\//, "")}
              </span>
            </div>
          </div>

          <nav className="sidebar-nav">
            {NAV_ITEMS.map((item) => (
              <button
                key={item.id}
                type="button"
                className={`nav-btn ${activeTab === item.id ? "active" : ""}`}
                onClick={() => setActiveTab(item.id)}
                aria-current={activeTab === item.id ? "page" : undefined}
              >
                {renderNavIcon(item.id)}
                <span>{item.label}</span>
                {renderNavBadge(item.id)}
              </button>
            ))}
          </nav>
        </div>

        <div className="sidebar-footer">
          <div className="row-between">
            <span
              className={`pill ${
                streamState === "live"
                  ? "pill-accent"
                  : streamState === "offline"
                    ? "pill-danger"
                    : "pill-amber"
              }`}
            >
              <span
                className={`status-dot ${
                  streamState === "live"
                    ? "running"
                    : streamState === "offline"
                      ? "failed"
                      : "waiting"
                }`}
              />
              {streamState === "live" ? "Live" : streamState}
            </span>
            <button
              type="button"
              className="btn btn-icon btn-ghost"
              onClick={toggleTheme}
              aria-label="Toggle color theme"
              title="Toggle color theme"
            >
              {theme === "dark" ? <SunIcon size={16} /> : <MoonIcon size={16} />}
            </button>
          </div>
          <button
            type="button"
            className="btn btn-sm"
            onClick={handleForgetDevice}
            style={{ width: "100%" }}
          >
            <LogOutIcon size={14} />
            Sign Out
          </button>
        </div>
      </aside>

      <div className="app-main">
        <header className="topbar">
          <div className="topbar-title-group">
            <span className="brand-mark">ELO</span>
            <h1 className="topbar-title">{tabTitle}</h1>
          </div>
          <div className="topbar-actions">
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => setCheckpointsOpen(true)}
              aria-label="Open checkpoints"
              data-testid="open-checkpoints-btn"
            >
              <span>Checkpoints</span>
            </button>
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => void syncAll()}
              disabled={syncing}
              aria-label="Sync now"
            >
              <RefreshIcon size={14} />
              <span>{syncing ? "Syncing" : "Sync"}</span>
            </button>
            <button
              type="button"
              className="btn btn-icon"
              onClick={toggleTheme}
              aria-label="Toggle theme"
              title="Toggle theme"
            >
              {theme === "dark" ? <SunIcon size={16} /> : <MoonIcon size={16} />}
            </button>
          </div>
        </header>

        <main className="content-container">
          {activeTab === "inbox" && (
            <InboxView
              items={inboxItems}
              badgeCount={inboxBadge}
              busyKey={inboxBusyKey}
              onAction={handleInboxAction}
              onOpenSession={handleOpenSession}
            />
          )}

          {activeTab === "sessions" && (
            <SessionsView
              client={client}
              hosts={hosts}
              sessions={sessions}
              worktrees={worktrees}
              usage={usage}
              selectedSessionId={selectedSessionId}
              onSelectSession={setSelectedSessionId}
              onNotify={notify}
            />
          )}

          {activeTab === "approvals" && (
            <ApprovalsView
              approvals={approvals}
              resolvingId={resolvingApprovalId}
              onResolve={handleResolveApproval}
            />
          )}

          {activeTab === "settings" && (
            <SettingsView
              session={activeSession}
              serverInfo={serverInfo}
              streamState={streamState}
              theme={theme}
              syncing={syncing}
              onSyncNow={() => void syncAll()}
              onToggleTheme={toggleTheme}
              onDisconnect={handleDisconnect}
              onForgetDevice={handleForgetDevice}
            />
          )}
        </main>
      </div>

      <nav className="mobile-tabbar" aria-label="Mobile navigation">
        {NAV_ITEMS.map((item) => (
          <button
            key={item.id}
            type="button"
            className={`nav-btn ${activeTab === item.id ? "active" : ""}`}
            onClick={() => setActiveTab(item.id)}
            aria-current={activeTab === item.id ? "page" : undefined}
          >
            {renderNavIcon(item.id)}
            <span>{item.label}</span>
            {item.id === "inbox" && inboxBadge > 0 && (
              <span className="nav-badge">{inboxBadge}</span>
            )}
            {item.id === "approvals" && approvals.length > 0 && (
              <span className="nav-badge urgent">{approvals.length}</span>
            )}
          </button>
        ))}
      </nav>

      <SecretRequestModal
        requests={secretRequests}
        onSubmit={handleSubmitSecret}
        onDecline={handleDeclineSecret}
      />

      {checkpointsOpen && (
        <CheckpointReviewDrawer
          client={client}
          sessions={sessions}
          selectedSessionId={selectedSessionId}
          onClose={() => setCheckpointsOpen(false)}
          onNotify={notify}
          onUnauthorized={handleUnauthorized}
        />
      )}

      {toast && (
        <div className="toast-bar" role="status" aria-live="polite">
          {toast}
        </div>
      )}
    </div>
  );
}
