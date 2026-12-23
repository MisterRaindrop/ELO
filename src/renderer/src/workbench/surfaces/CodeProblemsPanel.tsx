import { useId, useMemo, useState } from "react";
import type { Language } from "../../../../shared/contracts";
import type { LspDiagnosticItem } from "../../../../shared/surface-workbench";

export interface CodeProblemsPanelProps {
  diagnostics: LspDiagnosticItem[];
  activeFilePath?: string;
  language: Language;
  onJump(item: LspDiagnosticItem): void;
  onAskAgentFix?(item: LspDiagnosticItem): void;
  onClose(): void;
}

const severityIcons = { error: "⊗", warning: "⚠", info: "ⓘ", hint: "◇" };
const severityLabels = { error: "错误", warning: "警告", info: "信息", hint: "提示" };

export function CodeProblemsPanel({ diagnostics, activeFilePath, language, onJump, onAskAgentFix, onClose }: CodeProblemsPanelProps) {
  const zh = language === "zh-CN";
  const [filter, setFilter] = useState<"all" | "file" | "error" | "warning">("all");
  const [collapsed, setCollapsed] = useState(false);
  const listId = useId();
  const groups = useMemo(() => {
    const files = new Map<string, LspDiagnosticItem[]>();
    for (const item of diagnostics) {
      if (filter === "file" && item.path !== activeFilePath && item.relativePath !== activeFilePath) continue;
      if ((filter === "error" || filter === "warning") && item.severity !== filter) continue;
      const group = files.get(item.path);
      if (group) group.push(item);
      else files.set(item.path, [item]);
    }
    return files;
  }, [diagnostics, activeFilePath, filter]);
  const title = zh ? "问题" : "Problems";
  return <section className="code-problems" aria-label={title}>
    <style>{`
      .code-problems { flex:none; min-width:0; border-top:1px solid var(--mac-separator-strong); color:var(--mac-text); background:var(--mac-panel); font:12px var(--mac-font); }
      .code-problems header,.code-problems nav,.code-problems__row { display:flex; align-items:center; gap:4px; }
      .code-problems header { padding:4px 8px; flex-wrap:wrap; }
      .code-problems button { background:transparent; border:0; color:inherit; font:inherit; border-radius:var(--mac-radius-xs); padding:3px 6px; }
      .code-problems button:hover { background:var(--mac-hover); }
      .code-problems nav button { color:var(--mac-secondary); font-size:11px; }
      .code-problems nav [aria-pressed=true] { color:var(--mac-accent-text); background:var(--mac-accent-soft); }
      .code-problems__list { max-height:min(28vh,240px); overflow:auto; padding:0 8px 6px; }
      .code-problems__list h4 { margin:4px 0 2px; padding:3px 6px; font-size:11px; color:var(--mac-secondary); overflow-wrap:anywhere; }
      .code-problems__row .code-problems__jump { display:flex; align-items:baseline; gap:7px; min-width:0; flex:1; text-align:left; }
      .code-problems__message { white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
      .code-problems__row small { color:var(--mac-tertiary); font:10px var(--mac-mono); flex:none; }
      .code-problems .code-problems__fix { opacity:0; color:var(--mac-blue-text); }
      .code-problems__row:hover .code-problems__fix,.code-problems__row:focus-within .code-problems__fix { opacity:1; }
      .code-problems__list p { color:var(--mac-secondary); padding:0 6px; }
    `}</style>
    <header>
      <button type="button" aria-expanded={!collapsed} aria-controls={listId} onClick={() => setCollapsed(!collapsed)}>
        <span aria-hidden="true">{collapsed ? "▸" : "▾"} </span><strong>{title}</strong> {diagnostics.length}
      </button>
      {!collapsed && <nav aria-label={zh ? "筛选问题" : "Filter problems"}>
        {([["all", zh ? "全部" : "All"], ["file", zh ? "仅当前文件" : "Current file"],
          ["error", zh ? "错误" : "Errors"], ["warning", zh ? "警告" : "Warnings"]] as const).map(([value, label]) =>
          <button key={value} type="button" aria-pressed={filter === value} onClick={() => setFilter(value)}>{label}</button>)}
      </nav>}
      <button type="button" style={{ marginLeft: "auto" }} aria-label={zh ? "关闭问题面板" : "Close Problems"} title={zh ? "关闭问题面板" : "Close Problems"} onClick={onClose}>×</button>
    </header>
    {!collapsed && <div id={listId} className="code-problems__list">
      {Array.from(groups, ([path, items]) => <div key={path}>
        <h4 title={path}>{items[0].relativePath || path}</h4>
        {items.map((item, index) => <div className="code-problems__row" key={index}>
          <button type="button" className="code-problems__jump" onClick={() => onJump(item)} title={item.message}>
            <span aria-label={zh ? severityLabels[item.severity] : item.severity}
              style={{ color: item.severity === "error" ? "var(--mac-danger-text)" : item.severity === "warning" ? "var(--mac-orange-text)" : "var(--mac-blue-text)" }}>{severityIcons[item.severity]}</span>
            <span className="code-problems__message">{item.message}</span><small>{item.startLine}:{item.startColumn}</small>
            {(item.source || item.code) && <small>{[item.source, item.code].filter(Boolean).join(" · ")}</small>}
          </button>
          {onAskAgentFix && <button type="button" className="code-problems__fix" onClick={() => onAskAgentFix(item)}>{zh ? "交给 Agent 修复" : "Fix with Agent"}</button>}
        </div>)}
      </div>)}
      {!groups.size && <p>{zh ? "没有符合条件的问题" : "No matching problems"}</p>}
    </div>}
  </section>;
}
