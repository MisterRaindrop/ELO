import { useEffect, useRef, useState } from "react";
import { useFocusScope } from "../focus-scope";
import type { Language } from "../../../shared/contracts";
import type { WorktreeDetails } from "../../../shared/worktrees";
import { worktreeLabel, type SidebarWorktreeView } from "./worktree-groups";
import "../ui-kit/tokens.css";
import "./worktrees.css";
import "../forms/dialogs.css";

const copy = {
  "zh-CN": {
    detailsTitle: "编辑工作树详情",
    titleLabel: "显示名称（别名）",
    titlePlaceholder: (fallback: string) => `留空则显示「${fallback}」`,
    notesLabel: "备注 / 说明",
    notesPlaceholder: "记录这个工作树的任务背景、PR 链接或待办事项…",
    repoSettings: "仓库 Worktree 设置…",
    cancel: "取消",
    save: "保存",
    parentTitle: "选择父工作树",
    parentHint: "将此工作树归为所选父工作树的子项，在侧栏以树形缩进显示。",
    noParent: "无父级（顶层显示）",
    noEligible: "当前仓库没有可设为父级的其他工作树。",
    confirm: "确定",
    groupTitle: "新建项目组",
    groupNameLabel: "项目组名称",
    groupPlaceholder: "例如：核心重构、客户端发布…",
    create: "创建并加入",
  },
  en: {
    detailsTitle: "Edit Worktree Details",
    titleLabel: "Display Title (Alias)",
    titlePlaceholder: (fallback: string) => `Leave empty to show “${fallback}”`,
    notesLabel: "Notes / Description",
    notesPlaceholder: "Record task context, PR link, or follow-up notes…",
    repoSettings: "Repository Worktree Settings…",
    cancel: "Cancel",
    save: "Save",
    parentTitle: "Choose Parent Worktree",
    parentHint: "Nest this worktree underneath the chosen parent in the sidebar tree.",
    noParent: "No parent (top-level)",
    noEligible: "No other eligible worktrees in this repository.",
    confirm: "Apply",
    groupTitle: "New Project Group",
    groupNameLabel: "Group Name",
    groupPlaceholder: "e.g. Core Refactor, Release…",
    create: "Create & Add",
  },
} as const;

export function WorktreeDetailsDialog({
  language,
  worktree,
  onSave,
  onOpenRepoSettings,
  onClose,
}: {
  language: Language;
  worktree: SidebarWorktreeView;
  onSave(details: WorktreeDetails): void;
  onOpenRepoSettings(): void;
  onClose(): void;
}): React.JSX.Element {
  const t = copy[language];
  const fallback = worktreeLabel(worktree.entry);
  const [title, setTitle] = useState(worktree.details?.title ?? "");
  const [notes, setNotes] = useState(worktree.details?.notes ?? "");
  const inputRef = useRef<HTMLInputElement>(null);

  const dialog = useRef<HTMLElement>(null);
  useFocusScope(dialog, { kind: "modal", initialFocus: inputRef, onEscape: onClose });
  useEffect(() => {
    inputRef.current?.select();
  }, []);

  const submit = (): void => {
    onSave({
      ...(title.trim() ? { title: title.trim() } : {}),
      ...(notes.trim() ? { notes: notes.trim() } : {}),
    });
    onClose();
  };

  return (
    <div className="wtd-backdrop dialog-uk-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
      <section
        ref={dialog}
        className="wtd-dialog dialog-uk"
        role="dialog"
        aria-modal="true"
        aria-labelledby="wtd-details-title"
        onKeyDown={(event) => {
          if (event.metaKey || event.ctrlKey) event.stopPropagation();
        }}
      >
        <h2 id="wtd-details-title">{t.detailsTitle}</h2>
        <p className="wtd-path">{worktree.entry.path}</p>
        <label className="wtd-field">
          <span>{t.titleLabel}</span>
          <input
            ref={inputRef}
            type="text"
            className="wtd-input"
            value={title}
            maxLength={120}
            placeholder={t.titlePlaceholder(fallback)}
            onChange={(event) => setTitle(event.currentTarget.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && !event.nativeEvent.isComposing && event.keyCode !== 229) {
                event.preventDefault();
                submit();
              }
            }}
          />
        </label>
        <label className="wtd-field">
          <span>{t.notesLabel}</span>
          <textarea
            value={notes}
            maxLength={2000}
            placeholder={t.notesPlaceholder}
            onChange={(event) => setNotes(event.currentTarget.value)}
          />
        </label>
        <footer className="wtd-footer wtd-footer--split">
          <button
            type="button"
            className="wtd-link-btn"
            onClick={() => {
              onClose();
              onOpenRepoSettings();
            }}
          >
            {t.repoSettings}
          </button>
          <span className="wtd-footer__right">
            <button type="button" onClick={onClose}>{t.cancel}</button>
            <button type="button" className="wtd-primary" onClick={submit}>{t.save}</button>
          </span>
        </footer>
      </section>
    </div>
  );
}

