import { useEffect, useEffectEvent, useRef, useState } from "react";
import { useFocusScope } from "../focus-scope";
import { createPortal } from "react-dom";
import type { HostRecord, HostSnapshot, Language, RemoteDirectoryListing } from "../../../shared/contracts";
import { ArrowUpIcon, CloseIcon, FolderIcon, LaptopIcon, PlusIcon, ServerIcon } from "../shell/icons";

export interface CreateProjectModalProps {
  open: boolean;
  language: Language;
  initialTab?: "local" | "remote";
  localOnly?: boolean;
  remoteHosts: readonly HostSnapshot[];
  initialHostId?: string;
  /** Opens native local OS folder picker, ensures local host & pins it; resolves true if user picked a folder. */
  onPickLocalFolder(): Promise<boolean> | boolean | void;
  /** Lists directories on a remote SSH host. */
  onListRemoteDirectory(hostId: string, path?: string): Promise<RemoteDirectoryListing>;
  /** Called when the user selects a directory on a remote host. */
  onSelectRemoteFolder(host: HostRecord, directory: string): void;
  /** Opens the Add Host dialog to add a new SSH server. */
  onAddHost?(): void;
  /** Closes the modal (X, Esc, backdrop click). */
  onClose(): void;
  /** Called when clicking 跳过 (defaults to onClose). */
  onSkip?(): void;
}

export function CreateProjectModal(props: CreateProjectModalProps): React.JSX.Element | null {
  if (!props.open) return null;
  // Mount a fresh dialog on each opening so new defaults never overwrite an in-progress choice.
  return createPortal(<ProjectDialog {...props} />, document.body);
}

function ProjectDialog({
  language, initialTab = "local", localOnly, remoteHosts, initialHostId,
  onPickLocalFolder, onListRemoteDirectory, onSelectRemoteFolder, onAddHost, onClose, onSkip,
}: CreateProjectModalProps): React.JSX.Element {
  const zh = language === "zh-CN";
  const title = zh ? "创建项目" : "Create project";
  const [selectedTab, setTab] = useState(initialTab);
  const tab = localOnly ? "local" : selectedTab;
  const tabs = localOnly ? ["local"] as const : ["local", "remote"] as const;
  const [selectedHostId, setSelectedHostId] = useState(() =>
    remoteHosts.find(({ host }) => host.id === initialHostId)?.host.id ?? remoteHosts[0]?.host.id,
  );
  const selectedHost = remoteHosts.find(({ host }) => host.id === selectedHostId) ?? remoteHosts[0];

  const dialog = useRef<HTMLDivElement>(null);
  const initialTabButton = useRef<HTMLButtonElement>(null);
  useFocusScope(dialog, { kind: "modal", initialFocus: initialTabButton, onEscape: onClose });

  const addHost = (
    <button
      type="button"
      className={selectedHost ? "create-project-modal__host-chip" : "create-project-modal__add-btn"}
      disabled={!onAddHost}
      onClick={() => { onClose(); onAddHost?.(); }}
    >
      <PlusIcon size={15} /><span>{zh ? "添加新主机…" : "Add host…"}</span>
    </button>
  );

  return (
    <div className="create-project-backdrop" onMouseDown={(event) => {
      if (event.target === event.currentTarget) onClose();
    }}>
      <div ref={dialog} className="create-project-modal" role="dialog" aria-modal="true" aria-label={title}>
        <div className="create-project-modal__head">
          <h2 className="create-project-modal__title">{title}</h2>
          <button type="button" className="create-project-modal__close" aria-label={zh ? "关闭" : "Close"} onClick={onClose}>
            <CloseIcon size={16} />
          </button>
        </div>
        <div className="create-project-modal__segment" role="tablist">
          {tabs.map((value) => (
            <button
              key={value}
              type="button"
              role="tab"
              aria-selected={tab === value}
              ref={tab === value ? initialTabButton : undefined}
              className={`create-project-modal__tab${tab === value ? " create-project-modal__tab--active" : ""}`}
              onClick={() => setTab(value)}
            >
              {value === "local" ? <LaptopIcon size={15} /> : <ServerIcon size={15} />}
              <span>{value === "local" ? (zh ? "此计算机" : "This computer") : (zh ? "远程" : "Remote")}</span>
            </button>
          ))}
        </div>

        {tab === "local" ? (
          <LocalFolderPicker zh={zh} onPickLocalFolder={onPickLocalFolder} onClose={onClose} />
        ) : !selectedHost ? (
          <>
            <div className="create-project-modal__section-label">{zh ? "选择远程主机" : "Select remote host"}</div>
            <div className="new-session__menu-note">
              {zh ? "还没有已连接的远程主机，先添加一台即可浏览远程目录。" : "No remote hosts configured yet. Add a host to browse remote directories."}
            </div>
            {addHost}
          </>
        ) : (
          <>
            <div className="create-project-modal__section-label">{zh ? "选择远程主机与目录" : "Select remote host & folder"}</div>
            <div className="create-project-modal__hosts">
              {remoteHosts.map(({ host }) => {
                const active = selectedHost.host.id === host.id;
                return (
                  <button
                    key={host.id}
                    type="button"
                    aria-pressed={active}
                    className={`create-project-modal__host-chip${active ? " create-project-modal__host-chip--active" : ""}`}
                    onClick={() => setSelectedHostId(host.id)}
                  >
                    <ServerIcon size={14} /><span title={host.displayName}>{host.displayName}</span>
                  </button>
                );
              })}
              {onAddHost && addHost}
            </div>
            <RemoteDirectoryBrowser
              key={selectedHost.host.id}
              zh={zh}
              host={selectedHost.host}
              onListRemoteDirectory={onListRemoteDirectory}
              onChoose={(path) => { onSelectRemoteFolder(selectedHost.host, path); onClose(); }}
            />
          </>
        )}

        <div className="create-project-modal__footer">
          <button type="button" className="create-project-modal__skip" onClick={() => (onSkip ? onSkip() : onClose())}>
            {zh ? "跳过" : "Skip"}
          </button>
        </div>
      </div>
    </div>
  );
}

