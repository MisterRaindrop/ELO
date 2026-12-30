import { useEffect, useMemo, useRef, useState } from "react";
import type { HostRecord, HostSnapshot, Language } from "../../../shared/contracts";
import { hookChannels, hookTrustFailureCopy, type HostHookStatus } from "../../../shared/hook-contracts";
import { proposedSessionKeeper } from "../../../shared/session-keeper";
import { sshConfigChannels, type SshConfigEntry, type SshConfigNote, type SshConfigRead } from "../../../shared/ssh-config";
import { confirmAction } from "../components/ConfirmSheet";
import { HostEditor, type HostFormDraft, type HostFormValue } from "./HostDialog";
import { TailscaleImportSection } from "./TailscaleImportSection";
import { UplinkAddHostModal } from "./UplinkAddHostModal";
import { UplinkSpaceSettingsCard } from "./UplinkSpaceSettingsCard";
import { SettingsIcon } from "./settings-icons";
import { SettingsMenu } from "./SettingsMenu";
import { RuntimeProfileBadge } from "./RuntimeProfileBadge";

type Invoke = <T>(channel: string, payload?: unknown) => Promise<T>;
const bridgeInvoke: Invoke = async (channel, payload) => window.moshi.invoke(channel, payload);

/** What App gives the page: the hosts, and the same actions the sidebar used (they keep the window's state right). */
export interface SshHostsData {
  hosts: readonly HostSnapshot[];
  localUser?: string;
  /** `host:save`; `host` is the record being edited, absent for a new one. Rejects when the connection test fails. */
  onSave(value: HostFormValue, host?: HostRecord): Promise<void>;
  /** `host:remove`, after asking. */
  onDelete(host: HostRecord): Promise<void> | void;
  /** `host:connect`: connects now and stays connected; rejects when the host cannot be reached. */
  onConnect(host: HostRecord): Promise<unknown>;
  /** `host:disconnect`: closes the host until it is connected again. */
  onDisconnect(host: HostRecord): Promise<unknown>;
}

/** Which part of the page shows: the list, one host, or a new host (maybe from ~/.ssh/config). */
export type HostView =
  | { kind: "list" }
  | { kind: "edit"; hostId: string }
  | { kind: "new"; draft?: HostFormDraft };

/** Addresses Moshi's ssh runner accepts as they are. */
const SSH_ADDRESS = /^[A-Za-z0-9._:%[\]-]+$/u;

/**
 * Whether Moshi can save the entry as it is: its alias becomes the address, and the ssh runner
 * refuses some characters. Swapping in the HostName instead would drop the entry's other options
 * (a ProxyJump, say) and silently take another route, so such an entry is left to the user.
 */
export function sshConfigEntryAddable(entry: SshConfigEntry): boolean {
  return SSH_ADDRESS.test(entry.alias);
}

/**
 * A new host from a ~/.ssh/config entry: the alias as the address, so ssh still applies the entry's
 * other options (ProxyJump and the like). Private-key auth with the IdentityFile path when there is
 * one; plain ssh, since an entry says nothing about mosh-server.
 */
export function draftFromSshConfig(entry: SshConfigEntry, localUser: string | undefined): HostFormDraft {
  return {
    displayName: entry.alias,
    address: entry.alias,
    sshPort: entry.port ?? 22,
    username: entry.user ?? localUser ?? "",
    authKind: entry.identityFile ? "private-key" : "ssh-agent",
    ...(entry.identityFile ? { privateKeyPath: entry.identityFile } : {}),
    preferredTransport: "ssh",
  };
}

/**
 * The saved host an entry already is: same port and user, at one of its names, or at its HostName
 * when nothing routes it elsewhere (a host saved by HostName then reaches the same place).
 */
export function savedHostFor(entry: SshConfigEntry, hosts: readonly HostRecord[], localUser: string | undefined): HostRecord | undefined {
  const names = [entry.alias, ...(entry.otherAliases ?? []), entry.routed ? undefined : entry.hostName]
    .filter((name): name is string => Boolean(name)).map((name) => name.toLowerCase());
  const user = entry.user ?? localUser;
  const port = entry.port ?? 22;
  return hosts.find((host) => names.includes(host.address.toLowerCase()) && host.sshPort === port && (!user || host.username === user));
}

