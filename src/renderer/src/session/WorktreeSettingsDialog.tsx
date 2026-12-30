// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
//
// A repository's worktree settings, after Orca's Settings → Repository (Worktree Shared Paths and
// the setup script): kept as Moshi's own settings for the repository on that host, never written
// into the repository. `.worktreeinclude` (files copied into each new worktree) stays in the
// repository, as before.
import { useEffect, useRef, useState } from "react";
import { useFocusScope } from "../focus-scope";
import type { Language } from "../../../shared/contracts";
import { normalizeSharedDirectory, worktreeChannels, type WorktreeLaunchMode, type WorktreeRepoSettings, type WorktreeSettingsSaveResult } from "../../../shared/worktrees";
import type { WorktreeInvoke } from "./useWorktreeOverviews";
import "./worktrees.css";

const copy = {
  "zh-CN": {
    title: (name: string) => `「${name}」的 worktree 设置`,
    subtitle: "只影响以后在这个仓库里新建的会话与 worktree，已有的不变。",
    launchMode: "启动方式",
    launchModeHint: "在这个项目里新建会话时，默认是创建新 worktree，还是直接在当前目录启动。",
    launchInherit: (globalWorktree: boolean) => `跟随全局设置（当前：${globalWorktree ? "通过 Worktree 启动" : "当前目录启动"}）`,
    launchWorktree: "通过 Worktree 启动",
    launchDirect: "不通过 Worktree 启动（当前目录）",
    shared: "共享目录",
    sharedHint: "每行一个，写相对仓库根目录的路径（如 node_modules、.venv）。留空时，若启用下方自动共享，会自动共享主 checkout 中已有且被 git 忽略的 node_modules。macOS 上和 worktree 在同一个 APFS 卷时用 APFS 克隆（各自独立，几乎不占空间），否则用符号链接（所有 worktree 共用一份；git 的忽略规则盖不住这个链接时，会在仓库的 .git/info/exclude 里加一行，免得它被当成未跟踪文件）。",
    autoShareDefaults: "留空时自动共享主 checkout 已有的 node_modules",
    invalid: (lines: string) => `这些行不是仓库里的相对路径，不会保存：${lines}`,
    setup: "设置脚本",
    setupHint: "新 worktree 建好后，先在它的终端里用 bash 运行这个脚本（出错即停），成功后才启动 Agent 或第一条命令。可用环境变量 MOSHI_ROOT_PATH（主 checkout）、MOSHI_WORKTREE_PATH、MOSHI_WORKSPACE_NAME。",
    setupPlaceholder: "pnpm install",
    include: "要复制（而不是共享）的被忽略文件，比如 .env，照旧写在仓库根目录的 .worktreeinclude 里。",
    unconfirmed: "这台主机的地址、端口或用户名在这些设置保存之后改过：它们是为原来那台机器保存的。确认无误后点「保存」，新 worktree 才会用它们。",
    confirm: "确认并保存",
    machineChanged: "打开这个窗口之后，这台主机连到的机器变了，刚才没有保存。下面是现在这台机器上的设置，确认无误后再保存。",
    loading: "正在读取…",
    cancel: "取消",
    save: "保存",
    saving: "正在保存…",
    failed: "没能保存",
    loadFailed: "没能读取设置",
  },
  en: {
    title: (name: string) => `Worktree settings for “${name}”`,
    subtitle: "Applies to new sessions and worktrees made in this repository from now on; existing ones stay as they are.",
    launchMode: "Launch mode",
    launchModeHint: "Whether new sessions in this project default to a new worktree or start directly in the current directory.",
    launchInherit: (globalWorktree: boolean) => `Follow global setting (currently: ${globalWorktree ? "Start in a worktree" : "Current directory"})`,
    launchWorktree: "Start in a worktree",
    launchDirect: "Do not use a worktree (current directory)",
    shared: "Shared directories",
    sharedHint: "One per line, relative to the repository root (node_modules, .venv). When left empty and auto-sharing is enabled below, existing gitignored node_modules in the main checkout is shared automatically. On a Mac, on the same APFS volume as the worktree, they are APFS clones (independent, almost no space); otherwise symlinks (one copy for every worktree; when git's ignore rules do not cover the link, a line goes into the repository's .git/info/exclude so it never shows as an untracked file).",
    autoShareDefaults: "Automatically share existing node_modules from the main checkout when empty",
    invalid: (lines: string) => `These lines are not paths inside the repository and are not saved: ${lines}`,
    setup: "Setup script",
    setupHint: "Runs with bash in each new worktree's terminal first (stopping at the first error); the Agent or first command starts only once it succeeded. MOSHI_ROOT_PATH (the main checkout), MOSHI_WORKTREE_PATH and MOSHI_WORKSPACE_NAME are set.",
    setupPlaceholder: "pnpm install",
    include: "Ignored files to copy rather than share, like .env, still go in .worktreeinclude at the repository root.",
    unconfirmed: "This host's address, port or user changed after these settings were saved: they were saved for the machine it reached then. New worktrees use them only once you check them and press Save.",
    confirm: "Confirm and save",
    machineChanged: "The machine this host reaches changed after this window opened, so nothing was saved. Below are the settings as they stand for the machine it reaches now; check them, then save.",
    loading: "Loading…",
    cancel: "Cancel",
    save: "Save",
    saving: "Saving…",
    failed: "Could not save",
    loadFailed: "Could not read the settings",
  },
} as const;

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error)).replace(/^Error invoking remote method '[^']+': (?:Error: )?/u, "");

