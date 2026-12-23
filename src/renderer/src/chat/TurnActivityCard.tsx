import { useMemo, useState } from "react";
import { ipcChannels, type Language } from "../../../shared/contracts";
import type { ChatTurnActivity, TurnFileEdit } from "../../../shared/chat-turn-activity";
import { ChatDiffView } from "./ChatDiffView";
import { useChatSettings } from "./chat-settings";

function open(url: string): void {
  void window.moshi?.invoke(ipcChannels.externalOpen, { url }).catch(() => undefined);
}

function PatchText({ edit }: { edit: TurnFileEdit }): React.JSX.Element | null {
  return <ChatDiffView diff={{ path: edit.path, patch: edit.patch }} />;
}

const ciState: Record<string, string> = {
  pass: "通过", success: "通过", fail: "失败", failed: "失败", failure: "失败", queued: "排队中", running: "运行中", in_progress: "运行中",
  pending: "等待中", waiting: "等待中", skipped: "已跳过", skipping: "已跳过", cancelled: "已取消", canceled: "已取消", cancel: "已取消",
  completed: "已完成", neutral: "中性", timed_out: "超时", action_required: "需要处理", created: "已创建", manual: "等待手动执行", blocked: "已阻塞", stale: "已过期",
};

export function TurnActivityCard({ rowId, activity, language }: { rowId: string; activity: ChatTurnActivity; language: Language }): React.JSX.Element | null {
  const settings = useChatSettings();
  const [expanded, setExpanded] = useState(false);
  const zh = language === "zh-CN";
  const files = useMemo(() => {
    const grouped = new Map<string, TurnFileEdit[]>();
    for (const edit of activity.edits) {
      const edits = grouped.get(edit.path);
      if (edits) edits.push(edit);
      else grouped.set(edit.path, [edit]);
    }
    return [...grouped];
  }, [activity.edits]);
  const diff = settings.showTurnDiffSummary && files.length > 0;
  const prs = settings.showOpenedPullRequests && activity.pullRequests.length > 0;
  const checks = settings.showCiResultLines && activity.checks.length > 0;
  if (!diff && !prs && !checks) return null;
  return <section className="chat-turn-activity" data-row={rowId} aria-label={zh ? "本轮活动" : "Turn activity"}>
    {diff && <div>
      <button className="chat-turn-activity__toggle" type="button" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
        <span aria-hidden="true">{expanded ? "▾" : "▸"}</span> {zh ? `审本轮 Diff · ${files.length} 个文件` : `Review turn diff · ${files.length} file${files.length === 1 ? "" : "s"}`}
        <span className="chat-turn-activity__stats" title={zh ? "工具编辑累计增删行数" : "Cumulative lines added and removed by tools"}>+{activity.edits.reduce((n, edit) => n + edit.added, 0)} / −{activity.edits.reduce((n, edit) => n + edit.removed, 0)}</span>
      </button>
      {expanded && <>
        <p>{zh ? "按工具完成的顺序显示每个文件的编辑。" : "Edits within each file are shown in the order the tools completed them."}</p>
        {files.map(([path, edits]) => <details className="chat-turn-activity__file" key={path} open={files.length === 1}>
          <summary>{path}{edits.length > 1 && <small> · {zh ? `${edits.length} 次编辑` : `${edits.length} edits`}</small>}</summary>
          {edits.map((edit, index) => <div key={index}>
            {edit.previousPath && <small>{edit.previousPath} → {edit.path}</small>}
            {edit.patch && <PatchText edit={edit} />}
            {edit.truncated && <small>{zh ? "补丁预览已截断" : "Patch preview truncated"}</small>}
          </div>)}
        </details>)}
        {activity.partial && <small>{zh ? "本轮记录较大，仅显示部分编辑。" : "Only part of this large edit record is shown."}</small>}
      </>}
    </div>}
    {prs && activity.pullRequests.map(url => {
      const parts = new URL(url).pathname.split("/").filter(Boolean);
      const number = parts.pop();
      const kind = parts.pop() === "merge_requests" ? "MR" : "PR";
      if (parts.at(-1) === "-") parts.pop();
      return <button type="button" key={url} onClick={() => open(url)} title={url}>
        {zh ? "已创建" : "Opened"} {kind} #{number} · {parts.join("/")} ↗
      </button>;
    })}
    {checks && <ul aria-label={zh ? "本轮记录的 CI 检查" : "CI checks recorded in this turn"}>{activity.checks.map(check =>
      <li key={JSON.stringify([check.name, check.url])}>{check.url
        ? <button type="button" onClick={() => open(check.url!)}>{check.name} ↗</button>
        : <span>{check.name}</span>}<span>{zh ? ciState[check.state] ?? check.state : check.state}</span></li>)}</ul>}
  </section>;
}