const baseName = (path: string): string => path.split("/").filter(Boolean).at(-1) ?? path;
const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error)).replace(/^Error invoking remote method '[^']+': (?:Error: )?/u, "");

const copy = {
  "zh-CN": {
    title: "SSH 主机",
    hint: "新建会话时从这里选连接。每台主机的会话保留方式决定新会话用 tmux 还是 ELO 后台进程。",
    sync: "同步 ~/.ssh/config",
    syncing: "正在读取…",
    add: "添加主机",
    addViaUp: "用 up 添加主机",
    more: "更多操作",
    testAll: "全部测试连接",
    refreshHooks: "重新检查钩子",
    filter: "筛选主机",
    moshiHosts: "ELO 主机",
    fromConfig: "来自 ~/.ssh/config",
    notAdded: "还没添加",
    addAll: "全部添加",
    addOne: "添加",
    addAllConfirm: (n: number) => `添加 ${n} 台主机？每台保存时会先连一次，连不上的不会加。`,
    adding: (done: number, total: number) => `正在添加 ${done}/${total}…`,
    addedSummary: (added: number, failed: string[]) => failed.length ? `已添加 ${added} 台；${failed.length} 台没加上：${failed.join("；")}` : `已添加 ${added} 台。`,
    noUser: "没写 User，也不知道本机用户",
    sameTarget: "和前面一台是同一个连接目标",
    notAddable: "别名里有 ELO 不能交给 ssh 的字符，请用「添加主机」手动填写",
    noHosts: "还没有主机。",
    noMatch: "没有匹配的主机。",
    noConfig: "没有 ~/.ssh/config。",
    configDone: "~/.ssh/config 里的主机都已添加。",
    configError: (message: string) => `读不了 ~/.ssh/config：${message}`,
    rowMenu: (name: string) => `${name} 的操作`,
    edit: "编辑",
    test: "测试连接",
    connect: "连接",
    installHooks: "安装钩子",
    remove: "删除",
    sessions: (n: number) => `${n} 个会话`,
    keeperDaemon: "后台进程",
    newSessions: (keeper: string) => `新会话：${keeper}`,
    keeperHint: "这台主机的新会话用这种方式保留，可在主机设置里修改。",
    password: "密码",
    testing: "正在连接…",
    testOk: "连接正常",
    hooksInstalled: "钩子已安装；已经在运行的 Codex / Claude Code 要退出后重新启动才生效。",
    installing: "正在安装钩子…",
    hookUpdate: "钩子要更新",
    hookUpdateHint: "连上主机时会自动更新；点这里现在就更新。只更新已经装过的钩子，正在运行的 Agent 不用重启。",
    updatingHooks: "正在更新钩子…",
    hooksUpdated: "钩子已更新。",
    hookMissing: (agent: string) => `${agent} 钩子未装`,
    hookPartial: (agent: string) => `${agent} 钩子不完整`,
    hookTrust: "Codex 钩子待信任",
    hookTmux: "tmux 太旧，钩子用不了",
    state: { online: "已连接", connecting: "正在连接", syncing: "正在同步", offline: "连不上", disconnected: "已断开" },
    newTitle: "添加主机",
    newHint: "保存时会先连一次；新主机连不上就不保存。",
    fromConfigHint: (alias: string) => `来自 ~/.ssh/config 的「${alias}」。地址用别名，ssh 会照 ~/.ssh/config 里的设置连接。`,
    missing: "这台主机已经不在了。",
    notes: {
      "match-unsupported": () => "Match 块不支持，已跳过。",
      "include-outside-home": (detail?: string) => `没有读 Include ${detail ?? ""}：只读主目录里的文件。`,
      "include-key-file": (detail?: string) => `没有读 Include ${detail ?? ""}：它看起来是密钥文件。`,
      "include-pattern-unsupported": (detail?: string) => `没有读 Include ${detail ?? ""}：只支持文件名里带 * 或 ?。`,
      "include-too-deep": (detail?: string) => `没有读 ${detail ?? ""}：Include 嵌套太深。`,
      "include-missing": (detail?: string) => `${detail ?? ""} 不存在或读不了。`,
      "include-limit": (detail?: string) => `文件太多，${detail ?? ""} 之后的没有读。`,
      "file-too-large": (detail?: string) => `${detail ?? ""} 太大，没有读。`,
      "bad-port": (detail?: string) => `端口不对，没有用：${detail ?? ""}。`,
    },
  },
  en: {
    title: "SSH hosts",
    hint: "The connections to choose from when starting a session. Each host's session keeper decides whether new sessions use tmux or the ELO background process.",
    sync: "Sync ~/.ssh/config",
    syncing: "Reading…",
    add: "Add host",
    addViaUp: "Add host via up",
    more: "More actions",
    testAll: "Test all connections",
    refreshHooks: "Check hooks again",
    filter: "Filter hosts",
    moshiHosts: "ELO hosts",
    fromConfig: "From ~/.ssh/config",
    notAdded: "not added yet",
    addAll: "Add all",
    addOne: "Add",
    addAllConfirm: (n: number) => `Add ${n} hosts? Each is connected once while saving; one that cannot be reached is not added.`,
    adding: (done: number, total: number) => `Adding ${done}/${total}…`,
    addedSummary: (added: number, failed: string[]) => failed.length ? `Added ${added}; ${failed.length} not added: ${failed.join("; ")}` : `Added ${added}.`,
    noUser: "no User, and this Mac's user is unknown",
    sameTarget: "same target as one before it",
    notAddable: "The alias has characters ELO cannot pass to ssh; add it by hand with Add host",
    noHosts: "No hosts yet.",
    noMatch: "No hosts match.",
    noConfig: "There is no ~/.ssh/config.",
    configDone: "Every host in ~/.ssh/config is added.",
    configError: (message: string) => `Could not read ~/.ssh/config: ${message}`,
    rowMenu: (name: string) => `Actions for ${name}`,
    edit: "Edit",
    test: "Test connection",
    connect: "Connect",
    installHooks: "Install hooks",
    remove: "Delete",
    sessions: (n: number) => `${n} session${n === 1 ? "" : "s"}`,
    keeperDaemon: "Background process",
    newSessions: (keeper: string) => `New sessions: ${keeper}`,
    keeperHint: "How new sessions on this host are kept. Change it in the host's settings.",
    password: "password",
    testing: "Connecting…",
    testOk: "Connection works",
    hooksInstalled: "Hooks installed; a Codex or Claude Code already running picks them up after a restart.",
    installing: "Installing hooks…",
    hookUpdate: "Hooks need an update",
    hookUpdateHint: "Updated automatically when the host connects; click to update now. Only hooks already installed are updated; running Agents need no restart.",
    updatingHooks: "Updating hooks…",
    hooksUpdated: "Hooks updated.",
    hookMissing: (agent: string) => `${agent} hooks not installed`,
    hookPartial: (agent: string) => `${agent} hooks incomplete`,
    hookTrust: "Codex hooks need trust",
    hookTmux: "tmux too old for hooks",
    state: { online: "Connected", connecting: "Connecting", syncing: "Syncing", offline: "Unreachable", disconnected: "Disconnected" },
    newTitle: "Add host",
    newHint: "Saving connects once first; a new host that cannot be reached is not saved.",
    fromConfigHint: (alias: string) => `“${alias}” from ~/.ssh/config. The alias is the address, so ssh connects with that entry's settings.`,
    missing: "This host is gone.",
    notes: {
      "match-unsupported": () => "Match blocks are not supported and were skipped.",
      "include-outside-home": (detail?: string) => `Include ${detail ?? ""} was not read: only files in your home folder are.`,
      "include-key-file": (detail?: string) => `Include ${detail ?? ""} was not read: it looks like a key file.`,
      "include-pattern-unsupported": (detail?: string) => `Include ${detail ?? ""} was not read: only * or ? in the file name are supported.`,
      "include-too-deep": (detail?: string) => `${detail ?? ""} was not read: Includes nest too deep.`,
      "include-missing": (detail?: string) => `${detail ?? ""} does not exist or cannot be read.`,
      "include-limit": (detail?: string) => `Too many files; nothing after ${detail ?? ""} was read.`,
      "file-too-large": (detail?: string) => `${detail ?? ""} is too large and was not read.`,
      "bad-port": (detail?: string) => `A port that is not valid was left out: ${detail ?? ""}.`,
    },
  },
} as const;

