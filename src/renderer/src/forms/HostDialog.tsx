import { useEffect, useRef, useState, type ReactNode } from "react";
import { HostHooksPanel } from "./HostHooksPanel";
import { HostUplinkPanel } from "./HostUplinkPanel";
import { CloseSymbol } from "../workbench/symbols";
import type {
  AuthKind,
  HostRecord,
  Language,
  PreferredTransport,
  SessionKeeper,
} from "../../../shared/contracts";
import { isLocalHost, proposedSessionKeeper } from "../../../shared/session-keeper";
import { isSyntheticUplinkAddress } from "../../../shared/uplink/contracts";
import "./dialogs.css";

export interface HostFormValue {
  displayName: string;
  address: string;
  sshPort: number;
  username: string;
  authKind: AuthKind;
  privateKeyPath?: string;
  password?: string;
  privateKeyPassphrase?: string;
  preferredTransport: PreferredTransport;
  /** Sent only for this Mac; other hosts keep tmux for now. */
  sessionKeeper?: SessionKeeper;
}

/** What a new host starts with, e.g. an entry of ~/.ssh/config. Ignored while editing a saved host. */
export type HostFormDraft = Partial<Pick<HostFormValue, "displayName" | "address" | "sshPort" | "username" | "authKind" | "privateKeyPath" | "preferredTransport">>;

export interface HostDialogProps {
  open: boolean;
  host?: HostRecord;
  /** Hosts already saved; adding one with the same SSH target asks before overwriting it. */
  existingHosts?: readonly HostRecord[];
  /** The OS user Moshi runs as: tells this Mac's host record apart (`isLocalHost`). */
  localUser?: string;
  language: Language;
  onCancel(): void;
  onSubmit(value: HostFormValue): void | Promise<void>;
}

const DEFAULT_KEY_PATH = "~/.ssh/id_ed25519";

/**
 * The host form's state and submit, shared by the sheet (`HostDialog`) and the 设置 › SSH 主机 page
 * (`HostEditor`): duplicate warning, the keeper proposal, credentials and the error wording.
 */