export function WorktreeSettingsDialog({ language, hostId, repo, name, invoke, globalWorktreeMode = false, onSaved, onClose }: {
  language: Language;
  hostId: string;
  /** The repository's main checkout. */
  repo: string;
  name: string;
  invoke: WorktreeInvoke;
  /** Global setting: whether new sessions default to starting in a worktree. */
  globalWorktreeMode?: boolean;
  /** Called with the saved settings so callers can refresh their cache immediately. */
  onSaved?(settings: WorktreeRepoSettings): void;
  onClose(): void;
}): React.JSX.Element {
  const t = copy[language];
  const [launchMode, setLaunchMode] = useState<WorktreeLaunchMode>("inherit");
  const [shared, setShared] = useState("");
  const [autoShareDefaults, setAutoShareDefaults] = useState(true);
  const [script, setScript] = useState("");
  const [state, setState] = useState<"loading" | "ready" | "saving">("loading");
  const [unconfirmed, setUnconfirmed] = useState(false);
  const [changed, setChanged] = useState(false);
  // The machine the settings were read for: the save names it, so it cannot land on another one.
  const machine = useRef<string | undefined>(undefined);
  const [error, setError] = useState("");
  const dialog = useRef<HTMLElement>(null);

  useEffect(() => {
    let active = true;
    void invoke<WorktreeRepoSettings>(worktreeChannels.settingsGet, { hostId, repo }).then((settings) => {
      if (!active) return;
      setLaunchMode(settings?.launchMode ?? "inherit");
      setShared((settings?.sharedDirectories ?? []).join("\n"));
      setAutoShareDefaults(settings?.disableAutoSharedDefaults !== true);
      setScript(settings?.setupScript ?? "");
      setUnconfirmed(settings?.needsConfirmation === true);
      machine.current = settings?.machine;
      setState("ready");
    }, (reason: unknown) => {
      if (!active) return;
      setError(`${t.loadFailed}：${errorText(reason)}`);
      setState("ready");
    });
    return () => { active = false; };
    // Read once per repository.
  }, [hostId, repo, invoke]);

  const lines = shared.split("\n").map((line) => line.trim()).filter(Boolean);
  const invalid = lines.filter((line) => !normalizeSharedDirectory(line));

  const save = (): void => {
    setState("saving");
    setError("");
    void invoke<WorktreeSettingsSaveResult>(worktreeChannels.settingsSave, {
      hostId,
      repo,
      machine: machine.current,
      sharedDirectories: lines,
      ...(!autoShareDefaults ? { disableAutoSharedDefaults: true as const } : {}),
      setupScript: script,
      ...(launchMode !== "inherit" ? { launchMode } : {}),
    }).then(
      (result) => {
        if (result?.ok !== false) {
          if (result?.settings) onSaved?.(result.settings);
          onClose();
          return;
        }
        // The host was edited meanwhile: show what stands for the machine it reaches now.
        setLaunchMode(result.settings.launchMode ?? "inherit");
        setShared(result.settings.sharedDirectories.join("\n"));
        setAutoShareDefaults(result.settings.disableAutoSharedDefaults !== true);
        setScript(result.settings.setupScript ?? "");
        setUnconfirmed(result.settings.needsConfirmation === true);
        machine.current = result.settings.machine;
        setChanged(true);
        setState("ready");
      },
      (reason: unknown) => {
        setError(`${t.failed}：${errorText(reason)}`);
        setState("ready");
      },
    );
  };
  const close = (): void => { if (state !== "saving") onClose(); };
  useFocusScope(dialog, { kind: "modal", onEscape: close });

  return (
    <div className="wtd-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) close(); }}>
      <section
        className="wtd-dialog wtd-dialog--settings"
        role="dialog"
        aria-modal="true"
        aria-labelledby="wts-title"
        tabIndex={-1}
        ref={dialog}
        onKeyDown={(event) => {
          if (event.metaKey || event.ctrlKey) {
            event.stopPropagation();
            if (event.key === "Enter" && state === "ready") {
              event.preventDefault();
              save();
            }
          }
        }}
      >
        <h2 id="wts-title">{t.title(name)}</h2>
        <p className="wtd-path">{repo}</p>
        <p className="wtd-subtitle">{t.subtitle}</p>
        {state === "loading" ? <p className="wtd-status" role="status">{t.loading}</p> : (
          <>
            {changed ? <p className="wtd-warning" role="alert">{t.machineChanged}</p> : unconfirmed ? <p className="wtd-warning" role="alert">{t.unconfirmed}</p> : null}
            <label className="wtd-field">
              <span>{t.launchMode}</span>
              <select
                value={launchMode}
                style={{
                  height: 30,
                  padding: "0 8px",
                  border: "1px solid var(--mac-field-border)",
                  borderRadius: "var(--mac-radius-sm)",
                  color: "var(--mac-text)",
                  background: "var(--mac-window)",
                  font: "inherit",
                }}
                onChange={(event) => setLaunchMode(event.target.value as WorktreeLaunchMode)}
              >
                <option value="inherit">{t.launchInherit(globalWorktreeMode)}</option>
                <option value="worktree">{t.launchWorktree}</option>
                <option value="direct">{t.launchDirect}</option>
              </select>
              <small>{t.launchModeHint}</small>
            </label>
            <label className="wtd-field">
              <span>{t.shared}</span>
              <textarea rows={4} value={shared} spellCheck={false} placeholder="node_modules" onChange={(event) => setShared(event.target.value)} />
              <small>{t.sharedHint}</small>
              {invalid.length ? <small className="wtd-error">{t.invalid(invalid.join("、"))}</small> : null}
            </label>
            <label className="wtd-checkbox">
              <input
                type="checkbox"
                checked={autoShareDefaults}
                onChange={(event) => setAutoShareDefaults(event.target.checked)}
              />
              <span>{t.autoShareDefaults}</span>
            </label>
            <label className="wtd-field">
              <span>{t.setup}</span>
              <textarea rows={6} value={script} spellCheck={false} placeholder={t.setupPlaceholder} onChange={(event) => setScript(event.target.value)} />
              <small>{t.setupHint}</small>
            </label>
            <p className="wtd-note">{t.include}</p>
          </>
        )}
        {error ? <p className="wtd-error" role="alert">{error}</p> : null}
        <footer className="wtd-footer">
          <button type="button" onClick={close} disabled={state === "saving"}>{t.cancel}</button>
          <button type="button" className="wtd-primary" disabled={state !== "ready"} onClick={save}>{state === "saving" ? t.saving : unconfirmed || changed ? t.confirm : t.save}</button>
        </footer>
      </section>
    </div>
  );
}