type Copy = (typeof copy)[Language];

function sessionCounts(sessions: HostSnapshot["sessions"], t: Copy): string {
  if (!sessions.length) return t.sessions(0);
  const counts = { moshi: 0, tmux: 0, shell: 0 };
  for (const session of sessions) {
    // ccmux sessions live in tmux panes (see sessionBackendId's includeCcmux mapping).
    counts[session.provider === "ccmux" ? "tmux" : session.provider] += 1;
  }
  return ([["moshi", t.keeperDaemon], ["tmux", "tmux"], ["shell", "shell"]] as const)
    .filter(([kind]) => counts[kind] > 0)
    .map(([kind, label]) => `${label} ${counts[kind]}`)
    .join(" · ");
}

type TestState = { state: "testing" } | { state: "ok" } | { state: "error"; message: string } | { state: "info"; message: string };

type HookChip = { text: string; warn: boolean; update?: true; title?: string };

function hookChips(status: HostHookStatus | undefined, t: Copy, language: Language): HookChip[] {
  if (!status) return [];
  const chips: HookChip[] = [];
  if (!status.tmuxSupported) chips.push({ text: t.hookTmux, warn: false });
  if (status.scriptVersion && !status.scriptCurrent) chips.push({ text: t.hookUpdate, warn: true, update: true });
  for (const [agent, name] of [
    [status.claude, "Claude"],
    [status.codex, "Codex"],
    ...(status.antigravity ? [[status.antigravity, "Antigravity"] as const] : []),
  ] as const) {
    if (!agent.available || agent.complete) continue;
    chips.push({ text: agent.installedEvents.length ? t.hookPartial(name) : t.hookMissing(name), warn: agent.installedEvents.length > 0 });
  }
  if (status.codex.untrustedEvents.length || status.codex.trustFailure) chips.push({ text: t.hookTrust, warn: true, title: hookTrustFailureCopy[language][status.codex.trustFailure ?? "missing-approval"] });
  return chips;
}