function useHostForm({ open, host, draft, existingHosts = [], localUser, language, onCancel, onSubmit }: {
  open: boolean;
  host?: HostRecord;
  draft?: HostFormDraft;
  existingHosts?: readonly HostRecord[];
  localUser?: string;
  language: Language;
  onCancel(): void;
  onSubmit(value: HostFormValue): void | Promise<void>;
}) {
  const [displayName, setDisplayName] = useState("");
  const [address, setAddress] = useState("");
  const [sshPort, setSshPort] = useState(22);
  const [username, setUsername] = useState("");
  const [authKind, setAuthKind] = useState<AuthKind>("ssh-agent");
  const [privateKeyPath, setPrivateKeyPath] = useState(DEFAULT_KEY_PATH);
  const [password, setPassword] = useState("");
  const [privateKeyPassphrase, setPrivateKeyPassphrase] = useState("");
  const [preferredTransport, setPreferredTransport] = useState<PreferredTransport>("mosh");
  // Undefined until chosen: see `proposedSessionKeeper` for what is preselected.
  const [sessionKeeper, setSessionKeeper] = useState<SessionKeeper>();
  const [submitting, setSubmitting] = useState(false);
  const submitGeneration = useRef(0);
  const [submitError, setSubmitError] = useState<string>();
  const [duplicateWarningId, setDuplicateWarningId] = useState<string>();

  useEffect(() => {
    if (!open) return;
    submitGeneration.current += 1;
    setSubmitting(false);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const start = host ? undefined : draft;
    setDisplayName(host?.displayName ?? start?.displayName ?? "");
    setAddress(host?.address ?? start?.address ?? "");
    setSshPort(host?.sshPort ?? start?.sshPort ?? 22);
    setUsername(host?.username ?? start?.username ?? "");
    setAuthKind(host?.authKind ?? start?.authKind ?? "ssh-agent");
    setPrivateKeyPath(host?.privateKeyPath ?? start?.privateKeyPath ?? DEFAULT_KEY_PATH);
    setPassword("");
    setPrivateKeyPassphrase("");
    setPreferredTransport(host?.preferredTransport ?? start?.preferredTransport ?? "mosh");
    setSessionKeeper(host?.sessionKeeper);
    setSubmitError(undefined);
    setDuplicateWarningId(undefined);
  }, [host, draft, open]);

  // Editing the SSH target withdraws an overwrite warning until the next submit.
  useEffect(() => setDuplicateWarningId(undefined), [address, username, sshPort]);

  // Leaving (the sheet closing, the page section going away) drops a pending answer.
  useEffect(() => () => {
    submitGeneration.current += 1;
  }, []);

  const zh = language === "zh-CN";
  // Mirrors the main process, which saves a new host over one with the same SSH target.
  const duplicate = host
    ? undefined
    : existingHosts.find(
        (candidate) =>
          candidate.username === username.trim() &&
          candidate.address.toLowerCase() === address.trim().toLowerCase() &&
          candidate.sshPort === sshPort,
      );
  const confirmingOverwrite = duplicate !== undefined && duplicateWarningId === duplicate.id;
  const thisMac = isLocalHost({ address, sshPort, username }, localUser);
  const syntheticUplink = Boolean(host && isSyntheticUplinkAddress(host.address));
  // A new host that is this Mac starts on the daemon, a new remote host on tmux; an existing
  // record keeps what it says (tmux when it says nothing). Saved explicitly either way.
  const keeper = proposedSessionKeeper({ address, sshPort, username, sessionKeeper }, localUser, !host);
  const cancel = (): void => {
    submitGeneration.current += 1;
    setSubmitting(false);
    onCancel();
  };
  const submit = async (): Promise<void> => {
    if (submitting) return;
    if (duplicate && !confirmingOverwrite) {
      setDuplicateWarningId(duplicate.id);
      return;
    }
    const generation = submitGeneration.current;
    setSubmitting(true);
    setSubmitError(undefined);
    try {
      await onSubmit({
        displayName,
        address,
        sshPort,
        username,
        authKind,
        privateKeyPath: authKind === "private-key" ? privateKeyPath : undefined,
        password: authKind === "password" ? password : undefined,
        privateKeyPassphrase:
          authKind === "private-key" && privateKeyPassphrase
            ? privateKeyPassphrase
            : undefined,
        preferredTransport,
        sessionKeeper: keeper,
      });
    } catch (error) {
      if (submitGeneration.current === generation) setSubmitError(describeConnectionError(error, zh));
    } finally {
      if (submitGeneration.current === generation) setSubmitting(false);
    }
  };
  const overwriteWarning = confirmingOverwrite ? (
    <p className="dialog-warning" role="alert">
      {zh
        ? `已有主机“${duplicate.displayName}”使用 ${duplicate.username}@${duplicate.address}:${duplicate.sshPort}。继续会用这里填写的名称和认证信息覆盖它。`
        : `“${duplicate.displayName}” already uses ${duplicate.username}@${duplicate.address}:${duplicate.sshPort}. Continuing replaces its name and credentials with these.`}
    </p>
  ) : null;
  const submitLabel = submitting
    ? zh ? "正在连接…" : "Connecting…"
    : confirmingOverwrite
      ? zh ? "覆盖现有主机" : "Replace existing host"
      : host
      ? zh ? "保存修改" : "Save changes"
      : zh ? "保存并测试" : "Save & test";
  return {
    zh, displayName, setDisplayName, address, setAddress, sshPort, setSshPort, username, setUsername,
    authKind, setAuthKind, privateKeyPath, setPrivateKeyPath, password, setPassword,
    privateKeyPassphrase, setPrivateKeyPassphrase, preferredTransport, setPreferredTransport,
    setSessionKeeper, keeper, thisMac, syntheticUplink, submitting, submitError, overwriteWarning, submitLabel, cancel, submit,
  };
}

function keeperHint(thisMac: boolean, zh: boolean): string {
  return thisMac
    ? zh
      ? "只决定新建会话用哪种；已有的 tmux 会话照常可见。后台进程会话由 ELO 在本机保留，不经 SSH。"
      : "Only decides how new sessions are kept; existing tmux sessions stay visible. Background-process sessions are kept by ELO on this Mac, without SSH."
    : zh
      ? "只决定新建会话用哪种；已有的 tmux 会话照常可见。后台进程会话保留在这台主机上：首次连接时 ELO 经 SSH 把后台进程装到 ~/.moshi/daemon（首次约上传 45 MB，不需要 root，也不需要 tmux）。"
      : "Only decides how new sessions are kept; existing tmux sessions stay visible. Background-process sessions are kept on this host: on first connect ELO installs its background process in ~/.moshi/daemon over SSH (about 45 MB the first time; no root, no tmux needed).";
}

