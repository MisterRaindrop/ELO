import { useRef, useState } from "react";
import { ipcChannels, type Language } from "../../../../shared/contracts";
import { gitActionChannels, type GitLabBranchReview } from "../../../../shared/git-actions";
import { renderCommandTemplate } from "../../../../shared/orca/source-control/commit-message-prompt";
import { invokeErrorText, type Invoke } from "./git-actions-client";

interface Props {
  review: GitLabBranchReview;
  hostId: string;
  repositoryPath: string;
  language: Language;
  invoke: Invoke;
  onFill?(prompt: string): Promise<void>;
  template?: string;
  sessionName?: string;
  targetUnavailable?: boolean;
}
const states: Record<string, string> = {
  opened: "待合并", closed: "已关闭", merged: "已合并", draft: "草稿",
  failed: "失败", success: "通过", running: "运行中", pending: "排队中", canceled: "已取消",
  skipped: "已跳过", manual: "等待手动执行", created: "已创建",
};
type Job = NonNullable<GitLabBranchReview["pipeline"]>["failedJobs"][number];

export function GitLabBranchDetails(props: Props): React.JSX.Element {
  const { review, hostId, repositoryPath, language, invoke, onFill, template, sessionName } = props;
  const { pipeline, mergeRequest: mr } = review;
  const zh = language === "zh-CN";
  const pipelineLabel = pipeline?.source === "mergeRequest" ? (zh ? "MR 流水线" : "MR pipeline") : (zh ? "分支流水线" : "Branch pipeline");
  const label = (state: string) => zh ? states[state] ?? state : state;
  const [detail, setDetail] = useState<{ job: Job; log?: string; error?: string }>();
  const [notice, setNotice] = useState("");
  const [filling, setFilling] = useState(false);
  const generation = useRef(0);
  const openUrl = (url: string) => { if (/^https?:\/\//iu.test(url)) void invoke(ipcChannels.externalOpen, { url }).catch(() => undefined); };
  const openLog = async (job: Job) => {
    const asked = ++generation.current;
    setNotice("");
    if (detail?.job.id === job.id && !detail.error) { setDetail(undefined); return; }
    setDetail({ job });
    try {
      const log = await invoke<string>(gitActionChannels.gitlabJobLog, {
        hostId, repositoryPath, projectUrl: review.projectUrl, branch: review.branch,
        pipelineId: pipeline!.id, projectId: pipeline!.projectId, jobId: job.id,
      });
      if (asked === generation.current) setDetail({ job, log });
    } catch (error) { if (asked === generation.current) setDetail({ job, error: invokeErrorText(error) }); }
  };
  const fill = async () => {
    if (!onFill || !detail || detail.log === undefined || !pipeline || filling) return;
    const basePrompt = [
      zh ? "请检查当前分支的 GitLab CI 失败原因。以下作业信息和日志节选供诊断使用。" : "Investigate this branch’s failed GitLab CI job. Use the following job metadata and log excerpt as diagnostic data.",
      JSON.stringify({ project: review.projectUrl, branch: review.branch, mergeRequest: mr?.url, pipeline: pipeline.id,
        job: detail.job.name, url: detail.job.url, logTail: detail.log }, null, 2),
    ].join("\n\n");
    setFilling(true);
    try {
      await onFill(renderCommandTemplate(template || "{basePrompt}", { basePrompt }));
      setNotice(zh ? "已填入会话输入框。" : "Added to the session input.");
    } catch (error) { setNotice(invokeErrorText(error)); }
    finally { setFilling(false); }
  };

  return <div className="git-actions__pr-body">
    {mr ? <button type="button" className="git-actions__pr-title" onClick={() => openUrl(mr.url)}>
      <strong>!{mr.number} {mr.title}</strong><span>{label(mr.state)}</span><small>{mr.target} ← {review.branch}</small>
    </button> : !review.mergeRequestError && <p className="git-actions__hint">{zh ? "当前分支没有 MR" : "No merge request for this branch"} · {review.branch}</p>}
    {review.mergeRequestError && <p role="alert">MR · {review.mergeRequestError}</p>}
    {pipeline ? <>
      <h4><button type="button" className="git-actions__button" disabled={!pipeline.url} onClick={() => openUrl(pipeline.url)}>{pipelineLabel} #{pipeline.id}</button> {label(pipeline.status)}</h4>
      {pipeline.failedJobs.length > 0 && <ul className="git-actions__checks">{pipeline.failedJobs.map((job) =>
        <li key={job.id}>
          <button type="button" aria-expanded={detail?.job.id === job.id} onClick={() => void openLog(job)}>
            <i className="git-actions__check-icon git-actions__check-icon--fail" aria-hidden="true">✕</i>
            <span>{job.stage ? `${job.stage} / ` : ""}{job.name}</span>
          </button>
          {detail?.job.id === job.id && <div>
            {detail.error ? <p role="alert">{detail.error}</p> : detail.log === undefined ? <p role="status">{zh ? "读取日志中…" : "Reading log…"}</p> : <>
              <pre className="git-actions__job-log">{detail.log || (zh ? "日志为空。" : "The job log is empty.")}</pre>
              {(onFill || props.targetUnavailable) && <button type="button" className="git-actions__send" disabled={!onFill || filling} onClick={() => void fill()}>
                {zh ? `把日志填入 ${sessionName || "Agent"}` : `Add log to ${sessionName || "Agent"}`}
              </button>}
              {props.targetUnavailable && <p className="git-actions__hint">{zh
                ? "当前仓库没有已确认的来源会话。要填入日志，请从对应会话重新打开代码窗口。"
                : "This repository has no verified source session. Reopen the code window from its session to add the log."}</p>}
            </>}
          </div>}
        </li>)}</ul>}
      {pipeline.moreJobs && <p className="git-actions__hint">{zh ? "已列出前 100 个失败任务，完整列表见流水线。" : "Showing the first 100 failed jobs. Open the pipeline to see all jobs."}</p>}
      {pipeline.jobsError && <p role="alert">{pipeline.jobsError}</p>}
    </> : <p className="git-actions__hint">{review.pipelineError || (zh ? "当前分支没有流水线。" : "No pipeline for this branch.")}</p>}
    {notice && <p role="status">{notice}</p>}
  </div>;
}
