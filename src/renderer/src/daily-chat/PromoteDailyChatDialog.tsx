import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { agentPermissions, isStructuredChatAgentId, structuredChatAgentIds, terminalAgentIds, terminalAgentLabel, type TerminalAgentId } from "../../../shared/agent-catalog";
import type { Language, NewSessionPermission, SidebarProjectDirectory } from "../../../shared/contracts";
import {
  DAILY_CHAT_HANDOFF_MAX_CHARS_CHAT, DAILY_CHAT_HANDOFF_MAX_CHARS_TERMINAL,
  type DailyChatPromotedTarget, type DailyChatPromoteExecuteRequest, type DailyChatPromoteExecuteResponse,
  type DailyChatPromotePreviewRequest, type DailyChatPromotePreviewResponse,
} from "../../../shared/daily-chat";
import { CloseIcon } from "../shell/icons";
import { dailyChatError, dailyChatOverlaySkin } from "./use-daily-chats";
import "./daily-chat.css";

const copy = {
  "zh-CN": {
    title: "转入项目工作区", configure: "配置目标", review: "确认交接", host: "目标主机", noHost: "没有可用主机",
    directory: "项目目录", path: "选择项目目录或输入路径", worktree: "新建 Git Worktree", mode: "打开形态",
    workspace: "项目内结构化 Chat", terminal: "终端会话", agent: "目标 Agent", permission: "目标权限",
    permissions: { default: "使用 Agent 默认权限", "read-only": "只读", auto: "自动审批", full: "完全访问" },
    textOnly: "跨主机仅支持文本交接", preview: "预览交接内容", loading: "正在生成预览…",
    handoff: "交接内容", truncated: "交接内容已截断，请确认保留的信息。", files: "复制临时目录中的文件",
    back: "返回", close: "关闭", execute: "确认转入", executing: "正在转入…", retry: "重试交接",
    sendingFailed: "目标会话已创建，交接消息发送失败。",
  },
  en: {
    title: "Move to project workspace", configure: "Choose a destination", review: "Review handoff", host: "Destination host", noHost: "No hosts available",
    directory: "Project directory", path: "Select a project or enter a path", worktree: "Create Git worktree", mode: "Open as",
    workspace: "Structured project chat", terminal: "Terminal session", agent: "Destination Agent", permission: "Destination permissions",
    permissions: { default: "Use Agent defaults", "read-only": "Read only", auto: "Automatic approval", full: "Full access" },
    textOnly: "SSH destinations support text handoffs only.", preview: "Preview handoff", loading: "Generating preview…",
    handoff: "Handoff text", truncated: "The handoff was truncated. Review the remaining text.", files: "Copy files from the scratch directory",
    back: "Back", close: "Close", execute: "Confirm handoff", executing: "Moving…", retry: "Retry handoff",
    sendingFailed: "The destination session was created, but the handoff message could not be sent.",
  },
};

export interface DailyChatPromoteHost {
  id: string;
  label: string;
  isLocal: boolean;
}

export interface PromoteDailyChatDialogProps {
  language: Language;
  chatId: string;
  hosts: readonly DailyChatPromoteHost[];
  projects: readonly SidebarProjectDirectory[];
  onPreview(request: DailyChatPromotePreviewRequest): Promise<DailyChatPromotePreviewResponse>;
  onExecute(request: DailyChatPromoteExecuteRequest): Promise<DailyChatPromoteExecuteResponse>;
  onPromoted(target: DailyChatPromotedTarget): void;
  onClose(): void;
}

interface Review {
  request: DailyChatPromotePreviewRequest;
  result: DailyChatPromotePreviewResponse;
  targetPermission: NewSessionPermission;
  remote: boolean;
  hostLabel: string;
}

function defaultPermission(agent: TerminalAgentId): NewSessionPermission {
  return agentPermissions(agent).includes("read-only") ? "read-only" : "default";
}