export function HostDialog({
  open,
  host,
  existingHosts = [],
  localUser,
  language,
  onCancel,
  onSubmit,
}: HostDialogProps): React.JSX.Element | null {
  const form = useHostForm({ open, host, existingHosts, localUser, language, onCancel, onSubmit });
  if (!open) return null;
  const { zh } = form;

  return (
    // Like a macOS sheet, only Cancel, the close button or Escape dismiss it, so a stray
    // click outside never discards typed credentials.
    <div className="dialog-backdrop" role="presentation">
      <form
        className="dialog-card"
        role="dialog"
        aria-modal="true"
        aria-labelledby="host-dialog-title"
        onKeyDown={(event) => {
          if (event.key !== "Escape" || event.nativeEvent.isComposing || form.submitting) return;
          event.preventDefault();
          form.cancel();
        }}
        onSubmit={(event) => {
          event.preventDefault();
          void form.submit();
        }}
      >
        <header>
          <div>
            <span>{zh ? "连接" : "Connection"}</span>
            <h2 id="host-dialog-title">
              {host
                ? zh ? "修改开发主机" : "Edit development host"
                : zh ? "添加开发主机" : "Add development host"}
            </h2>
          </div>
          <button
            type="button"
            onClick={form.cancel}
            aria-label={zh ? "关闭" : "Close"}
          >
            <CloseSymbol size={11} />
          </button>
        </header>

        <div className="dialog-grid dialog-grid--two">
          <label>
            {zh ? "名称" : "Name"}
            <input autoFocus required value={form.displayName} onChange={(event) => form.setDisplayName(event.target.value)} placeholder="devbox-01" />
          </label>
          <label>
            {zh ? "地址" : "Address"}
            <input
              required
              readOnly={form.syntheticUplink}
              disabled={form.syntheticUplink}
              value={form.address}
              onChange={(event) => form.setAddress(event.target.value)}
              placeholder="100.64.0.10"
            />
          </label>
          <label>
            {zh ? "用户" : "Username"}
            <input
              required
              readOnly={form.syntheticUplink}
              disabled={form.syntheticUplink}
              value={form.username}
              onChange={(event) => form.setUsername(event.target.value)}
              placeholder="dev"
            />
          </label>
          <label>
            {zh ? "SSH 端口" : "SSH port"}
            <input
              required
              readOnly={form.syntheticUplink}
              disabled={form.syntheticUplink}
              min={1}
              max={65535}
              type="number"
              value={form.sshPort}
              onChange={(event) => form.setSshPort(Number(event.target.value))}
            />
          </label>
          <label>
            {zh ? "认证方式" : "Authentication"}
            <select value={form.authKind} onChange={(event) => form.setAuthKind(event.target.value as AuthKind)}>
              <option value="ssh-agent">
                {zh ? "使用系统 SSH 密钥（SSH Agent）" : "Use system SSH keys (SSH Agent)"}
              </option>
              <option value="private-key">{zh ? "私钥" : "Private key"}</option>
              <option value="password">{zh ? "密码" : "Password"}</option>
            </select>
            {form.authKind === "ssh-agent" ? (
              <small className="dialog-field-hint">
                {zh
                  ? "适用于系统终端中已经可以免密码 SSH 登录的主机；ELO 不保存密码或私钥。"
                  : "For hosts you can already SSH into without a password in Terminal. ELO stores no password or private key."}
              </small>
            ) : null}
          </label>
          <label>
            {zh ? "终端连接" : "Terminal transport"}
            <select
              value={form.preferredTransport}
              onChange={(event) => form.setPreferredTransport(event.target.value as PreferredTransport)}
            >
              <option value="mosh">Mosh</option>
              <option value="ssh">SSH</option>
            </select>
          </label>
          <label>
            {zh ? "会话保留方式" : "Session keeper"}
            <select
              value={form.keeper}
              onChange={(event) => form.setSessionKeeper(event.target.value as SessionKeeper)}
            >
              <option value="tmux">tmux</option>
              <option value="daemon">{zh ? "后台进程" : "Background process"}</option>
            </select>
            <small className="dialog-field-hint">{keeperHint(form.thisMac, zh)}</small>
          </label>
        </div>

        {form.authKind === "private-key" ? (
          <>
            <label>
              {zh ? "私钥路径" : "Private key path"}
              <input required value={form.privateKeyPath} onChange={(event) => form.setPrivateKeyPath(event.target.value)} />
            </label>
            <label>
              {zh ? "私钥口令（可选，保存到 macOS Keychain）" : "Key passphrase (optional, stored in macOS Keychain)"}
              <input
                type="password"
                value={form.privateKeyPassphrase}
                onChange={(event) => form.setPrivateKeyPassphrase(event.target.value)}
              />
            </label>
          </>
        ) : null}

        {form.authKind === "password" ? (
          <label>
            {zh ? "密码（保存到 macOS Keychain）" : "Password (stored in macOS Keychain)"}
              <input
                required={host?.authKind !== "password"}
                type="password"
                value={form.password}
                placeholder={host?.authKind === "password" ? (zh ? "留空则保留原密码" : "Leave blank to keep the saved password") : undefined}
                onChange={(event) => form.setPassword(event.target.value)}
              />
          </label>
        ) : null}

        {form.overwriteWarning}
        {form.submitError ? <p className="dialog-error" role="alert">{form.submitError}</p> : null}

        {host ? <HostHooksPanel hostId={host.id} language={language} /> : null}

        <footer>
          <button className="button-secondary" type="button" onClick={form.cancel}>{zh ? "取消" : "Cancel"}</button>
          <button className="button-primary" type="submit" disabled={form.submitting}>{form.submitLabel}</button>
        </footer>
      </form>
    </div>
  );
}