function LocalFolderPicker({ zh, onPickLocalFolder, onClose }: Pick<CreateProjectModalProps, "onPickLocalFolder" | "onClose"> & {
  zh: boolean;
}): React.JSX.Element {
  const [picking, setPicking] = useState(false);
  const [error, setError] = useState("");
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const pick = async (): Promise<void> => {
    setPicking(true);
    setError("");
    try {
      const picked = await onPickLocalFolder();
      if (mounted.current && picked === true) onClose();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setPicking(false);
    }
  };

  return (
    <>
      <div className="create-project-modal__section-label">{zh ? "选择文件夹" : "Select folder"}</div>
      <button type="button" className="create-project-modal__add-btn" disabled={picking} onClick={pick}>
        <PlusIcon size={15} />
        <span>{picking ? (zh ? "正在选择…" : "Selecting…") : (zh ? "添加文件夹" : "Add folder")}</span>
      </button>
      {error && <div className="fast-composer-error" role="alert">{error}</div>}
    </>
  );
}

function directoryErrorDetail(reason: unknown): string {
  const message = reason instanceof Error ? reason.message : String(reason);
  return message.replace(/^Error invoking remote method ['"][^'"]+['"]:\s*/iu, "")
    .replace(/^(?:\w*Error:\s*)+/u, "").split(/[\r\n]/u, 1)[0].trim();
}

function RemoteDirectoryBrowser({ zh, host, onListRemoteDirectory, onChoose }: {
  zh: boolean;
  host: HostRecord;
  onListRemoteDirectory: CreateProjectModalProps["onListRemoteDirectory"];
  onChoose(path: string): void;
}): React.JSX.Element {
  const pathLabel = zh ? "主机上的绝对路径" : "Absolute path on the host";
  const [typed, setTyped] = useState("");
  const [{ listing, error }, setResult] = useState<{
    listing?: RemoteDirectoryListing;
    error?: { path?: string; detail: string };
  }>({});
  const request = useRef(0);

  const load = async (path?: string): Promise<void> => {
    const current = ++request.current;
    const requestedPath = path ?? "";
    setResult({});
    setTyped(requestedPath);
    try {
      const next = path === undefined ? await onListRemoteDirectory(host.id) : await onListRemoteDirectory(host.id, path);
      if (current !== request.current) return;
      setResult({ listing: next });
      setTyped((value) => value === requestedPath ? next.path : value);
    } catch (reason) {
      if (current === request.current) setResult({ error: { path, detail: directoryErrorDetail(reason) } });
    }
  };

  // The host key remounts this browser. A fresh callback on a parent render should not reset the path.
  const loadHome = useEffectEvent(() => { void load(); });
  useEffect(() => {
    loadHome();
    return () => { request.current++; };
  }, []);

  const folders = listing?.entries.filter((entry) => entry.kind === "directory");
  return (
    <div className="new-session__browse">
      <form className="new-session__browse-path" onSubmit={(event) => {
        event.preventDefault();
        event.stopPropagation();
        const path = typed.trim();
        if (path.startsWith("/")) void load(path);
      }}>
        <button
          type="button"
          className="new-session__icon-button"
          aria-label={zh ? "上一级" : "Up"}
          disabled={!listing?.parentPath}
          onClick={() => void load(listing?.parentPath)}
        >
          <ArrowUpIcon size={14} />
        </button>
        <input aria-label={pathLabel} placeholder={pathLabel} value={typed} onChange={(event) => setTyped(event.target.value)} />
        <button type="submit" className="new-session__small-button" disabled={!typed.trim().startsWith("/")}>{zh ? "前往" : "Go"}</button>
      </form>
      <div className="new-session__browse-list">
        {error !== undefined ? (
          <div className="create-project-modal__browse-error" role="alert">
            <strong>{zh ? `无法读取「${host.displayName}」上的目录` : `Could not list folders on ${host.displayName}`}</strong>
            <span>{zh ? "请检查 SSH 连接和目录权限后重试，或选择其他主机。" : "Check the SSH connection and folder permissions, then retry or choose another host."}</span>
            {error.detail && <details><summary>{zh ? "错误详情" : "Error details"}</summary>{error.detail}</details>}
            <button type="button" className="new-session__small-button" onClick={() => void load(error.path)}>
              {zh ? "重试" : "Retry"}
            </button>
          </div>
        ) : !folders ? (
          <div className="new-session__menu-note" role="status">{zh ? "正在读取…" : "Loading…"}</div>
        ) : folders.length === 0 ? (
          <div className="new-session__menu-note">{zh ? "没有子目录" : "No subfolders"}</div>
        ) : folders.map((entry) => (
          <button key={entry.path} type="button" className="new-session__item" onClick={() => void load(entry.path)}>
            <FolderIcon size={14} /><span className="new-session__item-label">{entry.name}</span>
          </button>
        ))}
      </div>
      <div className="new-session__browse-actions">
        <button
          type="button"
          className="new-session__small-button new-session__small-button--primary"
          disabled={!listing || typed !== listing.path}
          onClick={() => { if (listing) onChoose(listing.path); }}
        >
          {zh ? "选这个目录" : "Choose this folder"}
        </button>
      </div>
    </div>
  );
}