export function PromoteDailyChatDialog({
  chatId, language, hosts, projects, onPreview, onExecute, onPromoted, onClose,
}: PromoteDailyChatDialogProps): React.JSX.Element {
  const t = copy[language];
  const titleId = useId();
  const directoriesId = useId();
  const dialog = useRef<HTMLDivElement>(null);
  const hostField = useRef<HTMLSelectElement>(null);
  const handoffField = useRef<HTMLTextAreaElement>(null);
  const mounted = useRef(false);
  const inFlight = useRef(false);
  const [hostId, setHostId] = useState(() => (hosts.find((host) => host.isLocal) ?? hosts[0])?.id ?? "");
  const [skin] = useState(() => dailyChatOverlaySkin(document.activeElement));
  const [directories, setDirectories] = useState<Record<string, string>>({});
  const [createWorktree, setCreateWorktree] = useState(false);
  const [targetMode, setTargetMode] = useState<DailyChatPromotePreviewRequest["targetMode"]>("workspace-chat");
  const [targetAgent, setTargetAgent] = useState<TerminalAgentId>("codex");
  const [targetPermission, setTargetPermission] = useState<NewSessionPermission>(() => defaultPermission("codex"));
  const [review, setReview] = useState<Review>();
  const [handoffText, setHandoffText] = useState("");
  const [selectedFiles, setSelectedFiles] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [sendFailed, setSendFailed] = useState(false);

  const host = hosts.find((candidate) => candidate.id === hostId) ?? hosts.find((candidate) => candidate.isLocal) ?? hosts[0];
  const projectPaths = [...new Set(projects.flatMap((project) => project.hostId === host?.id ? [project.path] : []))];
  const directory = host ? directories[host.id] ?? "" : "";
  const limit = review?.request.targetMode === "terminal" ? DAILY_CHAT_HANDOFF_MAX_CHARS_TERMINAL : DAILY_CHAT_HANDOFF_MAX_CHARS_CHAT;
  const files = review && !review.remote && review.result.canCopyScratchFiles ? review.result.scratchFiles : [];

  useLayoutEffect(() => {
    mounted.current = true;
    const opener = document.activeElement;
    return () => {
      mounted.current = false;
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus();
    };
  }, []);

  useLayoutEffect(() => {
    (review ? handoffField.current : hostField.current)?.focus();
  }, [review]);

  useEffect(() => {
    const handleKey = (event: KeyboardEvent): void => {
      if (event.defaultPrevented || event.isComposing) return;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        onClose();
      } else if (event.key === "Tab") {
        const focusable = [...dialog.current?.querySelectorAll<HTMLElement>(
          "button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled)",
        ) ?? []];
        const first = focusable[0];
        const last = focusable.at(-1);
        if (event.shiftKey && (document.activeElement === first || !dialog.current?.contains(document.activeElement))) {
          event.preventDefault();
          last?.focus();
        } else if (!event.shiftKey && (document.activeElement === last || !dialog.current?.contains(document.activeElement))) {
          event.preventDefault();
          first?.focus();
        }
      }
    };
    document.addEventListener("keydown", handleKey);
    return () => document.removeEventListener("keydown", handleKey);
  }, [onClose]);

  const changeAgent = (agent: TerminalAgentId): void => {
    setTargetAgent(agent);
    setTargetPermission(defaultPermission(agent));
  };
  const run = async (action: () => Promise<void>): Promise<void> => {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setError("");
    try {
      await action();
    } catch (reason) {
      if (mounted.current) setError(dailyChatError(reason));
    } finally {
      inFlight.current = false;
      if (mounted.current) setBusy(false);
    }
  };
  const preview = (): void => {
    if (!host || !directory.trim()) return;
    const target = { chatId, hostId: host.id, directory: directory.trim(), createWorktree };
    const request: DailyChatPromotePreviewRequest = targetMode === "terminal"
      ? { ...target, targetMode, targetAgent }
      : { ...target, targetMode, targetAgent: isStructuredChatAgentId(targetAgent) ? targetAgent : "codex" };
    void run(async () => {
      const result = await onPreview(request);
      if (!mounted.current) return;
      setSelectedFiles([]);
      setSendFailed(false);
      setHandoffText(result.handoffText);
      setReview({ request, result, targetPermission, remote: !host.isLocal, hostLabel: host.label });
    });
  };
  const execute = (): void => {
    if (!review || !handoffText.trim() || handoffText.length > limit) return;
    void run(async () => {
      const result = await onExecute({
        ...review.request,
        targetPermission: review.targetPermission,
        handoffText,
        ...(selectedFiles.length ? { copyScratchFiles: selectedFiles } : {}),
      });
      if (!mounted.current) return;
      if (result.handoffSent) {
        onPromoted(result.target);
        onClose();
      } else {
        setSendFailed(true);
        setError([t.sendingFailed, result.sendError].filter(Boolean).join(" "));
      }
    });
  };

  return createPortal(
    <div className="daily-chat-promote__backdrop" style={skin} onClick={(event) => { if (event.target === event.currentTarget) onClose(); }}>
      <div className="daily-chat-promote" role="dialog" aria-modal="true" aria-labelledby={titleId} ref={dialog}>
        <header>
          <div><h2 id={titleId}>{t.title}</h2><p>{review ? t.review : t.configure}</p></div>
          <button type="button" className="daily-chat-button" aria-label={t.close} onClick={onClose}><CloseIcon size={16} /></button>
        </header>
        <form onSubmit={(event) => { event.preventDefault(); if (review) execute(); else preview(); }}>
          <div className="daily-chat-promote__body">
            {review ? (
              <>
                <dl className="daily-chat-promote__destination">
                  <div><dt>{t.host}</dt><dd>{review.hostLabel}</dd></div>
                  <div><dt>{t.directory}</dt><dd>{review.request.directory}</dd></div>
                  <div><dt>{t.permission}</dt><dd>{t.permissions[review.targetPermission]}</dd></div>
                </dl>
                <label>{t.handoff}<textarea ref={handoffField} value={handoffText} maxLength={limit} rows={9} disabled={busy}
                  onChange={(event) => setHandoffText(event.target.value)} /></label>
                {review.result.truncated ? <p className="daily-chat-promote__note">{t.truncated}</p> : null}
                {review.remote ? <p className="daily-chat-promote__note">{t.textOnly}</p> : null}
                {files.length ? (
                  <fieldset className="daily-chat-promote__files" disabled={busy}>
                    <legend>{t.files}</legend>
                    {files.map(({ relativePath, sizeBytes }) => (
                      <label key={relativePath}>
                        <input type="checkbox" checked={selectedFiles.includes(relativePath)} onChange={(event) => {
                          const checked = event.target.checked;
                          setSelectedFiles((current) => checked ? [...current, relativePath] : current.filter((path) => path !== relativePath));
                        }} />
                        <span>{relativePath}</span><small>{new Intl.NumberFormat(language, { style: "unit", unit: "byte" }).format(sizeBytes)}</small>
                      </label>
                    ))}
                  </fieldset>
                ) : null}
              </>
            ) : (
              <fieldset className="daily-chat-promote__form" disabled={busy}>
                <label>{t.host}<select ref={hostField} value={host?.id ?? ""} onChange={(event) => setHostId(event.target.value)}>
                  {!hosts.length ? <option value="">{t.noHost}</option> : null}
                  {hosts.map((candidate) => <option key={candidate.id} value={candidate.id}>{candidate.label}</option>)}
                </select></label>
                <label>{t.directory}<input list={directoriesId} value={directory} placeholder={t.path} onChange={(event) => {
                  const path = event.target.value;
                  if (host) setDirectories((current) => ({ ...current, [host.id]: path }));
                }} /></label>
                <datalist id={directoriesId}>{projectPaths.map((path) => <option key={path} value={path} />)}</datalist>
                <label>{t.mode}<select value={targetMode} onChange={(event) => {
                  const mode = event.target.value as typeof targetMode;
                  if (mode === "workspace-chat" && !isStructuredChatAgentId(targetAgent)) changeAgent("codex");
                  setTargetMode(mode);
                }}>
                  <option value="workspace-chat">{t.workspace}</option><option value="terminal">{t.terminal}</option>
                </select></label>
                <label>{t.agent}<select value={targetAgent} onChange={(event) => changeAgent(event.target.value as TerminalAgentId)}>
                  {(targetMode === "terminal" ? terminalAgentIds : structuredChatAgentIds).map((agent) => (
                    <option key={agent} value={agent}>{terminalAgentLabel(agent)}</option>
                  ))}
                </select></label>
                <label>{t.permission}<select value={targetPermission} onChange={(event) => setTargetPermission(event.target.value as NewSessionPermission)}>
                  {agentPermissions(targetAgent).map((permission) => <option key={permission} value={permission}>{t.permissions[permission]}</option>)}
                </select></label>
                <label className="daily-chat-promote__check">
                  <input type="checkbox" checked={createWorktree} onChange={(event) => setCreateWorktree(event.target.checked)} />{t.worktree}
                </label>
                {host && !host.isLocal ? <p className="daily-chat-promote__note">{t.textOnly}</p> : null}
              </fieldset>
            )}
            {error ? <p className="daily-chat__error" role="alert">{error}</p> : null}
          </div>
          <footer>
            {review ? <button type="button" className="daily-chat-button" disabled={busy} onClick={() => { setError(""); setReview(undefined); }}>{t.back}</button> : null}
            <button type="submit" className="daily-chat-button daily-chat-button--primary" disabled={busy
              || (review ? !handoffText.trim() || handoffText.length > limit : !host || !directory.trim())}>
              {review ? busy ? t.executing : sendFailed ? t.retry : t.execute : busy ? t.loading : t.preview}
            </button>
          </footer>
        </form>
      </div>
    </div>,
    document.body,
  );
}