export interface HostEditorProps {
  /** The saved host being edited; absent while adding one. */
  host?: HostRecord;
  /** What a new host starts with, e.g. an entry of ~/.ssh/config. */
  draft?: HostFormDraft;
  existingHosts?: readonly HostRecord[];
  localUser?: string;
  language: Language;
  /** A host's live connection setting, applied at once rather than with 保存. */
  autoConnect?: { checked: boolean; busy: boolean; onChange(next: boolean): void };
  onCancel(): void;
  onSubmit(value: HostFormValue): void | Promise<void>;
  onDelete?(): void;
  /** For the hooks section; the window's bridge by default. */
  invoke?: <T>(channel: string, payload?: unknown) => Promise<T>;
}

function Segmented<T extends string>({ label, value, options, onChange }: {
  label: string;
  value: T;
  options: ReadonlyArray<readonly [T, string]>;
  onChange(value: T): void;
}): React.JSX.Element {
  return (
    <div className="settings-segmented" role="radiogroup" aria-label={label}>
      {options.map(([option, text]) => (
        <button key={option} type="button" role="radio" aria-checked={value === option} className={value === option ? "active" : ""} onClick={() => onChange(option)}>{text}</button>
      ))}
    </div>
  );
}

/**
 * The same form as `HostDialog`, laid out as a section of 设置 › SSH 主机 instead of a sheet:
 * every field, the session keeper as two cards, the live auto-connect switch and the host's
 * Agent hooks. Escape is the settings page's (back to the list), not the form's.
 */