export function WorktreeParentPickerDialog({
  language,
  worktree,
  eligibleParents,
  onSelectParent,
  onClose,
}: {
  language: Language;
  worktree: SidebarWorktreeView;
  eligibleParents: readonly SidebarWorktreeView[];
  onSelectParent(parentKey: string | undefined): void;
  onClose(): void;
}): React.JSX.Element {
  const t = copy[language];
  const [selected, setSelected] = useState<string>(worktree.parentKey ?? "");
  const dialogRef = useRef<HTMLElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  useFocusScope(dialogRef, { kind: "modal", initialFocus: cancelRef, onEscape: onClose });

  return (
    <div className="wtd-backdrop dialog-uk-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
      <section
        ref={dialogRef}
        tabIndex={-1}
        className="wtd-dialog dialog-uk"
        role="dialog"
        aria-modal="true"
        aria-labelledby="wtd-parent-title"
        onKeyDown={(event) => {
          if (event.metaKey || event.ctrlKey) event.stopPropagation();
        }}
      >
        <h2 id="wtd-parent-title">{t.parentTitle}</h2>
        <p className="wtd-subtitle">{t.parentHint}</p>
        {eligibleParents.length === 0 ? (
          <p className="wtd-note">{t.noEligible}</p>
        ) : (
          <div className="wtd-picker-list" role="radiogroup" aria-label={t.parentTitle}>
            <label className={`wtd-picker-option${selected === "" ? " wtd-picker-option--active" : ""}`}>
              <input type="radio" name="wt-parent" value="" checked={selected === ""} onChange={() => setSelected("")} />
              <span>{t.noParent}</span>
            </label>
            {eligibleParents.map((candidate) => {
              const name = worktreeLabel(candidate.entry, candidate.details);
              return (
                <label key={candidate.key} className={`wtd-picker-option${selected === candidate.key ? " wtd-picker-option--active" : ""}`}>
                  <input type="radio" name="wt-parent" value={candidate.key} checked={selected === candidate.key} onChange={() => setSelected(candidate.key)} />
                  <span className="wtd-picker-option__name">{name}</span>
                  <span className="wtd-picker-option__path">{candidate.entry.branch ?? candidate.entry.path.split("/").filter(Boolean).at(-1)}</span>
                </label>
              );
            })}
          </div>
        )}
        <footer className="wtd-footer">
          <button type="button" ref={cancelRef} onClick={onClose}>{t.cancel}</button>
          <button
            type="button"
            className="wtd-primary"
            onClick={() => {
              onSelectParent(selected || undefined);
              onClose();
            }}
          >
            {t.confirm}
          </button>
        </footer>
      </section>
    </div>
  );
}

export function WorktreeProjectGroupDialog({
  language,
  defaultName,
  onCreate,
  onClose,
}: {
  language: Language;
  defaultName: string;
  onCreate(name: string): void;
  onClose(): void;
}): React.JSX.Element {
  const t = copy[language];
  const [name, setName] = useState(defaultName);
  const inputRef = useRef<HTMLInputElement>(null);

  const dialog = useRef<HTMLElement>(null);
  useFocusScope(dialog, { kind: "modal", initialFocus: inputRef, onEscape: onClose });
  useEffect(() => {
    inputRef.current?.select();
  }, []);

  const submit = (): void => {
    const trimmed = name.trim();
    if (!trimmed) return;
    onCreate(trimmed);
    onClose();
  };

  return (
    <div className="wtd-backdrop dialog-uk-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
      <section
        ref={dialog}
        className="wtd-dialog dialog-uk"
        role="dialog"
        aria-modal="true"
        aria-labelledby="wtd-group-title"
        onKeyDown={(event) => {
          if (event.metaKey || event.ctrlKey) event.stopPropagation();
        }}
      >
        <h2 id="wtd-group-title">{t.groupTitle}</h2>
        <label className="wtd-field">
          <span>{t.groupNameLabel}</span>
          <input
            ref={inputRef}
            type="text"
            className="wtd-input"
            value={name}
            maxLength={80}
            placeholder={t.groupPlaceholder}
            onChange={(event) => setName(event.currentTarget.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && !event.nativeEvent.isComposing && event.keyCode !== 229) {
                event.preventDefault();
                submit();
              }
            }}
          />
        </label>
        <footer className="wtd-footer">
          <button type="button" onClick={onClose}>{t.cancel}</button>
          <button type="button" className="wtd-primary" disabled={!name.trim()} onClick={submit}>{t.create}</button>
        </footer>
      </section>
    </div>
  );
}