function dotClass(snapshot: HostSnapshot): string {
  switch (snapshot.runtimeState) {
    case "online": return "ok";
    case "connecting":
    case "syncing": return "busy";
    case "offline": return "error";
    default: return "off";
  }
}

export interface SshHostsPageProps {
  runtimeProfile?: string;
  language: Language;
  data: SshHostsData;
  view: HostView;
  onView(view: HostView): void;
  invoke?: Invoke;
}

/** 设置 › SSH 主机: the saved hosts, the ~/.ssh/config entries not added yet, and one host's editor. */
export function SshHostsPage({ language, data, view, onView, invoke = bridgeInvoke, runtimeProfile }: SshHostsPageProps): React.JSX.Element {
  const t = copy[language];
  const records = useMemo(() => data.hosts.map((snapshot) => snapshot.host), [data.hosts]);
  const [filter, setFilter] = useState("");
  const [showUpModal, setShowUpModal] = useState(false);
  const [config, setConfig] = useState<{ read?: SshConfigRead; error?: string; loading: boolean }>({ loading: true });
  const [tests, setTests] = useState<Record<string, TestState>>({});
  const [hooks, setHooks] = useState<Record<string, HostHookStatus>>({});
  const [bulk, setBulk] = useState<{ done: number; total: number } | { summary: string }>();
  const [connectBusy, setConnectBusy] = useState(false);
  const checkedHooks = useRef(new Set<string>());
  // The view a save started from; navigating away meanwhile keeps the user where they went.
  const viewToken = useRef(0);
  useEffect(() => {
    viewToken.current += 1;
  }, [view]);

  const readConfig = (): void => {
    setConfig((current) => ({ ...current, loading: true, error: undefined }));
    void invoke<SshConfigRead>(sshConfigChannels.read).then(
      (read) => setConfig({ read: read && Array.isArray(read.entries) ? read : { path: "~/.ssh/config", found: false, entries: [], notes: [] }, loading: false }),
      (error: unknown) => setConfig({ error: errorText(error), loading: false }),
    );
  };
  useEffect(readConfig, []);

  // Hook state needs one ssh round trip per host: only connected hosts, once per visit, two at a time.
  const checkHooks = (snapshots: readonly HostSnapshot[], force = false): void => {
    const queue = snapshots.filter((snapshot) => snapshot.runtimeState === "online" && (force || !checkedHooks.current.has(snapshot.host.id)));
    for (const snapshot of queue) checkedHooks.current.add(snapshot.host.id);
    const next = async (): Promise<void> => {
      const snapshot = queue.shift();
      if (!snapshot) return;
      try {
        const status = await invoke<HostHookStatus>(hookChannels.status, snapshot.host.id);
        if (status && typeof status.installed === "boolean") setHooks((current) => ({ ...current, [snapshot.host.id]: status }));
      } catch {
        // A host that cannot answer shows no hook chips; its editor says why.
      }
      await next();
    };
    void Promise.all([next(), next()]);
  };
  useEffect(() => {
    checkHooks(data.hosts);
  }, [data.hosts]);
  // Main brings hooks up to date when a host connects; the chips follow without another check.
  useEffect(() => window.moshi?.onHooksUpdated?.((status) => {
    if (status && typeof status.hostId === "string") setHooks((current) => ({ ...current, [status.hostId]: status }));
  }), []);

  const editing = view.kind === "edit" ? data.hosts.find((snapshot) => snapshot.host.id === view.hostId) : undefined;
  // Every snapshot (a background sync every few seconds) brings new host objects. The form starts
  // afresh only when what it edits changed, so typing is not wiped by a sync or the auto-connect switch.
  const live = editing?.host;
  const formHost = useMemo(() => live, [
    live?.id, live?.displayName, live?.address, live?.sshPort, live?.username, live?.authKind, live?.privateKeyPath, live?.preferredTransport, live?.sessionKeeper,
  ]);
  useEffect(() => {
    // Deleted (here or elsewhere) while open: back to the list.
    if (view.kind === "edit" && !editing) onView({ kind: "list" });
  }, [view, editing, onView]);

  const test = async (host: HostRecord): Promise<void> => {
    setTests((current) => ({ ...current, [host.id]: { state: "testing" } }));
    try {
      await data.onConnect(host);
      setTests((current) => ({ ...current, [host.id]: { state: "ok" } }));
    } catch (error) {
      setTests((current) => ({ ...current, [host.id]: { state: "error", message: errorText(error) } }));
    }
  };
  const installHooks = async (host: HostRecord): Promise<void> => {
    setTests((current) => ({ ...current, [host.id]: { state: "info", message: t.installing } }));
    try {
      const status = await invoke<HostHookStatus>(hookChannels.install, host.id);
      if (status && typeof status.installed === "boolean") setHooks((current) => ({ ...current, [host.id]: status }));
      setTests((current) => ({ ...current, [host.id]: { state: "info", message: [t.hooksInstalled, ...(status?.notes ?? [])].join(" ") } }));
    } catch (error) {
      setTests((current) => ({ ...current, [host.id]: { state: "error", message: errorText(error) } }));
    }
  };

  const updateHooks = async (host: HostRecord): Promise<void> => {
    setTests((current) => ({ ...current, [host.id]: { state: "info", message: t.updatingHooks } }));
    try {
      const status = await invoke<HostHookStatus>(hookChannels.update, host.id);
      if (status && typeof status.installed === "boolean") setHooks((current) => ({ ...current, [host.id]: status }));
      setTests((current) => ({ ...current, [host.id]: { state: "info", message: t.hooksUpdated } }));
    } catch (error) {
      setTests((current) => ({ ...current, [host.id]: { state: "error", message: errorText(error) } }));
    }
  };

  const needle = filter.trim().toLowerCase();
  const matches = (...values: Array<string | undefined>): boolean => !needle || values.some((value) => value?.toLowerCase().includes(needle));
  const shownHosts = data.hosts.filter((snapshot) => matches(snapshot.host.displayName, snapshot.host.address, snapshot.host.username));
  const pending = (config.read?.entries ?? []).filter((entry) => !savedHostFor(entry, records, data.localUser));
  const shownPending = pending.filter((entry) => matches(entry.alias, entry.hostName, entry.user));
  const addable = shownPending.filter(sshConfigEntryAddable);

  const addAll = async (): Promise<void> => {
    const batch = addable;
    if (!batch.length || !(await confirmAction({ message: t.addAllConfirm(batch.length), danger: true }))) return;
    let added = 0;
    const failed: string[] = [];
    // host:save puts a new host over one with the same target; two entries never become one.
    const targets = new Set<string>();
    for (const [index, entry] of batch.entries()) {
      setBulk({ done: index, total: batch.length });
      const draft = draftFromSshConfig(entry, data.localUser);
      if (!draft.username) {
        failed.push(`${entry.alias}（${t.noUser}）`);
        continue;
      }
      const target = `${draft.username}@${(draft.address ?? "").toLowerCase()}:${draft.sshPort ?? 22}`;
      if (targets.has(target)) {
        failed.push(`${entry.alias}（${t.sameTarget}）`);
        continue;
      }
      targets.add(target);
      const value: HostFormValue = {
        displayName: draft.displayName ?? entry.alias,
        address: draft.address ?? entry.alias,
        sshPort: draft.sshPort ?? 22,
        username: draft.username,
        authKind: draft.authKind ?? "ssh-agent",
        ...(draft.privateKeyPath ? { privateKeyPath: draft.privateKeyPath } : {}),
        preferredTransport: draft.preferredTransport ?? "ssh",
        sessionKeeper: proposedSessionKeeper({ address: draft.address ?? entry.alias, sshPort: draft.sshPort ?? 22, username: draft.username }, data.localUser, true),
      };
      try {
        await data.onSave(value);
        added += 1;
      } catch (error) {
        failed.push(`${entry.alias}（${errorText(error)}）`);
      }
    }
    setBulk({ summary: t.addedSummary(added, failed) });
  };

  if (view.kind !== "list") {
    const host = editing?.host;
    const draft = view.kind === "new" ? view.draft : undefined;
    const testState = host ? tests[host.id] : undefined;
    const save = async (value: HostFormValue): Promise<void> => {
      const token = viewToken.current;
      await data.onSave(value, host);
      if (viewToken.current === token) onView({ kind: "list" });
    };
    if (view.kind === "edit" && !editing) return <p className="settings-hint">{t.missing}</p>;
    return (
      <div className="ssh-hosts ssh-hosts--detail">
        <div className="settings-page-title">
          <div>
            <h1>{host ? host.displayName : t.newTitle}</h1>
            <RuntimeProfileBadge profile={runtimeProfile} language={language} />
            <p className={host ? "mono" : undefined}>{host ? `${host.username}@${host.address}:${host.sshPort}` : draft?.displayName ? t.fromConfigHint(draft.displayName) : t.newHint}</p>
          </div>
          {host && editing ? (
            <div className="settings-page-title__actions">
              <span className={`settings-chip settings-chip--${dotClass(editing)}`}><i className={`settings-dot settings-dot--${dotClass(editing)}`} />{t.state[editing.runtimeState]}</span>
              <button type="button" className="settings-button" disabled={testState?.state === "testing"} onClick={() => void test(host)}>
                <SettingsIcon name="pulse" />{host.autoConnect === false ? t.connect : t.test}
              </button>
            </div>
          ) : null}
        </div>
        {host && testState ? <TestLine state={testState} t={t} /> : null}
        {editing?.error ? <p className="dialog-error">{editing.error}</p> : null}
        <HostEditor
          // A different host, or a different entry to add, starts the form afresh.
          key={host?.id ?? `new:${draft?.displayName ?? ""}`}
          host={formHost}
          draft={draft}
          existingHosts={records}
          localUser={data.localUser}
          language={language}
          autoConnect={host ? {
            checked: host.autoConnect !== false,
            busy: connectBusy,
            onChange: (next) => {
              setConnectBusy(true);
              const work = next ? data.onConnect(host) : data.onDisconnect(host);
              void Promise.resolve(work)
                .then(() => setTests((current) => { const rest = { ...current }; delete rest[host.id]; return rest; }))
                .catch((error: unknown) => setTests((current) => ({ ...current, [host.id]: { state: "error", message: errorText(error) } })))
                .finally(() => setConnectBusy(false));
            },
          } : undefined}
          onCancel={() => onView({ kind: "list" })}
          onSubmit={save}
          onDelete={host ? () => void data.onDelete(host) : undefined}
          invoke={invoke}
        />
      </div>
    );
  }

  return (
    <div className="ssh-hosts">
      <div className="settings-page-title">
        <div>
          <h1>{t.title}</h1>
          <RuntimeProfileBadge profile={runtimeProfile} language={language} />
          <p>{t.hint}</p>
        </div>
        <div className="settings-page-title__actions">
          <button type="button" className="settings-button" disabled={config.loading} onClick={readConfig}>
            <SettingsIcon name="sync" />{config.loading ? t.syncing : t.sync}
          </button>
          <button type="button" className="settings-button" onClick={() => setShowUpModal(true)}>
            <SettingsIcon name="plus" />{t.addViaUp}
          </button>
          <button type="button" className="settings-button" onClick={() => onView({ kind: "new" })}>
            <SettingsIcon name="plus" />{t.add}
          </button>
          <SettingsMenu label={t.more} items={[
            { text: t.testAll, icon: "pulse", onSelect: () => { void (async () => { for (const snapshot of data.hosts) if (snapshot.host.autoConnect !== false) await test(snapshot.host); })(); } },
            { text: t.refreshHooks, icon: "sync", onSelect: () => checkHooks(data.hosts, true) },
          ]} />
        </div>
      </div>

      <label className="settings-filter">
        <SettingsIcon name="search" />
        <input type="search" value={filter} placeholder={t.filter} aria-label={t.filter} onChange={(event) => setFilter(event.target.value)} />
      </label>

      <section className="settings-list" aria-label={t.moshiHosts}>
        <header className="settings-list__header"><strong>{t.moshiHosts}</strong><span>· {data.hosts.length}</span></header>
        {shownHosts.length === 0 ? <p className="settings-list__empty">{data.hosts.length ? t.noMatch : t.noHosts}</p> : null}
        {shownHosts.map((snapshot) => {
          const host = snapshot.host;
          const key = host.authKind === "private-key" && host.privateKeyPath ? baseName(host.privateKeyPath) : host.authKind === "password" ? t.password : undefined;
          const state = tests[host.id];
          const keeper = host.sessionKeeper === "daemon" ? "daemon" : "tmux";
          return (
            <div key={host.id} className="settings-list__row settings-list__row--click" role="group" aria-label={host.displayName}
              onClick={() => onView({ kind: "edit", hostId: host.id })}>
              <i className={`settings-dot settings-dot--${dotClass(snapshot)}`} title={t.state[snapshot.runtimeState]} />
              <div className="settings-list__main">
                <div className="settings-list__title">
                  <button type="button" className="settings-list__name" onClick={(event) => { event.stopPropagation(); onView({ kind: "edit", hostId: host.id }); }}>{host.displayName}</button>
                  <span className="settings-list__meta">{host.username}@{host.address}<span className="ssh-hosts__port">:{host.sshPort}</span>{key ? ` · ${key}` : ""}</span>
                </div>
                <div className="settings-list__chips">
                  <span className={`settings-chip${keeper === "daemon" ? " settings-chip--blue" : ""}`} title={t.keeperHint}>{t.newSessions(keeper === "daemon" ? t.keeperDaemon : "tmux")}</span>
                  <span className="settings-chip">{host.preferredTransport}</span>
                  <span className="settings-chip">{sessionCounts(snapshot.sessions, t)}</span>
                  {hookChips(hooks[host.id], t, language).map((chip) => chip.update ? (
                    <button key={chip.text} type="button" className="settings-chip settings-chip--warn settings-chip--button" title={t.hookUpdateHint}
                      disabled={state?.state === "info" && state.message === t.updatingHooks}
                      onClick={(event) => { event.stopPropagation(); void updateHooks(host); }}>{chip.text}</button>
                  ) : <span key={chip.text} title={chip.title} className={`settings-chip${chip.warn ? " settings-chip--warn" : ""}`}>{chip.text}</span>)}
                  {state?.state === "ok" ? <span className="settings-chip settings-chip--ok">{t.testOk}</span> : null}
                  {state?.state === "testing" ? <span className="settings-chip">{t.testing}</span> : null}
                </div>
                {state?.state === "error" || state?.state === "info" ? <TestLine state={state} t={t} /> : null}
                {snapshot.error && state?.state !== "error" ? <p className="settings-list__error" title={snapshot.error}>{snapshot.error}</p> : null}
              </div>
              <SettingsMenu label={t.rowMenu(host.displayName)} items={[
                { text: t.edit, icon: "edit", onSelect: () => onView({ kind: "edit", hostId: host.id }) },
                { text: host.autoConnect === false ? t.connect : t.test, icon: "pulse", onSelect: () => void test(host) },
                { text: t.installHooks, icon: "download", onSelect: () => void installHooks(host) },
                { text: t.remove, icon: "trash", danger: true, separated: true, onSelect: () => void data.onDelete(host) },
              ]} />
            </div>
          );
        })}
      </section>

      <section className="settings-list" aria-label={t.fromConfig}>
        <header className="settings-list__header">
          <strong>{t.fromConfig}</strong>
          {config.read?.found ? <span>· {pending.length} · {t.notAdded}</span> : null}
          <span className="settings-list__spacer" />
          {addable.length ? (
            <button type="button" className="settings-button settings-button--small settings-button--ghost" disabled={bulk !== undefined && "done" in bulk} onClick={() => void addAll()}>{t.addAll}</button>
          ) : null}
        </header>
        {config.error ? <p className="settings-list__error">{t.configError(config.error)}</p> : null}
        {config.read && !config.read.found ? <p className="settings-list__empty">{t.noConfig}</p> : null}
        {config.read?.found && pending.length === 0 ? <p className="settings-list__empty">{t.configDone}</p> : null}
        {config.read?.found && pending.length > 0 && shownPending.length === 0 ? <p className="settings-list__empty">{t.noMatch}</p> : null}
        {shownPending.map((entry) => (
          <div key={entry.alias} className="settings-list__row" role="group" aria-label={entry.alias}>
            <i className="settings-dot settings-dot--off" />
            <div className="settings-list__main">
              <div className="settings-list__title">
                <span className="settings-list__name">{entry.alias}</span>
                <span className="settings-list__meta">{entry.user ?? data.localUser ?? "?"}@{entry.hostName ?? entry.alias}:{entry.port ?? 22}{entry.identityFile ? ` · ${baseName(entry.identityFile)}` : ""}</span>
              </div>
            </div>
            {sshConfigEntryAddable(entry) ? (
              <button type="button" className="settings-button settings-button--small" aria-label={`${t.addOne} ${entry.alias}`}
                onClick={() => onView({ kind: "new", draft: draftFromSshConfig(entry, data.localUser) })}>{t.addOne}</button>
            ) : <span className="settings-list__aside">{t.notAddable}</span>}
          </div>
        ))}
        {bulk ? <p className="settings-list__note" role="status">{"summary" in bulk ? bulk.summary : t.adding(bulk.done + 1, bulk.total)}</p> : null}
        {config.read?.notes.length ? (
          <ul className="settings-list__notes">
            {config.read.notes.map((note: SshConfigNote) => <li key={`${note.kind}:${note.detail ?? ""}`}>{t.notes[note.kind]?.(note.detail) ?? `${note.kind} ${note.detail ?? ""}`}</li>)}
          </ul>
        ) : null}
      </section>
      <TailscaleImportSection
        hosts={data.hosts.map((item) => item.host)}
        localUser={data.localUser}
        language={language}
        filter={filter}
        onAddDraft={(draft) => onView({ kind: "new", draft })}
        invoke={invoke}
      />

      <UplinkSpaceSettingsCard language={language} invoke={invoke} />
      <UplinkAddHostModal
        open={showUpModal}
        language={language}
        onClose={() => setShowUpModal(false)}
        invoke={invoke}
      />
    </div>
  );
}

function TestLine({ state, t }: { state: TestState; t: Copy }): React.JSX.Element | null {
  if (state.state === "error") return <p className="settings-list__error" role="alert">{state.message}</p>;
  if (state.state === "info") return <p className="settings-list__note" role="status">{state.message}</p>;
  if (state.state === "ok") return <p className="settings-list__note settings-list__note--ok" role="status">{t.testOk}</p>;
  return <p className="settings-list__note" role="status">{t.testing}</p>;
}
