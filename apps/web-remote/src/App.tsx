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

  const syncAll = useCallback(async () => {
    if (!client) return;
    setSyncing(true);
    try {
      const results = await Promise.allSettled([
        client.getServerInfo(),
        client.getHosts(),
        client.getSessions(),
        client.getWorktrees(),
        client.getInbox(),
        client.getApprovals(),
        client.getSecretRequests(),
        client.getUsage(),
      ]);

      for (const res of results) {
        if (res.status === "rejected" && res.reason instanceof EloApiError && res.reason.status === 401) {
          handleUnauthorized();
          return;
        }
      }

      const [infoRes, hostsRes, sessionsRes, worktreesRes, inboxRes, approvalsRes, secretsRes, usageRes] =
        results;

      if (infoRes.status === "fulfilled") {
        setServerInfo(infoRes.value.result);
      }
      if (hostsRes.status === "fulfilled" && Array.isArray(hostsRes.value.result)) {
        setHosts(hostsRes.value.result);
      }
      if (sessionsRes.status === "fulfilled" && Array.isArray(sessionsRes.value.result)) {
        setSessions(sessionsRes.value.result);
      }
      if (worktreesRes.status === "fulfilled" && Array.isArray(worktreesRes.value.result)) {
        setWorktrees(worktreesRes.value.result);
      }
      if (inboxRes.status === "fulfilled" && inboxRes.value.result) {
        setInboxItems(inboxRes.value.result.items ?? []);
        setInboxBadge(inboxRes.value.result.badgeCount ?? 0);
      }
      if (approvalsRes.status === "fulfilled" && Array.isArray(approvalsRes.value.result)) {
        setApprovals(approvalsRes.value.result);
      }
      if (secretsRes.status === "fulfilled" && Array.isArray(secretsRes.value.result)) {
        setSecretRequests(secretsRes.value.result);
      }
      if (usageRes.status === "fulfilled" && usageRes.value.result) {
        setUsage(usageRes.value.result);
      }
    } finally {
      setSyncing(false);
    }
  }, [client, handleUnauthorized]);

  const pollUrgentQueues = useCallback(async () => {
    if (!client) return;
    if (typeof document !== "undefined" && document.hidden) return;
    const [secretsRes, approvalsRes] = await Promise.allSettled([
      client.getSecretRequests(),
      client.getApprovals(),
    ]);
    for (const res of [secretsRes, approvalsRes]) {
      if (res.status === "rejected" && res.reason instanceof EloApiError && res.reason.status === 401) {
        handleUnauthorized();
        return;
      }
    }
    if (secretsRes.status === "fulfilled" && Array.isArray(secretsRes.value.result)) {
      setSecretRequests(secretsRes.value.result);
    }
    if (approvalsRes.status === "fulfilled" && Array.isArray(approvalsRes.value.result)) {
      setApprovals(approvalsRes.value.result);
    }
  }, [client, handleUnauthorized]);

  // Initial sync + /v1/events NDJSON subscription + urgent queue poll
  useEffect(() => {
    if (!client) return;
    void syncAll();

    let refreshTimer: ReturnType<typeof setTimeout> | null = null;
    const scheduleSync = () => {
      if (refreshTimer !== null) return;
      refreshTimer = setTimeout(() => {
        refreshTimer = null;
        void syncAll();
      }, 200);
    };

    const unsubscribe = client.subscribeEvents({
      onStateChange: setStreamState,
      onUnauthorized: handleUnauthorized,
      onEvent: (event) => {
        if (event.type !== "hello" && event.type !== "ping") {
          scheduleSync();
        }
      },
    });

    const urgentTimer = setInterval(() => {
      void pollUrgentQueues();
    }, 4000);

    return () => {
      unsubscribe();
      clearInterval(urgentTimer);
      if (refreshTimer !== null) {
        clearTimeout(refreshTimer);
      }
    };
  }, [client, handleUnauthorized, pollUrgentQueues, syncAll]);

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
      const key = input.threadKey ?? input.action;
      setInboxBusyKey(key);
      try {
        const res = await client.inboxAction(input);
        if (res.result) {
          setInboxItems(res.result.items ?? []);
          setInboxBadge(res.result.badgeCount ?? 0);
        }
      } catch (err) {
        if (err instanceof EloApiError && err.status === 401) {
          handleUnauthorized();
          return;
        }
        notify(err instanceof Error ? err.message : "Inbox action failed");
      } finally {
        setInboxBusyKey(null);
      }
    },
    [client, handleUnauthorized, notify],
  );

  const handleResolveApproval = useCallback(
    async (id: string, allowed: boolean) => {
      if (!client) return;
      setResolvingApprovalId(id);
      try {
        await client.resolveApproval(id, allowed);
        setApprovals((prev) => prev.filter((item) => item.id !== id));
        notify(allowed ? "Approval granted" : "Approval denied");
        void syncAll();
      } catch (err) {
        if (err instanceof EloApiError && err.status === 401) {
          handleUnauthorized();
          return;
        }
        notify(err instanceof Error ? err.message : "Failed to resolve approval");
      } finally {
        setResolvingApprovalId(null);
      }
    },
    [client, handleUnauthorized, notify, syncAll],
  );

  const handleSubmitSecret = useCallback(
    async (id: string, value: string) => {
      if (!client) return;
      await client.submitSecret(id, value);
      setSecretRequests((prev) => prev.filter((req) => req.id !== id));
      notify("Secret delivered securely to ephemeral broker");
    },
    [client, notify],
  );

  const handleDeclineSecret = useCallback(
    async (id: string, reason?: string) => {
      if (!client) return;
      await client.cancelSecret(id, reason);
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