export function HostEditor({ host, draft, existingHosts, localUser, language, autoConnect, onCancel, onSubmit, onDelete, invoke }: HostEditorProps): React.JSX.Element {
  const form = useHostForm({ open: true, host, draft, existingHosts, localUser, language, onCancel, onSubmit });
  const { zh } = form;
  const authHint: Record<AuthKind, string> = zh
    ? { "ssh-agent": "适用于系统终端中已经可以免密码 SSH 登录的主机；ELO 不保存密码或私钥。", "private-key": "私钥口令（可选）保存到 macOS Keychain；ELO 只记私钥的路径。", password: "密码保存到 macOS Keychain。" }
    : { "ssh-agent": "For hosts you can already SSH into without a password in Terminal. ELO stores no password or private key.", "private-key": "The passphrase (optional) goes into the macOS Keychain; ELO keeps only the key's path.", password: "The password goes into the macOS Keychain." };
  const keepers: ReadonlyArray<readonly [SessionKeeper, string, string]> = [
    ["tmux", "tmux", zh ? "会话留在这台主机的 tmux 里，也能在系统终端 tmux attach。主机上要有 tmux（钩子要 3.0+）。" : "Sessions stay in tmux on the host, and any terminal can tmux attach to them. The host needs tmux (3.0+ for hooks)."],
    ["daemon", zh ? "后台进程" : "Background process", form.thisMac
      ? zh ? "由 ELO 在本机保留，不经 SSH，不需要 tmux。" : "Kept by ELO on this Mac, without SSH or tmux."
      : zh ? "由 ELO 后台进程保留，不需要 tmux 和 root。首次连接时经 SSH 装到 ~/.moshi/daemon，约上传 45 MB。" : "Kept by ELO's background process, without tmux or root. The first connect installs it in ~/.moshi/daemon over SSH, about 45 MB."],
  ];
  const field = (label: string, input: ReactNode, wide = false): React.JSX.Element => (
    <label className={`host-editor__field${wide ? " host-editor__field--wide" : ""}`}><span>{label}</span>{input}</label>
  );
  return (
    <form
      className="host-editor"
      aria-label={host ? (zh ? `修改主机 ${host.displayName}` : `Edit host ${host.displayName}`) : zh ? "添加主机" : "Add host"}
      onSubmit={(event) => {
        event.preventDefault();
        void form.submit();
      }}
    >
      <h3 className="settings-section-title">{zh ? "连接" : "Connection"}</h3>
      <div className="settings-box host-editor__box">
        <div className="host-editor__grid">
          {field(zh ? "名称" : "Name", <input autoFocus={!host} required value={form.displayName} placeholder={zh ? "例如 host-a" : "e.g. host-a"} onChange={(event) => form.setDisplayName(event.target.value)} />)}
          {field(
            zh ? "地址" : "Address",
            <input
              required
              readOnly={form.syntheticUplink}
              disabled={form.syntheticUplink}
              className="mono"
              value={form.address}
              placeholder={zh ? "主机名、IP 或 ~/.ssh/config 里的别名" : "Host name, IP or a ~/.ssh/config alias"}
              onChange={(event) => form.setAddress(event.target.value)}
            />,
          )}
          {field(
            zh ? "用户" : "Username",
            <input
              required
              readOnly={form.syntheticUplink}
              disabled={form.syntheticUplink}
              className="mono"
              value={form.username}
              placeholder="dev"
              onChange={(event) => form.setUsername(event.target.value)}
            />,
          )}
          {field(
            zh ? "SSH 端口" : "SSH port",
            <input
              required
              readOnly={form.syntheticUplink}
              disabled={form.syntheticUplink}
              className="mono"
              type="number"
              min={1}
              max={65535}
              value={form.sshPort}
              onChange={(event) => form.setSshPort(Number(event.target.value))}
            />,
          )}
        </div>
        {form.syntheticUplink ? (
          <p className="settings-hint">
            {zh
              ? "此主机通过 elo-uplink up 接入，地址与端口已锁定以保护中继绑定。"
              : "This host was onboarded via elo-uplink up. Address and port are locked to protect its Uplink binding."}
          </p>
        ) : null}
        <div className="host-editor__field">
          <span>{zh ? "认证" : "Authentication"}</span>
          <Segmented<AuthKind> label={zh ? "认证" : "Authentication"} value={form.authKind} onChange={form.setAuthKind} options={[
            ["ssh-agent", zh ? "系统 SSH 密钥（SSH Agent）" : "System SSH keys (SSH Agent)"],
            ["private-key", zh ? "私钥" : "Private key"],
            ["password", zh ? "密码" : "Password"],
          ]} />
          <small>{authHint[form.authKind]}</small>
        </div>
        {form.authKind === "private-key" ? (
          <div className="host-editor__grid">
            {field(zh ? "私钥路径" : "Private key path", <input required className="mono" value={form.privateKeyPath} onChange={(event) => form.setPrivateKeyPath(event.target.value)} />)}
            {field(zh ? "私钥口令（可选）" : "Key passphrase (optional)", <input type="password" value={form.privateKeyPassphrase} onChange={(event) => form.setPrivateKeyPassphrase(event.target.value)} />)}
          </div>
        ) : null}
        {form.authKind === "password" ? (
          <div className="host-editor__grid">
            {field(zh ? "密码" : "Password", <input
              required={host?.authKind !== "password"}
              type="password"
              value={form.password}
              placeholder={host?.authKind === "password" ? (zh ? "留空则保留原密码" : "Leave blank to keep the saved password") : undefined}
              onChange={(event) => form.setPassword(event.target.value)}
            />)}
          </div>
        ) : null}
        <div className="host-editor__field">
          <span>{zh ? "终端连接" : "Terminal transport"}</span>
          <div className="host-editor__inline">
            <Segmented<PreferredTransport> label={zh ? "终端连接" : "Terminal transport"} value={form.preferredTransport} onChange={form.setPreferredTransport} options={[["mosh", "mosh"], ["ssh", "ssh"]]} />
            <small>{zh ? "mosh 在网络切换时不断线；主机上要装 mosh-server。" : "mosh survives network changes; the host needs mosh-server."}</small>
          </div>
        </div>
      </div>

      <h3 className="settings-section-title">{zh ? "会话保留方式" : "Session keeper"}</h3>
      <div className="host-editor__keepers" role="radiogroup" aria-label={zh ? "会话保留方式" : "Session keeper"}>
        {keepers.map(([keeper, title, detail]) => (
          <button key={keeper} type="button" role="radio" aria-checked={form.keeper === keeper} className={`host-editor__keeper${form.keeper === keeper ? " active" : ""}`} onClick={() => form.setSessionKeeper(keeper)}>
            <i aria-hidden="true" />
            <span><strong>{title}</strong><small>{detail}</small></span>
          </button>
        ))}
      </div>
      <p className="settings-hint">{zh ? "这里只设新建会话的默认值，新建时还能改；已有的 tmux 会话照常可见。" : "This only sets the default for new sessions, which can still change it; existing tmux sessions stay visible."}</p>

      {host && autoConnect ? (
        <div className="settings-box host-editor__auto">
          <label className="settings-row settings-row--switch">
            <span>
              <strong>{zh ? "打开 ELO 时自动连接" : "Connect when ELO opens"}</strong>
              <small>{zh ? "现在就生效：关掉会马上断开这台主机，之后要手动连接；打开会马上连接。" : "Applies now: turning it off disconnects the host until you connect it; turning it on connects it."}</small>
            </span>
            <input type="checkbox" role="switch" aria-label={zh ? "打开 ELO 时自动连接" : "Connect when ELO opens"} checked={autoConnect.checked} disabled={autoConnect.busy}
              onChange={(event) => autoConnect.onChange(event.target.checked)} />
          </label>
        </div>
      ) : null}

      {host ? (
        <>
          <h3 className="settings-section-title">{zh ? "Agent 钩子" : "Agent hooks"}</h3>
          <HostHooksPanel hostId={host.id} language={language} {...(invoke ? { invoke } : {})} />
          {!form.thisMac ? (
            <>
              <h3 className="settings-section-title">{zh ? "加密中继通道（Uplink）" : "Encrypted Relay (Uplink)"}</h3>
              <HostUplinkPanel hostId={host.id} language={language} {...(invoke ? { invoke } : {})} />
            </>
          ) : null}
        </>
      ) : null}

      {form.overwriteWarning}
      {form.submitError ? <p className="dialog-error" role="alert">{form.submitError}</p> : null}

      <footer className="host-editor__footer">
        {host && onDelete ? <button type="button" className="settings-button settings-button--danger" onClick={onDelete}>{zh ? "删除主机" : "Delete host"}</button> : null}
        <span className="host-editor__spacer" />
        <button type="button" className="settings-button" onClick={form.cancel}>{zh ? "取消" : "Cancel"}</button>
        <button type="submit" className="settings-button settings-button--primary" disabled={form.submitting}>{form.submitLabel}</button>
      </footer>
    </form>
  );
}

function describeConnectionError(error: unknown, zh: boolean): string {
  const message = error instanceof Error ? error.message : String(error);
  if (!zh) return message;
  if (/timed out|timeout/iu.test(message)) {
    return "连接超时，请检查主机地址、SSH 端口和网络状态";
  }
  if (/refused/iu.test(message)) return "连接被拒绝，请确认 SSH 服务已经启动";
  if (/authentication failed|permission denied/iu.test(message)) {
    return "SSH 认证失败，请检查用户名和认证信息";
  }
  return `连接失败：${message}`;
}
